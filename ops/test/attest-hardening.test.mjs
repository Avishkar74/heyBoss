import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendAttestation, verifyChain, readChain, entryHash, GENESIS } from "../harness/attest.mjs";

const SELF = fileURLToPath(import.meta.url);
const clock = () => "2026-01-01T00:00:00.000Z";

if (process.env.ATTEST_CHILD_FILE) {
  // Child mode for the concurrency tests: wait for the shared start time, append once, report.
  const startAt = Number(process.env.ATTEST_CHILD_START);
  while (Date.now() < startAt) { /* spin so both children start together */ }
  let result;
  try {
    const entry = appendAttestation(process.env.ATTEST_CHILD_FILE, { runId: process.env.ATTEST_CHILD_RUN, decision: "accept" }, clock);
    result = { ok: true, seq: entry.seq };
  } catch (error) {
    result = { ok: false, code: error.code ?? null, message: error.message };
  }
  process.send(result, () => process.exit(0));
} else {
  registerTests();
}

function registerTests() {
  const tmp = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "att-hard-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "chain.jsonl");
  };
  const lines = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  const writeLines = (f, ls) => fs.writeFileSync(f, ls.map((l) => `${l}\n`).join(""));
  const build = (t, n) => {
    const f = tmp(t);
    for (let i = 0; i < n; i += 1) appendAttestation(f, { runId: `r${i}`, n: i }, clock);
    return f;
  };
  const rehash = (entry) => JSON.stringify({ ...entry, hash: entryHash(entry) });
  const assertBroken = (f, pattern) => {
    let check;
    assert.doesNotThrow(() => { check = verifyChain(f); });
    assert.equal(check.ok, false, JSON.stringify(check));
    if (pattern) assert.match(check.error, pattern);
    return check;
  };

  test("a valid chain verifies and writes a head anchor", (t) => {
    const f = build(t, 3);
    const check = verifyChain(f);
    assert.equal(check.ok, true);
    assert.equal(check.length, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${f}.head`, "utf8")), { length: 3, head: check.head });
    assert.equal(fs.existsSync(`${f}.lock`), false, "the lock is released");
  });

  test("a modified entry is detected", (t) => {
    const f = build(t, 2);
    const ls = lines(f);
    ls[0] = ls[0].replace('"n":0', '"n":9');
    writeLines(f, ls);
    assertBroken(f, /entry 0: content/);
  });

  test("a deleted middle entry is detected", (t) => {
    const f = build(t, 3);
    const ls = lines(f);
    writeLines(f, [ls[0], ls[2]]);
    assertBroken(f, /entry 1/);
  });

  test("a reordered entry is detected", (t) => {
    const f = build(t, 3);
    const ls = lines(f);
    writeLines(f, [ls[0], ls[2], ls[1]]);
    assertBroken(f, /entry 1: bad seq/);
  });

  test("a wrong seq is detected even when the hash is recomputed", (t) => {
    const f = build(t, 2);
    const ls = lines(f);
    ls[1] = rehash({ ...JSON.parse(ls[1]), seq: 5 });
    writeLines(f, ls);
    assertBroken(f, /entry 1: bad seq 5/);
  });

  test("a missing prev is detected even when the hash is recomputed", (t) => {
    const f = build(t, 2);
    const ls = lines(f);
    const entry = JSON.parse(ls[1]);
    delete entry.prev;
    ls[1] = rehash(entry);
    writeLines(f, ls);
    assertBroken(f, /entry 1: prev is missing/);
  });

  test("a malformed line fails without throwing", (t) => {
    const f = build(t, 1);
    fs.appendFileSync(f, "{not json\n");
    assertBroken(f, /unreadable/);
  });

  for (const line of ["null", "1", "[]", '"text"', "true"]) {
    test(`a non-object line ${line} fails without throwing`, (t) => {
      const f = build(t, 1);
      fs.appendFileSync(f, `${line}\n`);
      assertBroken(f, /entry 1: not an object/);
    });
  }

  test("a non-numeric seq or non-hex hash fails", (t) => {
    const f = build(t, 1);
    const entry = JSON.parse(lines(f)[0]);
    writeLines(f, [JSON.stringify({ ...entry, seq: "0" })]);
    assertBroken(f, /seq is missing or not a number/);
    writeLines(f, [JSON.stringify({ ...entry, hash: "abc" })]);
    assertBroken(f, /hash is missing/);
  });

  test("truncation at an entry boundary is caught by the anchor", (t) => {
    const f = build(t, 3);
    writeLines(f, lines(f).slice(0, 2));
    assertBroken(f, /anchor: log has 2 entries, anchor records 3/);
    assert.throws(() => appendAttestation(f, { runId: "x" }, clock), (e) => e.code === "chain_broken");
  });

  test("truncation to an empty file is caught by the anchor", (t) => {
    const f = build(t, 2);
    fs.writeFileSync(f, "");
    assertBroken(f, /anchor/);
  });

  test("deleting the log is caught by the anchor", (t) => {
    const f = build(t, 2);
    fs.unlinkSync(f);
    assertBroken(f, /anchor: the log is absent/);
    assert.throws(() => appendAttestation(f, { runId: "x" }, clock), (e) => e.code === "chain_broken");
    assert.equal(fs.existsSync(f), false, "nothing is written");
  });

  test("a rewritten chain that does not match the anchored head fails", (t) => {
    const f = build(t, 2);
    const ls = lines(f);
    const first = JSON.parse(ls[0]);
    const forged0 = JSON.parse(rehash({ ...first, n: 42 }));
    const second = JSON.parse(ls[1]);
    const forged1 = rehash({ ...second, prev: forged0.hash });
    writeLines(f, [JSON.stringify(forged0), forged1]);
    assertBroken(f, /anchor: entry 1 does not match/);
  });

  test("no anchor means no anchor check", (t) => {
    const f = build(t, 2);
    fs.unlinkSync(`${f}.head`);
    writeLines(f, lines(f).slice(0, 1));
    assert.equal(verifyChain(f).ok, true);
  });

  test("a malformed anchor fails closed", (t) => {
    const f = build(t, 1);
    fs.writeFileSync(`${f}.head`, '{"length":"x"}');
    assertBroken(f, /anchor is malformed/);
  });

  test("a duplicate runId is rejected and nothing is written", (t) => {
    const f = build(t, 1);
    const before = fs.readFileSync(f, "utf8");
    const anchorBefore = fs.readFileSync(`${f}.head`, "utf8");
    let returned = "unset";
    assert.throws(() => { returned = appendAttestation(f, { runId: "r0", n: 7 }, clock); }, (e) => e.code === "duplicate_run");
    assert.equal(returned, "unset");
    assert.equal(fs.readFileSync(f, "utf8"), before);
    assert.equal(fs.readFileSync(`${f}.head`, "utf8"), anchorBefore);
    assert.equal(fs.existsSync(`${f}.lock`), false, "the lock is released after a refusal");
  });

  test("verifyChain fails when two entries share a runId", (t) => {
    const f = build(t, 1);
    fs.unlinkSync(`${f}.head`);
    const first = JSON.parse(lines(f)[0]);
    const dup = { runId: "r0", n: 1, seq: 1, ts: clock(), prev: first.hash };
    fs.appendFileSync(f, `${rehash(dup)}\n`);
    assertBroken(f, /entry 1: duplicate runId/);
  });

  for (const key of ["seq", "ts", "prev", "hash"]) {
    test(`reserved key ${key} in fields is rejected`, (t) => {
      const f = tmp(t);
      assert.throws(() => appendAttestation(f, { runId: "a", [key]: 1 }, clock), (e) => e.code === "invalid_fields");
      assert.equal(fs.existsSync(f), false);
    });
  }

  test("non-JSON-stable values are normalised and the entry verifies", (t) => {
    const f = tmp(t);
    const entry = appendAttestation(f, { runId: "a", when: new Date(0), bad: NaN, gone: undefined, fn: () => 1 }, clock);
    assert.equal(entry.when, "1970-01-01T00:00:00.000Z");
    assert.equal(entry.bad, null);
    assert.equal("gone" in entry, false);
    assert.equal("fn" in entry, false);
    assert.deepEqual(readChain(f)[0], entry);
    assert.equal(verifyChain(f).ok, true);
  });

  test("values that cannot be serialised are rejected", (t) => {
    const f = tmp(t);
    const cyclic = { runId: "a" };
    cyclic.self = cyclic;
    assert.throws(() => appendAttestation(f, cyclic, clock), (e) => e.code === "invalid_fields");
    assert.throws(() => appendAttestation(f, { runId: "b", big: 1n }, clock), (e) => e.code === "invalid_fields");
    assert.throws(() => appendAttestation(f, { toJSON: () => ({ seq: 9 }) }, clock), (e) => e.code === "invalid_fields");
    assert.equal(fs.existsSync(f), false);
  });

  test("a stale lock held by a dead pid is broken", (t) => {
    const f = tmp(t);
    fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: 2 ** 30, since: clock() }));
    const entry = appendAttestation(f, { runId: "a" }, clock, { lockTimeoutMs: 2000 });
    assert.equal(entry.prev, GENESIS);
    assert.equal(fs.existsSync(`${f}.lock`), false);
  });

  test("a live lock that never goes stale times out without writing", (t) => {
    const f = tmp(t);
    fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.pid, since: clock() }));
    assert.throws(() => appendAttestation(f, { runId: "a" }, clock, { lockTimeoutMs: 200, staleLockMs: 60_000 }), (e) => e.code === "lock_timeout");
    assert.equal(fs.existsSync(f), false);
  });

  const appendInChild = (file, runId, startAt) =>
    new Promise((resolve, reject) => {
      const child = fork(SELF, [], {
        execArgv: [],
        env: { ...process.env, ATTEST_CHILD_FILE: file, ATTEST_CHILD_RUN: runId, ATTEST_CHILD_START: String(startAt) },
        stdio: ["ignore", "inherit", "inherit", "ipc"]
      });
      let message = null;
      child.on("message", (m) => { message = m; });
      child.on("error", reject);
      child.on("exit", (code) => (message ? resolve(message) : reject(new Error(`child exited ${code} without a result`))));
    });

  test("two concurrent appends for different run ids give a valid chain of length 2", async (t) => {
    const f = tmp(t);
    const startAt = Date.now() + 1000;
    const results = await Promise.all([appendInChild(f, "run-a", startAt), appendInChild(f, "run-b", startAt)]);
    assert.deepEqual(results.map((r) => r.ok), [true, true], JSON.stringify(results));
    assert.deepEqual(results.map((r) => r.seq).sort(), [0, 1]);
    const check = verifyChain(f);
    assert.equal(check.ok, true, check.error);
    assert.equal(check.length, 2);
    assert.deepEqual(readChain(f).map((e) => e.runId).sort(), ["run-a", "run-b"]);
  });

  test("two concurrent appends for the same run id leave exactly one entry", async (t) => {
    const f = tmp(t);
    const startAt = Date.now() + 1000;
    const results = await Promise.all([appendInChild(f, "same", startAt), appendInChild(f, "same", startAt)]);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.code), ["duplicate_run"]);
    const check = verifyChain(f);
    assert.equal(check.ok, true, check.error);
    assert.equal(check.length, 1);
  });
}
