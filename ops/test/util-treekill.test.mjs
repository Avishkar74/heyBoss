import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    const result = await run(process.execPath, [child, grandchild, heartbeat, pidFile], { timeoutMs: 3000 });
    assert.equal(result.timedOut, true);
    assert.equal(result.code, -2);
    assert.equal(typeof result.stdout, "string");
    assert.equal(typeof result.stderr, "string");
    assert.ok(Date.now() - started < 3000 + 1000, "run settles promptly after the timeout");
    assert.ok(readBeat(heartbeat) > 0, "the grandchild was running before the timeout");

    await sleep(1000);
    const before = readBeat(heartbeat);
    await sleep(500);
    assert.equal(readBeat(heartbeat), before, "heartbeat still advancing 1 s after the timeout kill");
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
  assert.deepEqual(result, { code: 0, stdout: "ok", stderr: "", timedOut: false });
});
