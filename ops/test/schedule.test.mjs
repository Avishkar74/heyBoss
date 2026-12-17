import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSchedule } from "../harness/schedule.mjs";
import { readState } from "../harness/runrecord.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

const made = [];
const tmpDir = () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ns-sched-"));
  made.push(base);
  return path.join(base, "session");
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const readLog = (dir) =>
  fs.readFileSync(path.join(dir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** A fake clock: sleep advances time instantly, so nothing really waits. */
function fakeClock(start = T0) {
  let t = start;
  const sleeps = [];
  return {
    sleeps,
    now: () => new Date(t).toISOString(),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
    ms: () => t
  };
}

/** A runCycle that records every call. */
function recorder(behaviour = () => ({ done: true })) {
  const calls = [];
  const fn = async (arg) => {
    calls.push(arg);
    return behaviour(arg);
  };
  return { calls, fn };
}

test("runs ceil(hours/everyMs) cycles, at least one, and ends at the deadline", async () => {
  for (const [hours, everyMs, expected] of [
    [1, 15 * MIN, 4],
    [1, 25 * MIN, 3],
    [2, HOUR, 2],
    [0.001, HOUR, 1]
  ]) {
    const clock = fakeClock();
    const dir = tmpDir();
    const rc = recorder();
    const res = await runSchedule({ dir, sessionId: "s", hours, everyMs, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
    assert.equal(rc.calls.length, expected, `hours=${hours} everyMs=${everyMs}`);
    assert.deepEqual(rc.calls.map((c) => c.cycle), Array.from({ length: expected }, (_, i) => i + 1));
    assert.equal(res.cycles.length, expected);
    assert.equal(res.resumed, false);
    assert.equal(res.endedAt, new Date(T0 + hours * HOUR).toISOString());
    assert.ok(clock.sleeps.every((ms) => ms > 0 && ms <= 30_000), "sleeps are bounded");
    const state = readState(dir);
    assert.equal(state.status, "done");
    assert.deepEqual(state.summary, { cycles: expected, failed: 0 });
  }
});

test("each cycle starts no earlier than its due time", async () => {
  const clock = fakeClock();
  const seen = [];
  await runSchedule({
    dir: tmpDir(), sessionId: "s", hours: 1, everyMs: 20 * MIN, now: clock.now, sleep: clock.sleep,
    runCycle: async ({ cycle }) => { seen.push([cycle, clock.ms() - T0]); return null; }
  });
  assert.deepEqual(seen, [[1, 0], [2, 20 * MIN], [3, 40 * MIN]]);
});

test("cycle runId is <session>-c<n> and summaries are returned", async () => {
  const clock = fakeClock();
  const rc = recorder(({ cycle }) => ({ n: cycle * 10 }));
  const res = await runSchedule({ dir: tmpDir(), sessionId: "night-7", hours: 1, everyMs: 30 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(rc.calls, [{ cycle: 1, runId: "night-7-c1" }, { cycle: 2, runId: "night-7-c2" }]);
  assert.deepEqual(res.cycles, [
    { cycle: 1, ok: true, summary: { n: 10 } },
    { cycle: 2, ok: true, summary: { n: 20 } }
  ]);
  assert.equal(res.sessionId, "night-7");
});

test("a throwing cycle is recorded {ok:false,error} and later cycles still run", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const rc = recorder(({ cycle }) => {
    if (cycle === 2) throw new Error("boom");
    if (cycle === 3) throw "plain string"; // eslint-disable-line no-throw-literal
    return { cycle };
  });
  const res = await runSchedule({ dir, sessionId: "s", hours: 1, everyMs: 15 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
  assert.equal(rc.calls.length, 4);
  assert.deepEqual(res.cycles, [
    { cycle: 1, ok: true, summary: { cycle: 1 } },
    { cycle: 2, ok: false, error: "boom" },
    { cycle: 3, ok: false, error: "plain string" },
    { cycle: 4, ok: true, summary: { cycle: 4 } }
  ]);
  const state = readState(dir);
  assert.equal(state.status, "done");
  assert.deepEqual(state.summary, { cycles: 4, failed: 2 });
  // The step itself completes; the failure lives in its result.
  assert.equal(state.steps["cycle-2"].status, "done");
  const failed = readLog(dir).filter((e) => e.event === "cycle_failed");
  assert.deepEqual(failed.map((e) => [e.cycle, e.message]), [[2, "boom"], [3, "plain string"]]);
});

test("a non-JSON cycle result counts as a failed cycle, not a dead schedule", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const circular = {};
  circular.self = circular;
  const rc = recorder(({ cycle }) => (cycle === 1 ? { big: 10n } : cycle === 2 ? circular : { fine: true }));
  const res = await runSchedule({ dir, sessionId: "s", hours: 1, everyMs: 20 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
  assert.equal(rc.calls.length, 3);
  assert.equal(res.cycles[0].ok, false);
  assert.match(res.cycles[0].error, /BigInt/);
  assert.equal(res.cycles[1].ok, false);
  assert.match(res.cycles[1].error, /circular/i);
  assert.deepEqual(res.cycles[2], { cycle: 3, ok: true, summary: { fine: true } });
  assert.deepEqual(readState(dir).summary, { cycles: 3, failed: 2 });
});

test("a restart skips finished cycles and never runs one twice", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const rc = recorder(({ cycle }) => ({ cycle }));
  // First run dies while waiting for cycle 3 (cycles 1 and 2 finished).
  let dying = false;
  const killingSleep = async (ms) => {
    if (dying) throw new Error("killed");
    await clock.sleep(ms);
  };
  const first = runSchedule({
    dir, sessionId: "s", hours: 1, everyMs: 20 * MIN, now: clock.now, sleep: killingSleep,
    runCycle: async (arg) => { const r = await rc.fn(arg); if (arg.cycle === 2) dying = true; return r; }
  });
  await assert.rejects(first, /killed/);
  assert.deepEqual(rc.calls.map((c) => c.cycle), [1, 2]);
  assert.equal(readState(dir).status, "running");

  const second = await runSchedule({ dir, sessionId: "s", hours: 1, everyMs: 20 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(rc.calls.map((c) => c.cycle), [1, 2, 3], "each cycle ran exactly once");
  assert.equal(second.resumed, true);
  assert.deepEqual(second.cycles.map((c) => c.cycle), [1, 2, 3]);
  assert.ok(second.cycles.every((c) => c.ok));
  const log = readLog(dir);
  assert.deepEqual(log.filter((e) => e.event === "step_skipped").map((e) => e.step), ["cycle-1", "cycle-2"]);
  assert.equal(log.filter((e) => e.event === "session_resumed").length, 1);

  // A third start over a finished schedule runs nothing at all.
  const third = await runSchedule({ dir, sessionId: "s", hours: 1, everyMs: 20 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep });
  assert.equal(rc.calls.length, 3);
  assert.deepEqual(third.cycles, second.cycles);
  assert.equal(readState(dir).status, "done");
});

test("a cycle left running reruns with the same runId; the original start time is kept", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const calls = [];
  let reachedCycle2;
  const reached = new Promise((r) => { reachedCycle2 = r; });
  // First run is "killed" mid cycle 2: the promise never settles.
  runSchedule({
    dir, sessionId: "sess", hours: 1, everyMs: 20 * MIN, now: clock.now, sleep: clock.sleep,
    runCycle: ({ cycle, runId }) => {
      calls.push(["first", cycle, runId]);
      if (cycle === 2) { reachedCycle2(); return new Promise(() => {}); }
      return { cycle };
    }
  });
  await reached;
  const before = readState(dir);
  assert.equal(before.steps["cycle-2"].status, "running");
  const createdAt = before.createdAt;
  assert.equal(createdAt, new Date(T0).toISOString());

  // Restart happens later; the schedule must still be measured from T0.
  clock.advance(5 * MIN);
  const res = await runSchedule({
    dir, sessionId: "sess", hours: 1, everyMs: 20 * MIN, now: clock.now, sleep: clock.sleep,
    runCycle: async ({ cycle, runId }) => { calls.push(["second", cycle, runId]); return { cycle }; }
  });
  assert.deepEqual(calls, [
    ["first", 1, "sess-c1"],
    ["first", 2, "sess-c2"],
    ["second", 2, "sess-c2"],
    ["second", 3, "sess-c3"]
  ]);
  const state = readState(dir);
  assert.equal(state.createdAt, createdAt);
  assert.equal(state.steps["cycle-2"].attempts, 2);
  assert.equal(state.status, "done");
  assert.equal(res.resumed, true);
  assert.equal(res.endedAt, new Date(T0 + HOUR).toISOString(), "deadline counts from the original start");
});

test("afterCycle runs as its own step publish-<n> with the cycle entry", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const seen = [];
  const res = await runSchedule({
    dir, sessionId: "s", hours: 1, everyMs: 30 * MIN, now: clock.now, sleep: clock.sleep,
    runCycle: async ({ cycle }) => { if (cycle === 2) throw new Error("bad"); return { cycle }; },
    afterCycle: async (arg) => { seen.push(arg); return { published: arg.cycle }; }
  });
  assert.deepEqual(seen, [
    { cycle: 1, runId: "s-c1", entry: { cycle: 1, ok: true, summary: { cycle: 1 } } },
    { cycle: 2, runId: "s-c2", entry: { cycle: 2, ok: false, error: "bad" } }
  ]);
  const state = readState(dir);
  assert.equal(state.steps["publish-1"].status, "done");
  assert.deepEqual(state.steps["publish-1"].result, { published: 1 });
  assert.deepEqual(state.steps["publish-2"].result, { published: 2 });
  const order = readLog(dir).filter((e) => e.event === "step_start").map((e) => e.step);
  assert.deepEqual(order, ["cycle-1", "publish-1", "cycle-2", "publish-2"]);
  assert.equal(res.cycles.length, 2);
});

test("an afterCycle that throws logs publish_failed and neither fails the cycle nor stops the schedule", async () => {
  const clock = fakeClock();
  const dir = tmpDir();
  const rc = recorder(({ cycle }) => ({ cycle }));
  let publishes = 0;
  const res = await runSchedule({
    dir, sessionId: "s", hours: 1, everyMs: 20 * MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep,
    afterCycle: async ({ cycle }) => {
      publishes += 1;
      if (cycle === 1) throw new Error("push rejected");
      if (cycle === 2) return { big: 1n }; // not JSON: also a publish failure
      return "ok";
    }
  });
  assert.equal(rc.calls.length, 3);
  assert.equal(publishes, 3);
  assert.ok(res.cycles.every((c) => c.ok), "cycles stay ok");
  const state = readState(dir);
  assert.equal(state.status, "done");
  assert.deepEqual(state.summary, { cycles: 3, failed: 0 });
  assert.deepEqual(state.steps["publish-1"].result, { error: "push rejected" });
  assert.match(state.steps["publish-2"].result.error, /BigInt/);
  assert.equal(state.steps["publish-3"].result, "ok");
  const failed = readLog(dir).filter((e) => e.event === "publish_failed");
  assert.deepEqual(failed.map((e) => e.cycle), [1, 2]);
  assert.equal(failed[0].message, "push rejected");
});

test("invalid hours or everyMs throw TypeError before touching disk", async () => {
  const clock = fakeClock();
  const rc = recorder();
  const bad = [0, -1, NaN, Infinity, "1", null, undefined];
  for (const value of bad) {
    const dir = tmpDir();
    await assert.rejects(
      runSchedule({ dir, sessionId: "s", hours: value, everyMs: MIN, runCycle: rc.fn, now: clock.now, sleep: clock.sleep }),
      (err) => err instanceof TypeError && /hours/.test(err.message),
      `hours=${String(value)}`
    );
    await assert.rejects(
      runSchedule({ dir, sessionId: "s", hours: 1, everyMs: value, runCycle: rc.fn, now: clock.now, sleep: clock.sleep }),
      (err) => err instanceof TypeError && /everyMs/.test(err.message),
      `everyMs=${String(value)}`
    );
    assert.equal(fs.existsSync(dir), false);
  }
  assert.equal(rc.calls.length, 0);
});
