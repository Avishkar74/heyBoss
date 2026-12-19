import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdvisor, parseJudgement, resolveLauncher } from "../agents/model-advisor.mjs";
import { startOmega } from "../agents/omega-agents.mjs";
import { runChore } from "../harness/loop.mjs";
import { readChain } from "../harness/attest.mjs";
import { readState } from "../harness/runrecord.mjs";
import { buildMorningReport, renderMarkdown } from "../report/morning.mjs";
import { main as evalMain } from "../demo/model-eval.mjs";
import { makeRepo, makeConfig, fakeChore, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

const PROVIDER = "claude-code:claude-opus-5-5";
const NOTICE = "Omega trusts this directory for the session: C:\\tmp\\advisor";
const turnLine = (content, providerId = PROVIDER) =>
  JSON.stringify({
    turn: 1,
    input: "prompt",
    events: [
      { kind: "model.stream.started", metadata: { providerId } },
      { kind: "model.stream.delta", metadata: {} },
      { kind: "model.stream.completed", metadata: { providerId, api: "claude-code.cli" } },
    ],
    content,
  });
const ok = (content) => async () => ({ code: 0, stdout: `${NOTICE}\n${turnLine(content)}\n`, stderr: "" });
const advisorWith = (run, extra = {}) => createAdvisor({ run, env: {}, workDir: fs.mkdtempSync(path.join(os.tmpdir(), "ns-adv-")), ...extra });
const root = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omega-model-")), "omega");
const cand = (id, extra = {}) => ({ id, key: id, family: "fam", title: id, priority: 0, ...extra });
const gate = { digest: "d".repeat(64) };
const smallDiff = ["diff --git a/f b/f", "+line 1", "+line 2"].join("\n");

// ---- the advisor ---------------------------------------------------------------------------

test("ask parses the JSON line after the notice and reports the turn's providerId and api", async () => {
  const calls = [];
  const advisor = advisorWith(async (input) => {
    calls.push(input);
    return ok('{"pick":"a","reason":"because"}')();
  });
  const answer = await advisor.ask({ system: "SYSTEM", user: "USER" });
  assert.equal(answer.ok, true);
  assert.equal(answer.text, '{"pick":"a","reason":"because"}');
  assert.equal(answer.providerId, PROVIDER);
  assert.equal(answer.api, "claude-code.cli");
  assert.ok(Number.isInteger(answer.ms));
  const { args } = calls[0];
  assert.equal(args[0], "chat");
  assert.deepEqual(args.slice(1, 5), ["--backend", "claude-code", "--model", "claude-sonnet-5-5"]);
  assert.ok(args.includes("--json") && args.includes("--solo") && args.includes("--no-tui"));
  assert.equal(args.at(-1), "SYSTEM\n\nUSER");
});

test("the last line that parses with a string content wins; a line without it is skipped", async () => {
  const stdout = `${NOTICE}\n${turnLine("first")}\n{"not":"a turn"}\n{broken\n`;
  const answer = await advisorWith(async () => ({ code: 0, stdout, stderr: "" })).ask({ system: "s", user: "u" });
  assert.equal(answer.ok, true);
  assert.equal(answer.text, "first");
});

test("a turn that hangs past the timeout resolves ok:false", async () => {
  const advisor = advisorWith(() => new Promise(() => {}), { timeoutMs: 30 });
  const answer = await advisor.ask({ system: "s", user: "u" });
  assert.equal(answer.ok, false);
  assert.match(answer.error, /did not answer within 30 ms/);
});

test("a non-zero exit, garbage output, a throwing run and a missing providerId are failures, not throws", async () => {
  const exit = await advisorWith(async () => ({ code: 3, stdout: turnLine("x"), stderr: "boom" })).ask({});
  assert.deepEqual([exit.ok, exit.error], [false, "omega exited with code 3"]);
  const garbage = await advisorWith(async () => ({ code: 0, stdout: "hello\n{{{\n", stderr: "" })).ask({});
  assert.equal(garbage.ok, false);
  assert.match(garbage.error, /no JSON result line/);
  const thrown = await advisorWith(async () => {
    throw new Error("secret-ish text sk-ant-should-not-appear");
  }).ask({});
  assert.equal(thrown.ok, false);
  assert.doesNotMatch(thrown.error, /sk-ant/);
  const noProvider = await advisorWith(async () => ({ code: 0, stdout: JSON.stringify({ content: "x", events: [] }), stderr: "" })).ask({});
  assert.equal(noProvider.ok, false);
  assert.match(noProvider.error, /no providerId/);
});

test("the answer text is redacted", async () => {
  const token = `ghp_${"a1".repeat(15)}`;
  const advisor = advisorWith(ok(`{"reason":"uses ${token} and supersecretvalue99"}`), { env: { MY_TOKEN: "supersecretvalue99" } });
  const answer = await advisor.ask({ system: "s", user: "u" });
  assert.equal(answer.ok, true);
  assert.ok(!answer.text.includes(token));
  assert.ok(!answer.text.includes("supersecretvalue99"));
  assert.match(answer.text, /\[redacted:MY_TOKEN\]/);
});

test("ANTHROPIC_API_KEY set: the provider check refuses without calling run", async () => {
  let calls = 0;
  const run = async () => {
    calls += 1;
    return ok("{}")();
  };
  const advisor = advisorWith(run, { env: { ANTHROPIC_API_KEY: "stale-key-value" } });
  assert.deepEqual(advisor.check(), { ok: false, error: "ANTHROPIC_API_KEY is set: the call would use a metered key, not the Claude plan" });
  const answer = await advisor.ask({ system: "s", user: "u" });
  assert.equal(answer.ok, false);
  assert.equal(answer.error, "ANTHROPIC_API_KEY is set: the call would use a metered key, not the Claude plan");
  assert.equal(calls, 0);
  const allowed = await advisorWith(run, { env: { ANTHROPIC_API_KEY: "stale-key-value" }, allowApiKey: true }).ask({});
  assert.equal(allowed.ok, true);
  assert.equal(calls, 1);
  assert.equal(advisorWith(run, { env: { ANTHROPIC_API_KEY: "" } }).check().ok, true);
});

test("launcher resolution: OMEGA_LAUNCH, then omega.cmd on PATH, then unavailable; omega directly elsewhere", () => {
  const files = new Set([
    "D:\\npm\\omega.cmd",
    "D:\\npm\\node_modules\\@future-agi\\omega\\omega-launch.cjs",
    "E:\\custom\\omega-launch.cjs",
  ]);
  const exists = (p) => files.has(p);
  const execPath = "C:\\node\\node.exe";
  const win = (env) => resolveLauncher({ platform: "win32", env, exists, execPath });
  assert.deepEqual(win({ Path: 'C:\\Windows;"D:\\npm"' }), { cmd: execPath, prefix: ["D:\\npm\\node_modules\\@future-agi\\omega\\omega-launch.cjs"] });
  assert.deepEqual(win({ OMEGA_LAUNCH: "E:\\custom\\omega-launch.cjs", PATH: "D:\\npm" }), { cmd: execPath, prefix: ["E:\\custom\\omega-launch.cjs"] });
  assert.equal(win({ OMEGA_LAUNCH: "E:\\missing.cjs", PATH: "D:\\npm" }), null);
  assert.equal(win({ PATH: "C:\\Windows" }), null);
  assert.deepEqual(resolveLauncher({ platform: "linux", env: {}, exists }), { cmd: "omega", prefix: [] });
});

test("parseJudgement finds the first JSON object through prose and fences, and is linear", () => {
  assert.deepEqual(parseJudgement('{"pick":"a"}'), { pick: "a" });
  assert.deepEqual(parseJudgement('Sure.\n```json\n{"pick": "b", "reason": "x { y }"}\n```\nDone.'), { pick: "b", reason: "x { y }" });
  assert.deepEqual(parseJudgement('{not json} then {"concern": true}'), { concern: true });
  assert.deepEqual(parseJudgement('{"a":{"b":1}} {"c":2}'), { a: { b: 1 } });
  assert.equal(parseJudgement("no braces here"), null);
  assert.equal(parseJudgement("[1,2]"), null);
  assert.equal(parseJudgement(null), null);
  for (const adversarial of ["{".repeat(100000), '{"'.repeat(50000), "{}".repeat(50000), `{${"\\".repeat(99998)}}`]) {
    const started = Date.now();
    parseJudgement(adversarial);
    assert.ok(Date.now() - started < 1000, "parseJudgement took too long");
  }
});

// ---- triage --------------------------------------------------------------------------------

const candidates = [cand("a", { priority: 5 }), cand("b", { priority: 1 })];

test("triage with useJudgement false keeps the rules' pick but records the judgement", async () => {
  const omega = await startOmega({ rootDir: root(), advisor: advisorWith(ok('{"pick":"b","reason":"b is a security fix"}')) });
  try {
    const r = await omega.triage({ chore: "x", candidates });
    assert.equal(r.pick.id, "a");
    assert.equal(r.decidedBy, "rules");
    assert.equal(r.fallbackReason, undefined);
    assert.deepEqual(r.judgement, { model: PROVIDER, rulesPick: "a", modelPick: "b", valid: true, agree: false, reason: "b is a security fix" });
    const entry = omega.memory("triage").recall().find((e) => e.data.type === "model-judgement");
    assert.equal(entry.kind, "observe");
    assert.equal(entry.data.role, "triage");
    assert.equal(entry.data.model, PROVIDER);
    assert.equal(entry.data.modelPick, "b");
    assert.equal(entry.data.decidedBy, "rules");
  } finally { await omega.stop(); }
});

test("triage with useJudgement true and a valid pick moves it to the front", async () => {
  const omega = await startOmega({ rootDir: root(), advisor: advisorWith(ok('{"pick":"b","reason":"r"}')), useJudgement: true });
  try {
    const r = await omega.triage({ chore: "x", candidates });
    assert.equal(r.pick.id, "b");
    assert.deepEqual(r.order.map((c) => c.id), ["b", "a"]);
    assert.equal(r.decidedBy, "model");
    assert.equal(r.model, PROVIDER);
  } finally { await omega.stop(); }
});

test("an invalid id or a failing run keeps the rules' pick and records why", async () => {
  const runs = [ok('{"pick":"not-kept","reason":"r"}'), async () => ({ code: 1, stdout: "", stderr: "" }), ok("no json at all")];
  const expected = [/invalid: pick is not one of the kept/, /model unavailable: omega exited with code 1/, /not a JSON object/];
  for (const [i, run] of runs.entries()) {
    const omega = await startOmega({ rootDir: root(), advisor: advisorWith(run), useJudgement: true });
    try {
      const r = await omega.triage({ chore: "x", candidates });
      assert.equal(r.pick.id, "a");
      assert.equal(r.decidedBy, "rules");
      assert.match(r.fallbackReason, expected[i]);
      assert.equal(r.judgement.valid, false);
    } finally { await omega.stop(); }
  }
});

test("triage with one kept candidate or no advisor does not ask and says the rules decided", async () => {
  let calls = 0;
  const advisor = advisorWith(async () => {
    calls += 1;
    return ok('{"pick":"a"}')();
  });
  const omega = await startOmega({ rootDir: root(), advisor, useJudgement: true });
  const plain = await startOmega({ rootDir: root() });
  try {
    const r = await omega.triage({ chore: "x", candidates: [cand("a")] });
    assert.equal(calls, 0);
    assert.equal(r.decidedBy, "rules");
    assert.equal(r.judgement, undefined);
    assert.equal((await plain.triage({ chore: "x", candidates })).decidedBy, "rules");
  } finally {
    await omega.stop();
    await plain.stop();
  }
});

// ---- reviewer ------------------------------------------------------------------------------

const review = (omega, files = [{ path: "f" }]) => omega.reviewer({ chore: "x", candidate: cand("a"), files, diff: smallDiff, gate });

test("reviewer: a concern with useJudgement false approves and records it", async () => {
  const omega = await startOmega({ rootDir: root(), advisor: advisorWith(ok('{"concern":true,"reason":"weakens a test"}')) });
  try {
    const r = await review(omega);
    assert.equal(r.approve, true);
    assert.equal(r.decidedBy, "rules");
    assert.deepEqual(r.judgement, { model: PROVIDER, concern: true, valid: true, reason: "weakens a test" });
    const entry = omega.memory("reviewer").recall().find((e) => e.data.type === "model-judgement");
    assert.equal(entry.data.role, "reviewer");
    assert.equal(entry.data.concern, true);
  } finally { await omega.stop(); }
});

test("reviewer: a concern with useJudgement true rejects, names the model and stores the lesson", async () => {
  const omega = await startOmega({ rootDir: root(), advisor: advisorWith(ok('{"concern":true,"reason":"weakens a test"}')), useJudgement: true });
  try {
    const r = await review(omega);
    assert.equal(r.approve, false);
    assert.equal(r.reason, `model concern (${PROVIDER}): weakens a test`);
    assert.equal(r.decidedBy, "model");
    assert.equal(r.model, PROVIDER);
    assert.ok(omega.memory("reviewer").recall().some((e) => e.data.type === "rejected-diff" && e.data.fingerprint === r.fingerprint));
  } finally { await omega.stop(); }
});

test("reviewer: a clear model approves as model+rules; a failed model leaves rules with a fallback reason", async () => {
  const clear = await startOmega({ rootDir: root(), advisor: advisorWith(ok('{"concern":false,"reason":"fine"}')), useJudgement: true });
  const failing = await startOmega({ rootDir: root(), advisor: advisorWith(async () => ({ code: 2, stdout: "", stderr: "" })), useJudgement: true });
  try {
    const a = await review(clear);
    assert.equal(a.approve, true);
    assert.equal(a.decidedBy, "model+rules");
    assert.equal(a.model, PROVIDER);
    const b = await review(failing);
    assert.equal(b.approve, true);
    assert.equal(b.decidedBy, "rules");
    assert.match(b.fallbackReason, /exited with code 2/);
  } finally {
    await clear.stop();
    await failing.stop();
  }
});

test("reviewer: a rule objection is never overridden by a model saying no concern, and the model is not asked", async () => {
  let calls = 0;
  const advisor = advisorWith(async () => {
    calls += 1;
    return ok('{"concern":false,"reason":"fine"}')();
  });
  const omega = await startOmega({ rootDir: root(), limits: { maxFiles: 2 }, advisor, useJudgement: true });
  try {
    const r = await review(omega, [{}, {}, {}]);
    assert.equal(r.approve, false);
    assert.match(r.reason, /touches 3 files/);
    assert.equal(r.decidedBy, "rules");
    assert.equal(calls, 0);
  } finally { await omega.stop(); }
});

// ---- loop, attestation and morning report --------------------------------------------------

function decidingAgents() {
  const agents = fakeAgents();
  const { triage, reviewer } = agents;
  agents.triage = async (input) => ({ ...(await triage(input)), decidedBy: "model", model: PROVIDER });
  agents.reviewer = async (input) => ({ ...(await reviewer(input)), decidedBy: "rules", fallbackReason: "model unavailable: timed out" });
  return agents;
}

test("a loop run attests who decided, keeps it in the run record, and the morning report says so", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const runsDir = path.dirname(attestFile);
  const r = await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps({ agents: decidingAgents() }), runId: "run1", attestFile });
  assert.equal(r.decision, "accept");
  const [entry] = readChain(attestFile);
  assert.equal(entry.triageDecidedBy, "model");
  assert.equal(entry.triageModel, PROVIDER);
  assert.equal(entry.reviewDecidedBy, "rules");
  assert.equal(entry.reviewModel, undefined);
  assert.equal(entry.reviewFallbackReason, "model unavailable: timed out");
  const state = readState(path.join(runsDir, "run1"));
  assert.equal(state.summary.triageDecidedBy, "model");
  assert.equal(state.summary.reviewDecidedBy, "rules");
  const log = fs.readFileSync(path.join(runsDir, "run1", "log.ndjson"), "utf8");
  assert.match(log, /"event":"decided_by","role":"triage","decidedBy":"model"/);

  const md = renderMarkdown(buildMorningReport({ runsDir, attestationsFile: attestFile }));
  assert.match(md, /triage decided by model \(claude-code:claude-opus-5-5\)/);
  assert.match(md, /review decided by rules/);
});

test("without decided-by fields the morning report invents no decided-by line", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps(), runId: "run1", attestFile });
  const [entry] = readChain(attestFile);
  assert.equal(entry.triageDecidedBy, undefined);
  const md = renderMarkdown(buildMorningReport({ runsDir: path.dirname(attestFile), attestationsFile: attestFile }));
  assert.doesNotMatch(md, /decided by/);
});

// ---- evaluation script ---------------------------------------------------------------------

test("model-eval --dry writes its file and prints the summary", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ns-eval-"));
  let printed = "";
  const code = await evalMain(["--dry", "--out", out], { stdout: { write: (t) => { printed += t; } }, stderr: { write: () => {} } });
  assert.equal(code, 0);
  assert.match(printed, /rules only: +\d+\/\d+ right/);
  assert.match(printed, /model-assisted: \d+\/\d+ right/);
  assert.match(printed, /model failures: 0/);
  assert.match(printed, /provider: dry:stub \(dry\)/);
  const files = fs.readdirSync(out).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(out, files[0]), "utf8"));
  assert.ok(saved.cases.length > 0);
  assert.ok(saved.replies.length > 0);
  assert.equal(saved.summary.cases, saved.cases.length);
});

test("model-eval refuses with exit code 2 when the provider check fails", async () => {
  let errors = "";
  const advisor = { check: () => ({ ok: false, error: "ANTHROPIC_API_KEY is set: the call would use a metered key, not the Claude plan" }), ask: async () => ({ ok: false }) };
  const code = await evalMain(["--out", fs.mkdtempSync(path.join(os.tmpdir(), "ns-eval-"))], { stdout: { write: () => {} }, stderr: { write: (t) => { errors += t; } }, advisor });
  assert.equal(code, 2);
  assert.match(errors, /refusing to start/);
});
