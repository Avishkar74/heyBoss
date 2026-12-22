import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { simulate, SIM_START } from "../budget-sim.mjs";
import { mentionsLimit, modelPolicy, readSnapshot } from "../harness/budget.mjs";
import { createTirionBuilder, parseUsage } from "../harness/builder.mjs";
import { createAdvisor } from "../agents/model-advisor.mjs";
import { runChore } from "../harness/loop.mjs";
import { readChain } from "../harness/attest.mjs";
import { builderOptions, omegaOptions, scheduleCommand } from "../cli.mjs";
import { makeRepo, makeConfig, fakeChore, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

const HOUR = 3_600_000;
const SHIPPED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "nightshift.config.json");
const made = [];
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-budget-"));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const sim = (options = {}) => simulate({ dir: path.join(tmpDir(), "session"), ...options });
const named = (out, event) => out.events.filter((e) => e.event === event);
const all = (n) => Array.from({ length: n }, (_, i) => i + 1);

test("a full budget runs every cycle and logs both checks", async () => {
  const out = await sim({ weeklyStart: 10 });
  assert.deepEqual(out.ran, all(12));
  assert.deepEqual(named(out, "usage_check").map((e) => e.checkpoint), ["start", "halfway"]);
  assert.equal(named(out, "throttle_decision").length, 12);
  assert.equal(named(out, "cycle_throttled").length, 0);
});

test("a tight weekly snapshot throttles to the computed number of cycles, spread out", async () => {
  const out = await sim({ weeklyStart: 80 });
  assert.deepEqual(out.ran, [1, 2, 3, 4, 6, 7, 9, 11]);
  assert.ok(out.weekly <= 90);
  assert.equal(named(out, "cycle_throttled").length, 4);
  assert.deepEqual(out.result.cycles[4], {
    cycle: 5,
    ok: true,
    throttled: true,
    reason: named(out, "cycle_throttled")[0].reason,
  });
});

test("a projection never goes below minModelCycles; a full window then stops the rest", async () => {
  const out = await sim({ cycles: 6, weeklyStart: 88 });
  assert.deepEqual(out.ran, [1, 2]);
  assert.equal(named(out, "ceiling_block").length, 1);
  assert.equal(out.result.cycles.length, 6);
});

test("a missing, stale or unreadable snapshot is logged as such and never defaulted", async () => {
  const cases = [
    ["missing", () => null],
    ["stale", ({ usual }) => ({ ...usual, takenAt: new Date(SIM_START - 2 * HOUR).toISOString() })],
    ["unreadable", () => "{not json"],
  ];
  for (const [status, snapshot] of cases) {
    const out = await sim({ snapshot });
    const [first] = named(out, "usage_check");
    assert.equal(first.snapshot.status, status);
    assert.equal(first.snapshot.weeklyPercentUsed, undefined);
    const [projection] = named(out, "usage_projection");
    assert.equal(projection.percent, null);
    assert.match(projection.message, /percentage projection not computable: no calibration/);
    assert.deepEqual(out.ran, all(12));
  }
  const incomplete = readSnapshot({
    file: "f",
    now: SIM_START,
    maxAgeMs: HOUR,
    readFile: () => JSON.stringify({ takenAt: new Date(SIM_START).toISOString() }),
  });
  assert.deepEqual(incomplete, { status: "unreadable" });
});

test("a worse snapshot at halfway throttles the rest", async () => {
  const snapshot = ({ now, usual }) => (now >= SIM_START + 3 * HOUR ? { ...usual, weeklyPercentUsed: 89.5 } : usual);
  const out = await sim({ weeklyStart: 10, snapshot });
  assert.deepEqual(out.ran, all(6));
  assert.equal(named(out, "usage_check")[1].snapshot.weeklyPercentUsed, 89.5);
});

test("the first-hour projection is written once, as one sentence", async () => {
  const out = await sim();
  const events = named(out, "usage_projection");
  assert.equal(events.length, 1);
  assert.match(events[0].message, /^First hour: 2 model cycles used 180,000 input and 20,000 output tokens; at this rate 6 hours would use about 1,080,000 input and 120,000 output tokens \(projection, not a measurement of the plan percentage\); /);
});

test("after a provider limit the governor waits limitBackoffMs, then tries again", async () => {
  const outcome = (cycle) => (cycle === 3 ? { decision: "limit-hit", limitHits: ["build"] } : null);
  const out = await sim({ hours: 1, snapshot: () => null, outcome });
  assert.deepEqual(out.ran, [1, 2, 3, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(named(out, "limit_hit").length, 1);
  assert.deepEqual(named(out, "cycle_throttled").map((e) => e.cycle), [3, 4, 5]);
  assert.equal(named(out, "cycle_throttled")[0].reason, "provider limit reached");
});

test("a provider that refuses is told in one plain line, and the session keeps its heartbeat and its finished cycles", async () => {
  const outcome = (cycle) => {
    if (cycle === 1) return { decision: "reject" };
    return cycle < 5 ? { decision: "limit-hit", limitHits: ["build"], limitSaid: "error: credit balance is too low" } : null;
  };
  const out = await sim({ cycles: 6, snapshot: () => null, outcome });
  const refusals = named(out, "provider_refused");
  assert.deepEqual(refusals.map((e) => e.cycle), [2, 3, 4]);
  assert.equal(refusals[0].said, "error: credit balance is too low");
  assert.equal(refusals[0].at, new Date(SIM_START + HOUR).toISOString());
  assert.equal(
    refusals[0].message,
    "The provider refused to build in cycle 2 at 2026-01-01T01:00:00.000Z: its usage limit or credits are used up. 1 cycle(s) were finished before it (1 reject), and their records stand. " +
      "The session keeps running and keeps writing its heartbeat; a later cycle tries again.",
  );
  assert.match(refusals[2].message, /3 cycle\(s\) were finished before it \(1 reject, 2 not built\)/);

  const beats = named(out, "heartbeat");
  assert.equal(beats.length, 72, "a beat every five minutes for six hours, refused or not");
  const during = beats.filter((e) => e.at > refusals[0].at && e.at < named(out, "provider_back")[0].ts);
  assert.ok(during.length >= 34 && during.every((e) => e.message === "the session is running but not building: the provider has refused since cycle 4" || /refused since cycle [23]$/.test(e.message)));
  assert.deepEqual(named(out, "provider_back").map((e) => e.cycle), [5]);
  assert.equal(beats.at(-1).message, undefined);
  assert.equal(named(out, "session_end")[0].failed, 0);
});

test("a restart after a refusal still says why nothing is built", async () => {
  const outcome = () => ({ decision: "limit-hit", limitHits: ["build"] });
  const first = await sim({ cycles: 6, snapshot: () => null, outcome, dieAfter: 2 });
  const again = await sim({ dir: first.dir, clock: first.clock, cycles: 6, snapshot: () => null, outcome });
  const resumedAt = again.events.findIndex((e) => e.event === "session_resumed");
  assert.match(again.events.slice(resumedAt).find((e) => e.event === "heartbeat").message, /the provider has refused since cycle 2/);
});

test("the ways a provider says that credits or a plan window ran out are recognised", () => {
  for (const said of ["You've hit your limit · resets 3pm", "You've hit your weekly limit", "Your credit balance is too low", "usage limit reached", "You're out of extra usage", "insufficient_quota: insufficient quota", "quota exceeded", "out of credits"]) {
    assert.equal(mentionsLimit(said), true, said);
  }
  for (const said of ["error: test failed", "resets the counter", "the credits page", "out of memory"]) assert.equal(mentionsLimit(said), false, said);
});

test("a build stopped by the limit attests no rejection", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  let calls = 0;
  const builder = createTirionBuilder({
    home: repo, // any folder that exists, so the message does not depend on Tirion being installed here
    run: async () => {
      calls += 1;
      return { code: 1, stdout: "", stderr: "error: usage limit reached, resets at 5pm", timedOut: false };
    },
  });
  const agents = fakeAgents();
  const record = await runChore({
    chore: fakeChore(),
    repo,
    config: makeConfig(),
    deps: loopDeps({ builder, agents }),
    runId: "limit-1",
    attestFile,
  });
  assert.equal(record.decision, "limit-hit");
  assert.deepEqual(record.limitHits, ["build"]);
  assert.equal(record.limitSaid, "error: usage limit reached, resets at 5pm");
  assert.equal(calls, 1, "no retry into the same limit");
  assert.deepEqual(readChain(attestFile), []);
  assert.equal(agents.calls.reporter, 0, "nothing is remembered against the proposal");
});

test("an unreported token count is logged as not recorded, not redacted or guessed", async () => {
  const repo = await makeRepo();
  const agents = fakeAgents();
  const triage = agents.triage;
  agents.triage = async (input) => ({ ...(await triage(input)), turn: { usage: null, limitHit: false } });
  const attestFile = tmpFile();
  const record = await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps({ agents }), runId: "usage-1", attestFile });
  assert.deepEqual(record.modelUsage, [{ role: "triage", tokens: "not recorded" }]);
  const log = fs.readFileSync(path.join(record.runDir, "log.ndjson"), "utf8");
  assert.match(log, /"event":"model_usage","role":"triage","tokens":"not recorded"/);
});

test("the Tirion completion line is parsed, and its absence tolerated", () => {
  const line = "claude-sonnet-5-5 · 76,153 input and 852 output tokens · $0.064 · session sess_abc123";
  assert.deepEqual(parseUsage(`work\n${line}\n`), {
    model: "claude-sonnet-5-5",
    input: 76153,
    output: 852,
    costUsd: 0.064,
    session: "sess_abc123",
  });
  assert.equal(parseUsage("done"), null);
});

const SUMMARY =
  "tirion: completed in 8s, 1 tool call, 1 file, claude-sonnet-5-5, 35,263 input and 130 output tokens, $0.06, session sess_268dd4b01dca0e12";
const SUMMARY_USAGE = { model: "claude-sonnet-5-5", input: 35263, output: 130, costUsd: 0.06, session: "sess_268dd4b01dca0e12" };

test("the non-interactive completion line is parsed, with plural or singular counts", () => {
  assert.deepEqual(parseUsage(`work\r\n${SUMMARY}\r\n`), SUMMARY_USAGE);
  const plural = SUMMARY.replace("8s, 1 tool call, 1 file", "2m 15s, 18 tool calls, 22 files");
  assert.deepEqual(parseUsage(plural), SUMMARY_USAGE);
});

test("the non-interactive completion line may omit the cost and the session", () => {
  const noCost = SUMMARY.replace(", $0.06", "");
  assert.deepEqual(parseUsage(noCost), { ...SUMMARY_USAGE, costUsd: null });
  const noSession = SUMMARY.replace(", session sess_268dd4b01dca0e12", "");
  assert.deepEqual(parseUsage(noSession), { ...SUMMARY_USAGE, session: null });
  assert.deepEqual(parseUsage(noCost.replace(", session sess_268dd4b01dca0e12", "")), { ...SUMMARY_USAGE, costUsd: null, session: null });
});

test("garbage and very long lines report no usage", () => {
  const garbage = [
    "tirion: completed in 8s",
    "tirion: completed in 8s, 35,263 input and 130 output tokens",
    `said ${SUMMARY}`,
    `${SUMMARY}, and more`,
    SUMMARY.replace("35,263", "many"),
    SUMMARY.replace("claude-sonnet-5-5", "not a model"),
  ];
  for (const line of garbage) assert.equal(parseUsage(line), null, line);
  assert.equal(parseUsage(SUMMARY.replace("1 file", `${"x".repeat(400)} files`)), null);
});

test("the last completion line wins, in either format", () => {
  const interactive = "m · 1 input and 2 output tokens";
  assert.equal(parseUsage(`${interactive}\n${SUMMARY}`).model, "claude-sonnet-5-5");
  assert.equal(parseUsage(`${SUMMARY}\n${interactive}\nbye`).model, "m");
  assert.equal(parseUsage(`${SUMMARY}\n${SUMMARY.replace("130 output", "131 output")}`).output, 131);
});

test("the session ends at the same time with and without a governor", async () => {
  const governed = await sim({ weeklyStart: 89 });
  const free = await sim({ governed: false });
  assert.ok(governed.ran.length < free.ran.length);
  assert.equal(governed.result.endedAt, new Date(SIM_START + 6 * HOUR).toISOString());
  assert.equal(governed.result.endedAt, free.result.endedAt);
  assert.equal(governed.result.cycles.length, free.result.cycles.length);
  assert.equal(named(governed, "session_end").length, 1);
});

test("a resume keeps earlier decisions and does not project twice", async () => {
  const dir = path.join(tmpDir(), "session");
  const first = await sim({ dir, weeklyStart: 80, dieAfter: 4 });
  assert.equal(first.result, null);
  const second = await sim({ dir, clock: first.clock, weeklyStart: first.weekly, fiveHourStart: first.fiveHour });
  assert.equal(named(second, "usage_projection").length, 1);
  assert.deepEqual(named(second, "usage_check").map((e) => e.checkpoint), ["start", "halfway"]);
  const decided = named(second, "throttle_decision").map((e) => e.cycle);
  assert.deepEqual(decided, all(12));
  assert.deepEqual([...first.ran, ...second.ran], [1, 2, 3, 4, 6, 7, 9, 11]);
});

test("with the shipped config no model argument or environment value names opus", async () => {
  const config = JSON.parse(fs.readFileSync(SHIPPED, "utf8"));
  const seen = [];
  const run = async (cmd, args, { env }) => {
    seen.push({ args, env });
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  await createTirionBuilder({ ...builderOptions(config), run, baseEnv: { PATH: "/bin" } }).build({ prompt: "p", cwd: "w" });

  const workDir = tmpDir();
  const makeAdvisor = (options) =>
    createAdvisor({
      ...options,
      workDir,
      run: async ({ args, env }) => {
        seen.push({ args, env });
        return { code: 1, stdout: "", stderr: "" };
      },
    });
  const { options } = omegaOptions({ env: {}, model: modelPolicy(config).advisorModel, makeAdvisor });
  await options.advisor.ask({ system: "s", user: "u" });

  assert.equal(seen.length, 2);
  for (const { args, env } of seen) {
    for (const value of [...args, ...Object.values(env)]) assert.doesNotMatch(String(value), /opus/i);
  }
  const [build, advice] = seen;
  assert.equal(build.env.TIRION_BUILD_BASE_MODEL, config.tirion.model);
  assert.equal(build.args[build.args.indexOf("--reasoning-effort") + 1], config.tirion.reasoningEffort);
  assert.equal(advice.args[advice.args.indexOf("--model") + 1], config.advisor.model);
});

test("a run that cannot honour the model policy refuses to start", async () => {
  assert.throws(() => builderOptions({ tirion: { model: "claude-opus-5-5" } }), /will not start/);
  const home = tmpDir();
  const configFile = path.join(home, "nightshift.config.json");
  fs.writeFileSync(configFile, JSON.stringify(makeConfig({ advisor: { model: "claude-opus-5-5" } })));
  const command = {
    target: "docs-drift",
    flags: { "rules-only": true, hours: "1", every: "1h" },
    repo: home,
    home,
    runsDir: path.join(home, "runs"),
  };
  await assert.rejects(scheduleCommand(command, { configFile }), /advisor\.model .* breaks the model policy/);
  assert.equal(fs.existsSync(path.join(home, "runs", "attestations.jsonl")), false);
});
