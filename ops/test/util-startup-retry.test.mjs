import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";

const START_FAILED_CODE = 3221225794;

// Runs a node child that appends one line to a log per attempt, then executes `body`.
async function runLogged(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "util-startup-retry-"));
  try {
    const log = path.join(dir, "attempts.log");
    const script = path.join(dir, "child.mjs");
    fs.writeFileSync(
      script,
      ['import fs from "node:fs";', 'fs.appendFileSync(process.argv[2], "attempt\\n");', body].join("\n"),
    );
    const result = await run(process.execPath, [script, log], { timeoutMs: 30000 });
    const attempts = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    return { result, attempts };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a silent start-failure exit code is retried twice on Windows only", async () => {
  const { result, attempts } = await runLogged(`process.exit(${START_FAILED_CODE});`);
  if (process.platform === "win32") {
    assert.equal(attempts, 3);
    assert.equal(result.startRetries, 2);
    assert.equal(result.code, START_FAILED_CODE);
  } else {
    assert.equal(attempts, 1);
    assert.equal(result.startRetries, 0);
  }
  assert.equal(result.timedOut, false);
});

test("an ordinary failure with stderr text is run once", async () => {
  const { result, attempts } = await runLogged('fs.writeSync(2, "boom"); process.exit(1);');
  assert.equal(attempts, 1);
  assert.equal(result.startRetries, 0);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, "boom");
});

test("the start-failure exit code after output on stdout is run once", async () => {
  const { result, attempts } = await runLogged(`fs.writeSync(1, "ran"); process.exit(${START_FAILED_CODE});`);
  assert.equal(attempts, 1);
  assert.equal(result.startRetries, 0);
  assert.equal(result.stdout, "ran");
});
