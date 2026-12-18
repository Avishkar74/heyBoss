// Regression tests for the SonarQube findings fixed in ops/report: the linear rewrites behave
// exactly like the regular expressions they replaced and stay fast on adversarial input, and the
// morning report counts are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendAttestation } from "../harness/attest.mjs";
import { stripTrailingEquals, challengeOf, makePkcePair } from "../report/google-oauth.mjs";
import { splitMessage } from "../report/adapters/telegram.mjs";
import { buildMorningReport } from "../report/morning.mjs";

const ADVERSARIAL = 100_000;

// The previous implementations, kept here only as the reference behaviour.
const oldStrip = (text) => text.replace(/=+$/, "");
const oldBase64url = (buffer) => Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const oldTrimEnd = (text) => String(text ?? "").replace(/\s+$/, "");

const timed = (fn) => {
  const start = process.hrtime.bigint();
  const result = fn();
  return { result, ms: Number(process.hrtime.bigint() - start) / 1e6 };
};

test("stripTrailingEquals matches the old /=+$/ replace on normal inputs", () => {
  for (const input of ["", "=", "==", "abc", "abc=", "abc==", "a=b", "a=b=", "=abc", "==a==", "a b=\n=", "ÿ=="]) {
    assert.equal(stripTrailingEquals(input), oldStrip(input), JSON.stringify(input));
  }
});

test("base64url output (via challengeOf and makePkcePair) is unchanged", () => {
  for (const verifier of ["", "a", "ab", "abc", "verifier-123", "x".repeat(43), "x".repeat(128)]) {
    const expected = oldBase64url(crypto.createHash("sha256").update(verifier, "ascii").digest());
    assert.equal(challengeOf(verifier), expected);
  }
  const { verifier, challenge, method } = makePkcePair();
  assert.equal(verifier.length, 43);
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, challengeOf(verifier));
  assert.equal(method, "S256");
});

test("stripTrailingEquals is fast on a 100000-character adversarial input", () => {
  const allEquals = "=".repeat(ADVERSARIAL);
  const equalsThenChar = `${"=".repeat(ADVERSARIAL)}a`;
  let run = timed(() => stripTrailingEquals(allEquals));
  assert.equal(run.result, "");
  assert.ok(run.ms < 1000, `took ${run.ms}ms`);
  run = timed(() => stripTrailingEquals(equalsThenChar));
  assert.equal(run.result, equalsThenChar);
  assert.ok(run.ms < 1000, `took ${run.ms}ms`);
});

test("splitMessage trims trailing whitespace exactly like the old /\\s+$/ replace", () => {
  const inputs = [
    "",
    "   ",
    "hello",
    "hello   ",
    "hello\n\n\n",
    "  lead and trail \t\r\n",
    "line one\nline two\r\n\r\n",
    "nbsp\u00a0\u2028\ufeff",
    "a \n b \n",
  ];
  for (const input of inputs) {
    assert.equal(String(input).trimEnd(), oldTrimEnd(input), JSON.stringify(input));
    const expected = oldTrimEnd(input)
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "");
    // Short inputs fit in one chunk; the chunk content equals the old trimmed text when non-blank.
    const chunks = splitMessage(input);
    if (expected.length === 0) assert.deepEqual(chunks, []);
    else assert.deepEqual(chunks, [oldTrimEnd(input).split(/\r?\n/).join("\n")]);
  }
  assert.deepEqual(splitMessage(null), []);
  assert.deepEqual(splitMessage(undefined), []);
  assert.deepEqual(splitMessage("aaaa bbbb", 4), ["aaaa", " bbb", "b"]);
  assert.deepEqual(splitMessage("one\ntwo\nthree  \n", 7), ["one\ntwo", "three"]);
});

test("splitMessage is fast on a 100000-character adversarial whitespace input", () => {
  const spacesThenChar = `${" ".repeat(ADVERSARIAL)}x`;
  let run = timed(() => splitMessage(spacesThenChar));
  // 25 whitespace-only 4000-character pieces are dropped, leaving the final character.
  assert.deepEqual(run.result, ["x"]);
  assert.ok(run.ms < 1000, `took ${run.ms}ms`);
  const mixed = `${" \t".repeat(ADVERSARIAL / 2)}x${" ".repeat(ADVERSARIAL)}`;
  run = timed(() => splitMessage(mixed));
  assert.deepEqual(run.result, ["x"]);
  assert.ok(run.ms < 1000, `took ${run.ms}ms`);
  run = timed(() => splitMessage(" ".repeat(ADVERSARIAL)));
  assert.deepEqual(run.result, []);
  assert.ok(run.ms < 1000, `took ${run.ms}ms`);
});

test("morning report counts still filter the same runs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ns-findings-"));
  const runsDir = path.join(root, "runs");
  const chain = path.join(root, "attest", "chain.jsonl");
  fs.mkdirSync(runsDir, { recursive: true });
  const T0 = "2026-12-17T22:00:00.000Z";
  const stages = [{ name: "tests", status: "passed", detail: "exit 0" }];
  const done = (result) => ({ status: "done", attempts: 1, startedAt: T0, finishedAt: T0, result });
  const decisions = { r1: "accept", r2: "reject", r3: "accept", r4: "reject", r5: "reject" };
  for (const [runId, decision] of Object.entries(decisions)) {
    const commit = "c".repeat(40);
    const gate = { pass: true, digest: "0".repeat(64), stages, files: [] };
    const entry = appendAttestation(
      chain,
      {
        runId,
        chore: "fake-chore",
        candidate: { id: "c1", key: "k1", family: "f", title: `title of ${runId}` },
        commit,
        branch: decision === "accept" ? `nightshift/${runId}` : null,
        gate: { pass: true, digest: gate.digest, stages: stages.map(({ name, status }) => ({ name, status })) },
        decision,
        reason: "looks fine",
      },
      () => T0,
    );
    const steps = {
      detect: done([{ id: "c1", title: `title of ${runId}` }]),
      triage: done({ pick: { id: "c1", key: "k1", family: "f", title: `title of ${runId}` }, skipped: [] }),
      worktree: done({ path: "/wt", branch: `nightshift/${runId}`, baseCommit: "b".repeat(40) }),
      setup: done({ ok: true }),
      build: done({ name: "fake-builder", ok: true, attempts: [{ attempt: 1, code: 0 }] }),
      commit: done({ commit }),
      gate: done(gate),
      attest: done({ ...entry, decision }),
      report: done("report.md"),
    };
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "state.json"),
      JSON.stringify({ runId, chore: "fake-chore", status: "done", createdAt: T0, resumes: 0, steps, finishedAt: T0, summary: { decision, reason: "looks fine" } }),
    );
    fs.writeFileSync(
      path.join(dir, "log.ndjson"),
      [
        { ts: T0, event: "run_start", chore: "fake-chore", runId },
        { ts: T0, event: "run_end", status: "done", decision, reason: "looks fine", runId },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
  }
  const report = buildMorningReport({ runsDir, attestationsFile: chain, now: () => "2026-12-18T07:00:00.000Z" });
  assert.equal(report.counts.runs, 5);
  assert.equal(report.counts.accepted, 2);
  assert.equal(report.counts.rejected, 3);
  assert.equal(report.counts.failed, 0);
  assert.equal(report.counts.incomplete, 0);
  assert.equal(report.counts.skipped, 0);
  assert.equal(report.counts.resumed, 0);
  assert.match(report.headline, /2 accepted/);
  assert.match(report.headline, /3 rejected/);
  assert.match(report.headline, /of 5 runs/);
});
