import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRunRecord } from "../harness/runrecord.mjs";

const STEPS = ["one", "two", "three", "build", "five", "six"];

const made = [];
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-stop-"));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

// Built from local time, so the HH:MM expected does not depend on the machine's zone.
const local = (minute, second = 0) => new Date(2026, 0, 15, 3, minute, second).toISOString();
const at = (ts) => () => ts;
const readLog = (dir) =>
  fs.readFileSync(path.join(dir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const plainFile = (dir) => path.join(dir, "night-shift.log");
const open = (dir, ts, steps = STEPS) => createRunRecord({ dir, runId: "r1", chore: "c", steps, now: at(ts) });

/** A record whose process stopped while `build` was running. */
async function stoppedAtBuild() {
  const dir = tmpDir();
  const rec = open(dir, local(12));
  for (const name of ["one", "two", "three"]) await rec.step(name, async () => name);
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  void rec.step("build", () => { started(); return new Promise(() => {}); });
  await running;
  return dir;
}

test("a resume logs the stop once, then the step it picks up from", async () => {
  const dir = await stoppedAtBuild();
  const before = readLog(dir);
  open(dir, local(13));

  const added = readLog(dir).slice(before.length);
  assert.deepEqual(added.map((e) => e.event), ["process_stopped", "run_resumed"]);
  const [stopped, resumed] = added;
  assert.equal(stopped.at, before.at(-1).ts);
  assert.equal(stopped.step, "build");
  assert.equal(stopped.gapMs, 60_000);
  assert.equal(resumed.step, "build");
  assert.equal(resumed.stepNumber, 4);
  assert.equal(resumed.stepCount, 6);
  assert.equal(
    fs.readFileSync(plainFile(dir), "utf8"),
    "03:12 system process stopped (was in step build)\n03:13 system picked up again from step 4 of 6 (build)\n",
  );
});

test("between steps the stop names the last done step, and a clock that went back gives no negative gap", async () => {
  const dir = tmpDir();
  await open(dir, local(12)).step("one", async () => 1);
  open(dir, local(11));
  const stopped = readLog(dir).find((e) => e.event === "process_stopped");
  assert.equal(stopped.step, "one");
  assert.equal(stopped.gapMs, 0);
});

test("unknown step and counts are left out of the plain lines", () => {
  const dir = tmpDir();
  createRunRecord({ dir, runId: "r1", chore: "c", now: at(local(12)) });
  createRunRecord({ dir, runId: "r1", chore: "c", now: at(local(13)) });
  const [stopped, resumed] = readLog(dir).slice(1);
  assert.equal(stopped.step, null);
  for (const key of ["step", "stepNumber", "stepCount"]) assert.equal(key in resumed, false, key);
  const text = fs.readFileSync(plainFile(dir), "utf8");
  assert.equal(text, "03:12 system process stopped\n03:13 system picked up again\n");
  assert.doesNotMatch(text, /null|undefined/);
});

test("a line cut short by the kill does not swallow the stop", async () => {
  const dir = await stoppedAtBuild();
  const whole = readLog(dir).at(-1).ts;
  fs.appendFileSync(path.join(dir, "log.ndjson"), '{"ts":"2026');
  open(dir, local(13));
  const lines = fs.readFileSync(path.join(dir, "log.ndjson"), "utf8").split("\n");
  const stopped = JSON.parse(lines.find((line) => line.includes("process_stopped")));
  assert.equal(stopped.at, whole);
});

test("a record resumed after finish logs no stop", () => {
  const dir = tmpDir();
  open(dir, local(12)).finish("done");
  open(dir, local(13));
  assert.equal(readLog(dir).some((e) => e.event === "process_stopped"), false);
  assert.equal(fs.readFileSync(plainFile(dir), "utf8"), "03:13 system picked up again from step 1 of 6 (one)\n");
});

test("a first start logs neither event and writes no night-shift.log", () => {
  const dir = tmpDir();
  open(dir, local(12));
  assert.deepEqual(readLog(dir), [{ ts: local(12), event: "run_start", chore: "c", runId: "r1" }]);
  assert.equal(fs.existsSync(plainFile(dir)), false);
});

test("an unwritable night-shift.log does not fail the run", async () => {
  const dir = await stoppedAtBuild();
  fs.mkdirSync(plainFile(dir));
  const rec = open(dir, local(13));
  assert.equal(await rec.step("build", async () => "ok"), "ok");
  assert.equal(readLog(dir).some((e) => e.event === "run_resumed"), true);
});
