import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAnalysisOutage, startOmega } from "../agents/omega-agents.mjs";
import { readChain, verifyChain } from "../harness/attest.mjs";
import { runChore } from "../harness/loop.mjs";
import { triageCheck } from "../triage-check.mjs";
import { makeRepo, makeConfig, fakeChore, fakeBuilder, loopDeps, sonarMissing, tmpFile } from "./helpers.mjs";

const root = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omega-")), "omega");
const cand = (id) => ({ id, key: id, family: "fam", title: id, priority: 0 });
const record = (reason, c) => ({ runId: "r", chore: "x", candidate: c, decision: "reject", reason, gate: null, skipped: [], attestation: { seq: 0, hash: "h" } });

const missing = (branch) =>
  `gate red: static-analysis [unavailable] no SonarQube Cloud analysis exists for ${branch}: a pull request has to be opened and analysed by CI before it can be judged`;
const REAL = [missing("nightshift/first-c1"), missing("nightshift/second-c1")];
const FAILED = "gate red: tests [failed] exit 1 | static-analysis [unavailable] no analyser";
const outage = "the analysis was unavailable";

const CASES = [
  [REAL[0], true],
  [REAL[1], true],
  ["gate red: static-analysis [unavailable] no analyser", true],
  ["gate red: coverage [unavailable] none | static-analysis [unavailable] none", true],
  [FAILED, false],
  ["gate red: static-analysis [unavailable] none | tests [failed] exit 1", false],
  ["gate red: tests [failed] saw [unavailable] in output", false],
  ["gate red: static-analysis [unavailable] a | b", false],
  ["gate red: ", false],
  ["gate red: [unavailable]", false],
  ["review rejected: static-analysis [unavailable]", false],
  ["build-failed", false],
  ["", false],
  ["%%% not a reason ]][[", false],
  [undefined, false],
];

test("only a red gate made wholly of unavailable stages is an outage", () => {
  for (const [reason, want] of CASES) assert.equal(isAnalysisOutage(reason), want, String(reason));
});

// Stores each reason as a rejection of one proposal, then asks triage in a fresh process over that memory.
async function triageAfter(reasons, triageLimits) {
  const rootDir = root();
  const a = cand("a");
  const first = await startOmega({ rootDir });
  try {
    for (const reason of reasons) await first.reporter({ record: record(reason, a) });
  } finally {
    await first.stop();
  }
  const second = await startOmega({ rootDir, triageLimits });
  try {
    const stored = second.memory("triage").recall().map((e) => e.data).filter((d) => d.type === "outcome");
    return { stored, ...(await second.triage({ chore: "x", candidates: [a] })) };
  } finally {
    await second.stop();
  }
}

test("two stored outages with retryable false no longer rule the candidate out", async () => {
  const r = await triageAfter(REAL);
  // What the old rule read: not retryable, so any one of these skipped the key for good.
  assert.deepEqual(r.stored.map((d) => [d.decision, d.retryable]), [["reject", false], ["reject", false]]);
  assert.equal(r.pick?.id, "a");
  assert.deepEqual(r.skipped, []);
});

test("a failed stage is still final, alone or among outages", async () => {
  for (const reasons of [[FAILED], [REAL[0], "gate red: tests [failed] exit 1", REAL[1]]]) {
    const r = await triageAfter(reasons);
    assert.equal(r.pick, null);
    assert.match(r.skipped[0].reason, /rejected on an earlier run/);
  }
});

test("retries stop exactly at infraRetryLimit, and the default is 3", async () => {
  for (const [limits, max] of [[undefined, 3], [{ infraRetryLimit: 5 }, 5]]) {
    assert.equal((await triageAfter(Array(max - 1).fill(REAL[0]), limits)).pick?.id, "a");
    const r = await triageAfter(Array(max).fill(REAL[0]), limits);
    assert.equal(r.pick, null);
    assert.deepEqual(r.skipped, [{ id: "a", reason: `${outage} ${max} times; limit reached` }]);
  }
});

test("outages and builder failures are counted apart", async () => {
  const r = await triageAfter(["build-failed", "build-failed", REAL[0], REAL[1]]);
  assert.equal(r.pick?.id, "a");
});

test("five cycles with the analysis unavailable: each attempts the candidate and each is a reject", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const builder = fakeBuilder();
  const rootDir = root();
  const results = [];
  for (let cycle = 1; cycle <= 5; cycle += 1) {
    const omega = await startOmega({ rootDir, triageLimits: { infraRetryLimit: 24 } });
    try {
      const deps = loopDeps({ agents: omega, builder, sonar: sonarMissing });
      results.push(await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps, runId: `run${cycle}`, attestFile }));
    } finally {
      await omega.stop();
    }
  }
  assert.equal(builder.calls.length, 5);
  // The reporter remembered every one of the five rejections.
  const after = await startOmega({ rootDir });
  try {
    const stored = after.memory("triage").recall().filter((e) => e.data.type === "outcome");
    assert.deepEqual(stored.map((e) => e.data.decision), Array(5).fill("reject"));
  } finally {
    await after.stop();
  }
  for (const r of results) {
    assert.equal(r.gate.pass, false);
    assert.equal(r.gate.stages.find((s) => s.name === "static-analysis").status, "unavailable");
    assert.equal(isAnalysisOutage(r.reason), true, r.reason);
  }
  const chain = readChain(attestFile);
  assert.deepEqual(chain.map((e) => e.decision), Array(5).fill("reject"));
  assert.deepEqual(chain.map((e) => e.gate.pass), Array(5).fill(false));
  assert.equal(verifyChain(attestFile).ok, true);
});

test("the dry check picks or reports none, and leaves the real memory untouched", async () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-runs-"));
  const omega = await startOmega({ rootDir: path.join(runsDir, "omega") });
  try {
    await omega.reporter({ record: { ...record(REAL[0], { ...cand("c1"), key: "k1" }), chore: "fake-chore" } });
  } finally {
    await omega.stop();
  }
  const snapshot = () =>
    fs.readdirSync(path.join(runsDir, "omega"), { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => path.join(d.parentPath, d.name))
      .sort((a, b) => a.localeCompare(b))
      .map((file) => [file, fs.readFileSync(file, "base64")]);
  const before = snapshot();
  const lines = [];
  const check = (config) => triageCheck({ chore: fakeChore(), repo: runsDir, runsDir, config, print: (text) => lines.push(text) });
  assert.equal(await check({}), 0);
  assert.match(lines[0], /PICK: c1$/);
  assert.equal(await check({ triage: { infraRetryLimit: 1 } }), 3);
  assert.match(lines[1], /PICK: none$/);
  assert.match(lines[1], /the analysis was unavailable 1 times; limit reached/);
  assert.deepEqual(snapshot(), before);
});
