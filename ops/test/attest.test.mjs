import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendAttestation, verifyChain, GENESIS } from "../harness/attest.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "att-")), "chain.jsonl");
const clock = () => "2026-01-01T00:00:00.000Z";

test("empty chain verifies and heads at genesis", () => {
  const f = tmp();
  assert.deepEqual(verifyChain(f), { ok: true, length: 0, head: GENESIS });
});

test("each entry links to the previous hash", () => {
  const f = tmp();
  const a = appendAttestation(f, { decision: "accept" }, clock);
  const b = appendAttestation(f, { decision: "reject" }, clock);
  assert.equal(a.prev, GENESIS);
  assert.equal(b.prev, a.hash);
  assert.equal(verifyChain(f).length, 2);
});

test("editing an earlier entry is detected", () => {
  const f = tmp();
  appendAttestation(f, { decision: "reject" }, clock);
  appendAttestation(f, { decision: "accept" }, clock);
  const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  lines[0] = lines[0].replace('"reject"', '"accept"');
  fs.writeFileSync(f, lines.join("\n") + "\n");
  const check = verifyChain(f);
  assert.equal(check.ok, false);
  assert.match(check.error, /entry 0/);
});

test("deleting a middle entry is detected", () => {
  const f = tmp();
  for (let i = 0; i < 3; i += 1) appendAttestation(f, { n: i }, clock);
  const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  fs.writeFileSync(f, [lines[0], lines[2]].join("\n") + "\n");
  assert.equal(verifyChain(f).ok, false);
});

test("append refuses to extend a broken chain and writes nothing", () => {
  const f = tmp();
  appendAttestation(f, { n: 0 }, clock);
  fs.appendFileSync(f, "{\"seq\":1,\"prev\":\"bad\",\"hash\":\"bad\"}\n");
  const before = fs.readFileSync(f, "utf8");
  assert.throws(() => appendAttestation(f, { n: 2 }, clock), (e) => e.code === "chain_broken");
  assert.equal(fs.readFileSync(f, "utf8"), before);
});
