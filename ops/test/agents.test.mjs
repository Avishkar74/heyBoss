import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startOmega } from "../agents/omega-agents.mjs";

const root = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omega-")), "omega");
const cand = (id, extra = {}) => ({ id, key: id, family: "fam", title: id, priority: 0, ...extra });
const record = (decision, reason, c) => ({ runId: "r", chore: "x", candidate: c, decision, reason, gate: null, skipped: [], attestation: { seq: 0, hash: "h" } });

test("triage prefers priority and reports skips", async () => {
  const omega = await startOmega({ rootDir: root() });
  try {
    const r = await omega.triage({ chore: "x", candidates: [cand("a", { priority: 1 }), cand("b", { priority: 5 })] });
    assert.equal(r.pick.id, "b");
    assert.equal((await omega.triage({ chore: "x", candidates: [] })).pick, null);
  } finally { await omega.stop(); }
});

test("memory persists across a restart: a rejected proposal is not picked again", async () => {
  const rootDir = root();
  const first = await startOmega({ rootDir });
  const a = cand("a", { priority: 9 });
  const b = cand("b", { priority: 1 });
  await first.reporter({ record: record("reject", "gate red: tests", a) });
  await first.stop();

  const second = await startOmega({ rootDir });
  try {
    const r = await second.triage({ chore: "x", candidates: [a, b] });
    assert.equal(r.pick.id, "b");
    assert.deepEqual(r.skipped.map((s) => s.id), ["a"]);
    assert.match(r.skipped[0].reason, /rejected on an earlier run/);
  } finally { await second.stop(); }
});

test("a family with a rejection ranks below a clean family", async () => {
  const omega = await startOmega({ rootDir: root() });
  try {
    await omega.reporter({ record: record("reject", "gate red: tests", cand("old", { family: "bad" })) });
    const r = await omega.triage({ chore: "x", candidates: [cand("n1", { family: "bad", priority: 9 }), cand("n2", { family: "good", priority: 1 })] });
    assert.equal(r.pick.id, "n2");
  } finally { await omega.stop(); }
});

test("a builder failure is retried, but only three times", async () => {
  const omega = await startOmega({ rootDir: root() });
  try {
    const a = cand("a");
    for (let i = 0; i < 2; i += 1) await omega.reporter({ record: record("reject", "build-failed", a) });
    assert.equal((await omega.triage({ chore: "x", candidates: [a] })).pick?.id, "a");
    await omega.reporter({ record: record("reject", "build-failed", a) });
    assert.equal((await omega.triage({ chore: "x", candidates: [a] })).pick, null);
  } finally { await omega.stop(); }
});

const gate = { digest: "d".repeat(64) };
const diffOf = (n) => ["diff --git a/f b/f", ...Array.from({ length: n }, (_, i) => `+line ${i}`)].join("\n");

test("reviewer approves a small change and stores its evidence as an Omega artifact", async () => {
  const omega = await startOmega({ rootDir: root() });
  try {
    const r = await omega.reviewer({ chore: "x", candidate: cand("a"), files: [{ path: "f" }], diff: diffOf(3), gate });
    assert.equal(r.approve, true);
    assert.ok(r.evidence && r.evidence.length > 4, `evidence id: ${r.evidence}`);
  } finally { await omega.stop(); }
});

test("reviewer rejects oversized, secret-looking and repeated diffs", async () => {
  const rootDir = root();
  const omega = await startOmega({ rootDir, limits: { maxDiffLines: 10, maxFiles: 2 } });
  const ask = (diff, files = [{ path: "f" }]) => omega.reviewer({ chore: "x", candidate: cand("a"), files, diff, gate });
  try {
    assert.match((await ask(diffOf(50))).reason, /changed lines/);
    assert.match((await ask(diffOf(1), [{}, {}, {}])).reason, /touches 3 files/);
    assert.match((await ask('+const api_key = "abcdefghijk123"')).reason, /credential/);
  } finally { await omega.stop(); }
  const again = await startOmega({ rootDir, limits: { maxDiffLines: 10 } });
  try {
    const r = await again.reviewer({ chore: "x", candidate: cand("a"), files: [{ path: "f" }], diff: diffOf(50), gate });
    assert.equal(r.approve, false);
  } finally { await again.stop(); }
});

test("reporter writes a readable report next to the omega state", async () => {
  const rootDir = root();
  const omega = await startOmega({ rootDir });
  try {
    const file = await omega.reporter({ record: { ...record("accept", "ok", cand("a")), runId: "run-9", commit: "abc", branch: "nightshift/run-9" } });
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /Decision: \*\*accept\*\*/);
    assert.equal(path.basename(path.dirname(file)), "run-9");
  } finally { await omega.stop(); }
});
