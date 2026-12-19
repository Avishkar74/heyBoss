import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSchedule } from "../harness/schedule.mjs";
import { startKeepAwake } from "../harness/keepawake.mjs";
import { createGovernor } from "../harness/budget.mjs";
import { openSession, repoDirFor, scheduleCommand } from "../cli.mjs";
import { makeConfig } from "./helpers.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

const made = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-awake-"));
  made.push(dir);
  return dir;
};
const sessionDir = () => path.join(tempDir(), "session");
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const readLog = (dir) =>
  fs.readFileSync(path.join(dir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const named = (dir, event) => readLog(dir).filter((e) => e.event === event);

function fakeClock() {
  let t = T0;
  return {
    now: () => new Date(t).toISOString(),
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

// A spawn that starts nothing, with a fake process object so no real signal handler is installed.
function fakeKeepAwake({ spawnError, childError } = {}) {
  const spawned = [];
  const killed = [];
  const proc = new EventEmitter();
  const spawn = (command, args) => {
    spawned.push({ command, args });
    if (spawnError) throw new Error(spawnError);
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    setImmediate(() => {
      if (childError) child.emit("error", new Error(childError));
      else child.stdout.emit("data", "nightshift-awake\r\n");
    });
    return child;
  };
  const keepAwake = (options) =>
    startKeepAwake({ ...options, platform: "win32", spawn, proc, killTree: (child) => killed.push(child.pid) });
  return { keepAwake, spawned, killed, proc };
}

const schedule = (options) => {
  const clock = options.clock ?? fakeClock();
  return runSchedule({
    sessionId: "s",
    hours: 1,
    everyMs: 20 * MIN,
    runCycle: async () => null,
    now: clock.now,
    sleep: clock.sleep,
    ...options,
  });
};

test("keep-awake starts one child with the expected command and kills it at session end", async () => {
  const dir = sessionDir();
  const fake = fakeKeepAwake();
  await schedule({ dir, keepAwake: fake.keepAwake });
  assert.equal(fake.spawned.length, 1);
  const [{ command, args }] = fake.spawned;
  assert.match(command, /powershell\.exe$/);
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(args[3], /SetThreadExecutionState/);
  assert.match(args[3], /ToUInt32\('80000001', 16\)/);
  // One hour of session and one hour of margin.
  assert.match(args[3], /Start-Sleep -Seconds 7200$/);
  assert.doesNotMatch(args[3], /powercfg|HKLM|HKCU|"/);
  assert.deepEqual(fake.killed, [4242]);
  assert.equal(fake.proc.listenerCount("exit"), 0);
  assert.deepEqual(named(dir, "keepawake").map((e) => [e.held, e.method]), [[true, "SetThreadExecutionState"]]);
});

test("keep-awake is released when the session fails, and on process exit", async () => {
  const fake = fakeKeepAwake();
  const sleep = async () => {
    throw new Error("killed");
  };
  await assert.rejects(schedule({ dir: sessionDir(), keepAwake: fake.keepAwake, sleep }), /killed/);
  assert.deepEqual(fake.killed, [4242]);

  const exiting = fakeKeepAwake();
  await exiting.keepAwake({ spanMs: HOUR });
  exiting.proc.emit("exit", 0);
  assert.deepEqual(exiting.killed, [4242]);
});

test("a keep-awake that cannot be held is logged and the session carries on", async () => {
  for (const options of [{ spawnError: "ENOENT" }, { childError: "access denied" }]) {
    const dir = sessionDir();
    const fake = fakeKeepAwake(options);
    const result = await schedule({ dir, keepAwake: fake.keepAwake });
    assert.equal(result.cycles.length, 3);
    const [event, ...rest] = named(dir, "keepawake");
    assert.equal(rest.length, 0);
    assert.equal(event.held, false);
    assert.match(event.reason, /could not start/);
  }
});

test("a clock that jumps 40 minutes is logged as a gap and named at the end", async () => {
  const dir = sessionDir();
  const clock = fakeClock();
  let jumped = false;
  const sleep = async (ms) => {
    await clock.sleep(ms);
    // The first 30 s sleep returns 40 minutes after it began.
    if (!jumped) clock.advance(40 * MIN - ms);
    jumped = true;
  };
  await schedule({ dir, clock, sleep });
  const [gap, ...rest] = named(dir, "clock_gap");
  assert.equal(rest.length, 0);
  assert.equal(gap.from, new Date(T0).toISOString());
  assert.equal(gap.to, new Date(T0 + 40 * MIN).toISOString());
  assert.equal(gap.gapMs, 40 * MIN);
  assert.equal(gap.message, "the machine was asleep or suspended for about 40 minutes");
  const [end] = named(dir, "session_end");
  assert.equal(end.clockGaps, 1);
  assert.equal(end.longestGapMs, 40 * MIN);
  assert.match(end.message, /1 clock gap\(s\), the longest about 40 minutes/);
});

test("a gap during a cycle is seen by the cycle's ticker", async () => {
  const dir = sessionDir();
  const clock = fakeClock();
  let tick;
  const every = (fn) => {
    tick = fn;
    return () => {};
  };
  const runCycle = async ({ cycle }) => {
    if (cycle !== 1) return null;
    clock.advance(10 * MIN);
    tick();
    return null;
  };
  await schedule({ dir, clock, every, runCycle });
  assert.deepEqual(named(dir, "clock_gap").map((e) => e.gapMs), [10 * MIN]);
});

test("six quiet hours log 72 heartbeats and say the session ran continuously", async () => {
  const dir = sessionDir();
  await schedule({ dir, hours: 6, everyMs: 30 * MIN });
  const beats = named(dir, "heartbeat");
  assert.equal(beats.length, 72);
  assert.equal(beats[0].sinceStartMs, 5 * MIN);
  assert.equal(beats[0].cycle, 2);
  assert.equal(beats[71].at, new Date(T0 + 6 * HOUR).toISOString());
  assert.equal(named(dir, "clock_gap").length, 0);
  const [end] = named(dir, "session_end");
  assert.equal(end.clockGaps, 0);
  assert.equal(end.longestGapMs, 0);
  assert.equal(end.message, "ran continuously: no clock gap above the threshold, 72 heartbeats");
});

test("notes are logged in order, cleaned and truncated", async () => {
  const dir = sessionDir();
  await schedule({ dir, notes: ["no pushes\u0007 to\nmain\u202e", "x".repeat(600)] });
  assert.deepEqual(named(dir, "session_note").map((e) => e.note), ["no pushes to main", "x".repeat(500)]);
  const events = readLog(dir).map((e) => e.event);
  assert.ok(events.indexOf("session_note") < events.indexOf("cycle_start"));
});

test("the window position is logged from the start snapshot, or as missing", async () => {
  const snapshot = {
    takenAt: new Date(T0).toISOString(),
    weeklyPercentUsed: 26,
    fiveHourPercentUsed: 3,
    fiveHourResetsAt: "2026-01-01T19:10:00.000Z",
  };
  const present = sessionDir();
  await schedule({ dir: present, governor: createGovernor({ readFile: () => JSON.stringify(snapshot) }) });
  const [found] = named(present, "window_position");
  assert.equal(found.fiveHourPercentUsed, 3);
  assert.equal(found.fiveHourResetsAt, snapshot.fiveHourResetsAt);
  assert.equal(found.weeklyPercentUsed, 26);
  assert.equal(found.message, "started at 5-hour window 3% used, resets 19:10 UTC; weekly 26% used");

  const absent = sessionDir();
  const readFile = () => {
    throw Object.assign(new Error("none"), { code: "ENOENT" });
  };
  await schedule({ dir: absent, governor: createGovernor({ readFile }) });
  assert.equal(named(absent, "window_position")[0].status, "missing");
});

test("keep-awake, notes and heartbeats do not move the session end", async () => {
  const plain = await schedule({ dir: sessionDir() });
  const full = await schedule({ dir: sessionDir(), keepAwake: fakeKeepAwake().keepAwake, notes: ["n"], heartbeatMs: 7_000 });
  assert.equal(full.endedAt, plain.endedAt);
  assert.equal(full.endedAt, new Date(T0 + HOUR).toISOString());
});

test("the schedule command passes its notes and keep-awake to the session", async () => {
  const home = tempDir();
  const configFile = path.join(home, "nightshift.config.json");
  fs.writeFileSync(configFile, JSON.stringify(makeConfig()));
  const session = openSession({ home, configFile });
  const repo = repoDirFor({ flags: {}, home, session });
  const flags = { "rules-only": true, hours: "0.00001", every: "13", session: "s1", note: ["first", "second"] };
  const fake = fakeKeepAwake();
  const deps = {
    keepAwake: fake.keepAwake,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    startOmega: async () => ({ stop: async () => {} }),
    runChore: async ({ runId }) => ({ runId, decision: "reject", reason: "fake", report: "-" }),
  };
  const command = { target: "docs-drift", flags, repo, home, runsDir: path.join(repo, "runs"), session };
  assert.equal(await scheduleCommand(command, deps), 0);
  const dir = path.join(repo, "runs", "s1");
  assert.deepEqual(named(dir, "session_note").map((e) => e.note), ["first", "second"]);
  assert.equal(named(dir, "keepawake")[0].held, true);
  assert.deepEqual(fake.killed, [4242]);
});
