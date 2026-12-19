import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { verifyChain, entryHash, GENESIS } from "../harness/attest.mjs";
import { sha256, canonical } from "../harness/util.mjs";

const chain = createRequire(import.meta.url)("../dashboard/chain.js");
const log = fileURLToPath(new URL("../../runs/attestations.jsonl", import.meta.url));
const real = () =>
  fs.readFileSync(log, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line));

// The harness verifier reads a file; no head anchor is written beside it.
function harnessResult(entries) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dash-chain-")), "chain.jsonl");
  fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  return verifyChain(file);
}

function assertParity(entries) {
  const ours = chain.verifyChain(entries);
  const theirs = harnessResult(entries);
  assert.equal(ours.ok, theirs.ok);
  assert.equal(ours.count, theirs.length);
  assert.equal(ours.head, theirs.head);
  if (!ours.ok) assert.equal(`entry ${ours.brokenAt}: ${ours.reason}`, theirs.error);
  return ours;
}

test("sha256 matches node across block lengths and unicode", () => {
  const samples = ["", "abc", "é€😀", "\ud800", ...[55, 56, 63, 64, 65, 1000].map((n) => "x".repeat(n))];
  for (const sample of samples) assert.equal(chain.sha256(sample), sha256(sample), JSON.stringify(sample));
});

test("canonical matches the harness, undefined included", () => {
  const value = { b: [1, undefined, { d: null, c: undefined }], a: "x", B: 2 };
  assert.equal(chain.canonical(value), canonical(value));
  assert.equal(chain.GENESIS, GENESIS);
  assert.equal(chain.entryHash(real()[0]), entryHash(real()[0]));
});

test("the committed log verifies in both", () => {
  assert.equal(assertParity(real()).ok, true);
});

test("the empty chain verifies in both", () => {
  assert.equal(assertParity([]).head, GENESIS);
});

test("one changed byte of a reason breaks at that record", () => {
  const entries = real();
  entries[3].reason = `T${entries[3].reason.slice(1)}`;
  assert.equal(assertParity(entries).brokenAt, 3);
});

test("a deleted entry breaks where it was", () => {
  const entries = real();
  entries.splice(2, 1);
  assert.equal(assertParity(entries).brokenAt, 2);
});

test("reordered entries break at the first one moved", () => {
  const entries = real();
  [entries[4], entries[5]] = [entries[5], entries[4]];
  assert.equal(assertParity(entries).brokenAt, 4);
});

test("an edited prev breaks at that record", () => {
  const entries = real();
  entries[6].prev = GENESIS;
  assert.equal(assertParity(entries).brokenAt, 6);
});

test("an anchor catches a truncated log", () => {
  const entries = real();
  const anchor = { length: entries.length, head: entries.at(-1).hash };
  assert.equal(chain.verifyChain(entries, anchor).ok, true);
  assert.equal(chain.verifyChain(entries.slice(0, -1), anchor).ok, false);
});
