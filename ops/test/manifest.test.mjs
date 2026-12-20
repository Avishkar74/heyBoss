// The per-cycle manifest, with real git against a local bare remote. Schedules run on a fake clock.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendAttestation } from "../harness/attest.mjs";
import { createGovernor } from "../harness/budget.mjs";
import { FAILURE_KINDS, NOTES, OUTCOMES, publishManifest } from "../harness/manifest.mjs";
import { runSchedule } from "../harness/schedule.mjs";
import { run } from "../harness/util.mjs";
import { gitOk, makeRepo } from "./helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const START = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const CANARY = ["ghp", "a1".repeat(18)].join("_");
const WINDOWS_PATH = ["C:", "Users", "someone", "project"].join("\\");
const KEYS = [
  "v", "session", "cycle", "runId", "startedAt", "endedAt", "outcome",
  "attestationSeq", "attestationHash", "commit", "logSha256", "logBytes", "note",
];
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function fixture() {
  const repo = await makeRepo();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "ns-manifest-bare-"));
  temps.push(repo, bare);
  await gitOk(bare, ["init", "-q", "--bare"]);
  await gitOk(repo, ["remote", "add", "origin", bare]);
  await gitOk(repo, ["config", "user.name", "t"]);
  await gitOk(repo, ["config", "user.email", "t@t"]);
  return { repo, bare, runsDir: path.join(repo, "runs") };
}

function writeRunLog(runsDir, runId) {
  const file = path.join(runsDir, runId, "log.ndjson");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ event: "error", message: `${CANARY} at ${WINDOWS_PATH}` })}\n`);
}

// A cycle that leaves a run log and an attestation, as a judged change does.
const judged = (runsDir, decision = "accept") => async ({ runId }) => {
  writeRunLog(runsDir, runId);
  appendAttestation(path.join(runsDir, "attestations.jsonl"), { runId, decision, commit: "ab".repeat(20) });
  return { decision, reason: `${CANARY} ${WINDOWS_PATH}` };
};

function schedule({ repo, runsDir }, { sessionId = "s1", cycles = 1, runCycle, remoteFor = () => "origin", governor }) {
  let clock = START;
  return runSchedule({
    dir: path.join(runsDir, sessionId),
    sessionId,
    hours: cycles / 60,
    everyMs: MINUTE,
    governor,
    runCycle: runCycle ?? judged(runsDir),
    afterCycle: ({ cycle }) => publishManifest({ repo, runsDir, sessionId, cycle, remote: remoteFor(cycle) }),
    now: () => new Date(clock).toISOString(),
    sleep: async (ms) => {
      clock += ms;
    },
    every: () => () => {},
  });
}

const BRANCH = "nightshift/manifest-s1";
const manifestText = (dir, ref = BRANCH) => gitOk(dir, ["show", `${ref}:manifest.jsonl`]);
const lines = async (dir) => (await manifestText(dir)).split("\n").map((line) => JSON.parse(line));
const refs = (dir) => gitOk(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
const events = (runsDir, name) =>
  fs.readFileSync(path.join(runsDir, "s1", "log.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === name);

// publishManifest only logs a failure, so check the log before reading a branch that may not be there.
function assertNoPushFailure(runsDir, { expectedCycles = [] } = {}) {
  const failed = events(runsDir, "manifest_push_failed")
    .filter((entry) => !expectedCycles.includes(entry.cycle))
    .map((entry) => `cycle ${entry.cycle}: kind "${entry.kind}", reason "${entry.reason}"`);
  assert.equal(failed.length, 0, `manifest_push_failed: ${failed.join("; ")}`);
}

function assertStrict(line) {
  assert.deepEqual(Object.keys(line), KEYS);
  const small = (value) => Number.isInteger(value) && value >= 0 && value < 1e9;
  const nullOr = (value, pattern) => value === null || pattern.test(value);
  assert.equal(line.v, 1);
  assert.match(line.session, /^s\d$/);
  assert.ok(small(line.cycle));
  assert.match(line.runId, /^s\d-c\d{1,6}$/);
  assert.match(line.startedAt, ISO);
  assert.match(line.endedAt, ISO);
  assert.ok(OUTCOMES.includes(line.outcome), line.outcome);
  assert.ok(line.attestationSeq === null || small(line.attestationSeq));
  assert.ok(nullOr(line.attestationHash, /^[0-9a-f]{64}$/));
  assert.ok(nullOr(line.commit, /^[0-9a-f]{12}$/));
  assert.ok(nullOr(line.logSha256, /^[0-9a-f]{64}$/));
  assert.ok(line.logBytes === null || small(line.logBytes));
  assert.ok(NOTES.includes(line.note), line.note);
}

describe("the cycle manifest", { concurrency: 4 }, () => {
  test("one line per cycle, chained commits, hashes only, and the checkout is left alone", async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(f.repo, "staged.txt"), "staged\n");
    await gitOk(f.repo, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(f.repo, "a.txt"), "edited\n");
    const checkout = async () => ({
      branch: await gitOk(f.repo, ["symbolic-ref", "HEAD"]),
      head: await gitOk(f.repo, ["rev-parse", "HEAD"]),
      index: await gitOk(f.repo, ["ls-files", "-s"]),
      tree: await gitOk(f.repo, ["status", "--porcelain", "--", ".", ":(exclude)runs"]),
    });
    const before = await checkout();

    await schedule(f, { cycles: 2 });

    assertNoPushFailure(f.runsDir);
    assert.deepEqual(await checkout(), before);
    const written = await lines(f.bare);
    assert.deepEqual(written.map((line) => line.cycle), [1, 2]);
    for (const line of written) assertStrict(line);
    const bytes = fs.readFileSync(path.join(f.runsDir, "s1-c1", "log.ndjson"));
    assert.equal(written[0].logSha256, crypto.createHash("sha256").update(bytes).digest("hex"));
    assert.equal(written[0].logBytes, bytes.length);
    assert.equal(written[0].outcome, "accept");
    assert.equal(written[0].attestationSeq, 0);
    assert.equal(written[0].commit, "ab".repeat(6));
    assert.equal(written[0].startedAt, new Date(START).toISOString());

    const history = (await gitOk(f.bare, ["rev-list", "--parents", BRANCH])).split("\n").map((row) => row.split(" "));
    assert.equal(history.length, 2);
    assert.deepEqual(history[0].slice(1), [history[1][0]]);
    assert.equal(history[1].length, 1, "the first commit has no parent");
    assert.equal(await gitOk(f.bare, ["ls-tree", "-r", "--name-only", BRANCH]), "manifest.jsonl");

    const everything = await gitOk(f.bare, ["log", "-p", "--format=fuller", BRANCH]);
    for (const leak of [CANARY, "someone", WINDOWS_PATH]) assert.ok(!everything.includes(leak), "nothing leaked");

    const pushed = events(f.runsDir, "manifest_pushed");
    assert.deepEqual(pushed.map((e) => [e.cycle, e.remote, e.branch]), [[1, "origin", BRANCH], [2, "origin", BRANCH]]);
    assert.equal(pushed[1].commit, history[0][0]);
  });

  test("a failed push is recorded without git's text and the next push delivers every line", async () => {
    const f = await fixture();
    const result = await schedule(f, { cycles: 3, remoteFor: (cycle) => (cycle < 3 ? "nowhere" : "origin") });

    assert.equal(result.cycles.length, 3);
    assert.equal(result.endedAt, new Date(START + 3 * MINUTE).toISOString());
    assertNoPushFailure(f.runsDir, { expectedCycles: [1, 2] });
    const failed = events(f.runsDir, "manifest_push_failed");
    assert.deepEqual(failed.map((e) => e.cycle), [1, 2]);
    for (const entry of failed) {
      assert.match(entry.reason, /^git push exited \d+$/);
      assert.equal(entry.kind, "git push failed");
    }
    assert.deepEqual((await lines(f.bare)).map((line) => line.cycle), [1, 2, 3]);
  });

  test("a cycle is never written twice", async () => {
    const f = await fixture();
    await schedule(f, { cycles: 2 });
    assertNoPushFailure(f.runsDir);
    const tip = await gitOk(f.repo, ["rev-parse", BRANCH]);

    await schedule(f, { cycles: 2 });
    await publishManifest({ repo: f.repo, runsDir: f.runsDir, sessionId: "s1", cycle: 1, remote: "origin" });

    assertNoPushFailure(f.runsDir);
    assert.equal(await gitOk(f.repo, ["rev-parse", BRANCH]), tip);
    assert.deepEqual((await lines(f.bare)).map((line) => line.cycle), [1, 2]);
  });

  test("throttled, failed and empty cycles use the closed vocabulary", async () => {
    const f = await fixture();
    const full = { takenAt: new Date(START).toISOString(), weeklyPercentUsed: 99, fiveHourPercentUsed: 99 };
    const governor = createGovernor({ budget: {}, snapshotFile: "unused", readFile: () => JSON.stringify(full) });
    await schedule(f, { governor });
    assertNoPushFailure(f.runsDir);
    const [throttled] = await lines(f.bare);
    assertStrict(throttled);
    assert.equal(throttled.outcome, "throttled");
    assert.equal(throttled.logSha256, null);
    assert.equal(throttled.logBytes, null);
    assert.equal(throttled.note, "no run log: throttled");

    const other = await fixture();
    await schedule(other, {
      cycles: 2,
      runCycle: async ({ cycle }) => {
        if (cycle === 1) throw new Error(`${CANARY} ${WINDOWS_PATH}`);
        return { decision: "nothing-to-do" };
      },
    });
    assertNoPushFailure(other.runsDir);
    const written = await lines(other.bare);
    for (const line of written) assertStrict(line);
    assert.deepEqual(written.map((line) => [line.outcome, line.note]), [
      ["failed", "no run log: failed"],
      ["all-skipped", "no run log"],
    ]);
  });

  test("a branch outside nightshift/ is refused before anything is written", async () => {
    const f = await fixture();
    const before = [await refs(f.repo), await refs(f.bare)];
    for (const branch of ["main", "MASTER", "refs/heads/main", "feature/manifest"]) {
      const result = await publishManifest({ repo: f.repo, runsDir: f.runsDir, sessionId: "s1", cycle: 1, remote: "origin", branch });
      assert.match(result.error, /refusing to write a manifest/, branch);
    }
    assert.deepEqual([await refs(f.repo), await refs(f.bare)], before);
  });

  test("a failure is logged with a kind from a fixed vocabulary and nothing from git", async () => {
    const f = await fixture();
    const publish = (extra) => publishManifest({ repo: f.repo, runsDir: f.runsDir, sessionId: "s1", cycle: 1, remote: "origin", ...extra });
    await publish({ branch: "main" });
    await publish({ remote: "../elsewhere" });
    // A branch called "nightshift" keeps git from creating any ref under that name.
    await gitOk(f.repo, ["update-ref", "refs/heads/nightshift", "HEAD"]);
    await publish();

    const failed = events(f.runsDir, "manifest_push_failed");
    assert.deepEqual(failed.map((e) => [e.kind, e.reason]), [
      ["bad branch name", "refusing to write a manifest outside a nightshift/ branch"],
      ["bad remote name", "the remote is not a plain name"],
      ["ref update failed", "git update-ref exited 128"],
    ]);
    for (const entry of failed) assert.ok(FAILURE_KINDS.includes(entry.kind), entry.kind);
  });

  test("--publish-manifest publishes from the command line and excludes --publish", async () => {
    const f = await fixture();
    const dir = path.join(f.runsDir, "s1");
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date(Date.now() - MINUTE).toISOString();
    const step = { status: "done", attempts: 1, startedAt: at, finishedAt: at, result: { cycle: 1, ok: true, summary: { decision: "reject", reason: "no" } } };
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId: "s1", chore: "schedule", status: "running", createdAt: at, resumes: 0, steps: { "cycle-1": step } }));
    const cli = (...extra) =>
      run(process.execPath, [CLI, "schedule", "docs-drift", "--hours", "0.000001", "--every", "1h", "--session", "s1", "--no-preflight", "--repo", f.repo, ...extra], {
        cwd: f.repo,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });

    const both = await cli("--publish", "origin", "--publish-manifest", "origin");
    assert.equal(both.code, 2);
    assert.match(both.stderr, /--publish and --publish-manifest cannot be used together/);

    const r = await cli("--publish-manifest", "origin");
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assertNoPushFailure(f.runsDir);
    assert.match(r.stdout, /manifest 1: [0-9a-f]{12} -> origin\/nightshift\/manifest-s1/);
    assert.deepEqual((await lines(f.bare)).map((line) => line.outcome), ["reject"]);
  });
});
