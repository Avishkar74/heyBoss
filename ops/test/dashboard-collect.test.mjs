import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collect, NOT_RECORDED, sessionOf, nightDate } from "../dashboard/collect.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const runsDir = path.join(root, "runs");
const fixtures = fileURLToPath(new URL("./fixtures/dashboard/", import.meta.url));
const synthetic = path.join(fixtures, "synthetic-attestations.jsonl");
const lines = (file) => fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "dash-"));

test("every entry of the committed log lands in exactly one night", () => {
  const model = collect({ runsDir });
  const total = lines(path.join(runsDir, "attestations.jsonl")).length;
  assert.equal(model.entries.length, total);
  const placed = model.nights.flatMap((n) => n.rows.flatMap((r) => r.entries.map((e) => e.index)));
  assert.deepEqual(placed.sort((a, b) => a - b), Array.from({ length: total }, (_, i) => i));
});

test("nights group by schedule session, and manual runs by the IST date", () => {
  const model = collect({ runsDir });
  const seqs = (id) => model.nights.find((n) => n.id === id).rows.flatMap((r) => r.entries.map((e) => e.seq));
  assert.deepEqual(seqs("2026-12-17"), [0, 1, 2]);
  assert.deepEqual(seqs("compressed-1"), [3, 4, 5]);
  assert.deepEqual(seqs("compressed-2"), [6, 7, 8]);
});

test("all-skipped records are one row with a count and the reasons", () => {
  const night = collect({ runsDir }).nights.find((n) => n.id === "compressed-1");
  assert.equal(night.rows.length, 1);
  assert.equal(night.rows[0].kind, "skipped");
  assert.equal(night.rows[0].candidates.length, 1);
  assert.deepEqual(night.rows[0].candidates[0].records, [3, 4, 5]);
  assert.deepEqual(night.rows[0].candidates[0].reasons, ["this exact proposal was rejected on an earlier run"]);
});

test("the night boundary is 12:00 IST", () => {
  assert.equal(nightDate("2026-12-18T06:29:59.000Z"), "2026-12-17");
  assert.equal(nightDate("2026-12-18T06:30:00.000Z"), "2026-12-18");
});

test("sessionOf reads <session>-c<N> only", () => {
  assert.equal(sessionOf("compressed-2-c1"), "compressed-2");
  assert.equal(sessionOf("20261217174524-dependency-watch"), "");
  assert.equal(sessionOf("run-cx"), "");
});

test("fields the record lacks are marked, not defaulted", () => {
  const entry = collect({ runsDir }).entries[0];
  for (const field of ["diff", "files", "added", "removed", "reasonAt", "appliedAt", "restoredAt", "commit", "branch", "review"]) {
    assert.equal(entry[field], NOT_RECORDED, field);
  }
});

test("synthetic: a kept change with a patch, and an unproven one", () => {
  const model = collect({ runsDir: fixtures, attestationsFile: synthetic });
  const night = model.nights[0];
  assert.equal(night.id, "synthetic-night");
  assert.deepEqual(night.rows.map((r) => r.kind), ["kept", "kept", "discarded", "skipped"]);
  assert.equal(night.counts.kept, 2);
  assert.equal(night.counts.discarded, 1);
  assert.equal(night.counts.notProven, 1);
  const patched = night.rows[0].entries[0];
  assert.equal(patched.files, 1);
  assert.match(patched.diff.sha256, /^[0-9a-f]{64}$/);
  assert.ok(patched.diff.text.includes("+new <line>"));
});

test("an unfinished session is reported, with unexamined not recorded", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, "synthetic-night"));
  fs.writeFileSync(path.join(dir, "synthetic-night", "state.json"), JSON.stringify({ status: "running" }));
  const night = collect({ runsDir: dir, attestationsFile: synthetic }).nights[0];
  assert.equal(night.unfinished, true);
  assert.equal(night.counts.unexamined, NOT_RECORDED);
});

test("a malformed entry fails loudly, naming the file and the field", () => {
  const good = JSON.parse(lines(synthetic)[0]);
  const cases = [
    ["reason", { ...good, reason: undefined }],
    ["gate", { ...good, gate: undefined }],
    ["gate.digest", { ...good, gate: { ...good.gate, digest: 1 } }],
    ["gate.stages[0].status", { ...good, gate: { ...good.gate, stages: [{ name: "scope", status: "warn" }] } }],
    ["decision", { ...good, decision: "maybe" }],
  ];
  for (const [field, entry] of cases) {
    const file = path.join(tmpDir(), "bad.jsonl");
    fs.writeFileSync(file, `${JSON.stringify(entry)}\n`);
    assert.throws(
      () => collect({ runsDir: path.dirname(file), attestationsFile: file }),
      (e) => e.message.includes("bad.jsonl line 1") && e.message.includes(`"${field}"`),
      field,
    );
  }
});

test("a line that is not JSON names the file and line", () => {
  const file = path.join(tmpDir(), "bad.jsonl");
  fs.writeFileSync(file, "{nope\n");
  assert.throws(() => collect({ runsDir: path.dirname(file), attestationsFile: file }), /bad\.jsonl line 1/);
});
