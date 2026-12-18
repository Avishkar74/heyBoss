import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";

// What this test checks: after run() times out, the grandchild's heartbeat stops advancing and the
// grandchild process is gone. It does NOT discriminate the old direct-child-only kill: an attempt to make
// it fail on that implementation was abandoned, so a pass here says the heartbeat stops, nothing more.
// No fixed sleeps decide the outcome: every wait polls against a generous deadline so the test holds
// when the whole suite runs in parallel under load.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_DEADLINE_MS = 15000;
// Longer than the start deadline, so the timeout cannot fire before the grandchild has certainly started.
const TIMEOUT_MS = START_DEADLINE_MS + 5000;
const STOP_DEADLINE_MS = 10000;
const STABLE_MS = 1000;

function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function readBeat(file) {
  try {
    return Number(fs.readFileSync(file, "utf8")) || 0;
  } catch {
    return 0;
  }
}

test("a timeout kills the grandchildren too, so their heartbeat stops", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "util-treekill-"));
  const heartbeat = path.join(dir, "heartbeat.txt");
  const pidFile = path.join(dir, "grandchild.pid");
  const grandchild = path.join(dir, "grandchild.mjs");
  const child = path.join(dir, "child.mjs");

  fs.writeFileSync(
    grandchild,
    [
      'import fs from "node:fs";',
      "const [file, pidFile] = process.argv.slice(2);",
      "fs.writeFileSync(pidFile, String(process.pid));",
      "let n = 0;",
      // A concurrent read can make a Windows write fail; swallow it so only a kill can stop the heartbeat.
      "setInterval(() => { n += 1; try { fs.writeFileSync(file, String(n)); } catch {} }, 100);",
    ].join("\n"),
  );
  fs.writeFileSync(
    child,
    [
      'import { spawn } from "node:child_process";',
      "const [script, file, pidFile] = process.argv.slice(2);",
      'spawn(process.execPath, [script, file, pidFile], { stdio: "ignore", windowsHide: true });',
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );

  try {
    const started = Date.now();
    let settled = false;
    const pending = run(process.execPath, [child, grandchild, heartbeat, pidFile], { timeoutMs: TIMEOUT_MS }).then(
      (result) => {
        settled = true;
        return result;
      },
    );

    // Wait for the grandchild's first heartbeat, well before the timeout can fire.
    const startBy = Date.now() + START_DEADLINE_MS;
    while (readBeat(heartbeat) === 0 && !settled && Date.now() < startBy) await sleep(50);
    assert.ok(readBeat(heartbeat) > 0, "the grandchild never started its heartbeat");
    assert.equal(settled, false, "run settled before the grandchild had started");

    const result = await pending;
    assert.equal(result.timedOut, true);
    assert.equal(result.code, -2);
    assert.equal(typeof result.stdout, "string");
    assert.equal(typeof result.stderr, "string");
    assert.ok(Date.now() - started >= TIMEOUT_MS, "run settled only once the timeout fired");

    // The heartbeat must stop: its mtime has to hold still for STABLE_MS within STOP_DEADLINE_MS.
    const stopBy = Date.now() + STOP_DEADLINE_MS;
    let last = mtimeMs(heartbeat);
    let stableSince = Date.now();
    let stopped = false;
    while (Date.now() < stopBy) {
      await sleep(100);
      const now = mtimeMs(heartbeat);
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= STABLE_MS) {
        stopped = true;
        break;
      }
    }
    assert.ok(stopped, `heartbeat mtime never held still for ${STABLE_MS} ms within ${STOP_DEADLINE_MS} ms of the timeout`);
    assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0), "grandchild still alive");
  } finally {
    try {
      process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {
      // already dead, which is the expected case
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that finishes in time is unaffected", async () => {
  const result = await run(process.execPath, ["-e", 'process.stdout.write("ok")'], { timeoutMs: 10000 });
  assert.deepEqual(result, { code: 0, stdout: "ok", stderr: "", timedOut: false, startRetries: 0 });
});
