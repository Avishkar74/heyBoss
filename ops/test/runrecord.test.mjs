import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  appendLog,
  createRunRecord,
  findUnfinished,
  readState,
  writeJsonAtomic
} from "../harness/runrecord.mjs";

const MODULE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "harness", "runrecord.mjs");
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const made = [];
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-runrec-"));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const readLog = (file) =>
  fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

const counter = (value) => {
  const fn = async () => { fn.calls += 1; return typeof value === "function" ? value() : value; };
  fn.calls = 0;
  return fn;
};

test("state writes are atomic: complete JSON on disk, no tmp file left", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  await rec.step("a", async () => ({ n: 1 }));
  rec.finish("done");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["log.ndjson", "state.json"]);
  const onDisk = JSON.parse(fs.readFileSync(rec.paths.state, "utf8"));
  assert.equal(onDisk.status, "done");
  assert.deepEqual(onDisk.steps.a.result, { n: 1 });
});

test("writeJsonAtomic replaces the file whole and leaves no tmp", () => {
  const file = path.join(tmpDir(), "x.json");
  writeJsonAtomic(file, { v: 1 });
  writeJsonAtomic(file, { v: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 2 });
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

/** Makes the first `times` renames fail with `code`; records every error thrown. */
function failRename(t, code, times) {
  const rename = fs.renameSync;
  const seen = { tries: 0, thrown: [] };
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    seen.tries += 1;
    if (seen.tries <= times) {
      const error = Object.assign(new Error(`${code}: injected`), { code });
      seen.thrown.push(error);
      throw error;
    }
    return rename(from, to);
  });
  seen.restore = () => mock.mock.restore();
  return seen;
}

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`writeJsonAtomic retries a rename refused twice with ${code}`, (t) => {
    const file = path.join(tmpDir(), "x.json");
    writeJsonAtomic(file, { v: 1 });
    const seen = failRename(t, code, 2);
    writeJsonAtomic(file, { v: 2 });
    seen.restore();
    assert.equal(seen.tries, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 2 });
    assert.equal(fs.existsSync(`${file}.tmp`), false);
  });
}

test("writeJsonAtomic throws any other rename error at once", (t) => {
  const file = path.join(tmpDir(), "x.json");
  const seen = failRename(t, "ENOENT", Infinity);
  assert.throws(() => writeJsonAtomic(file, { v: 1 }), (error) => error === seen.thrown[0]);
  seen.restore();
  assert.equal(seen.tries, 1);
});

test("writeJsonAtomic gives up on a lasting refusal and throws the rename's own error", (t) => {
  const file = path.join(tmpDir(), "x.json");
  writeJsonAtomic(file, { v: 1 });
  const seen = failRename(t, "EPERM", Infinity);
  assert.throws(() => writeJsonAtomic(file, { v: 2 }), (error) => error === seen.thrown.at(-1) && error.code === "EPERM");
  seen.restore();
  assert.equal(seen.tries, 51);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1 });
});

// Node's own handles allow a rename over the file, so another process takes one that does not.
// It lets go only once a rename has been refused, so the outcome does not depend on timing.
test("writeJsonAtomic outlasts another process holding the file open", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
  const dir = tmpDir();
  const file = path.join(dir, "state.json");
  const release = path.join(dir, "release");
  writeJsonAtomic(file, { v: 1 });
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$held = [System.IO.File]::Open($env:HOLD_FILE, 'Open', 'Read', 'Read')",
    "[Console]::Out.WriteLine('ready')",
    "$deadline = (Get-Date).AddSeconds(30)",
    "while (-not (Test-Path -LiteralPath $env:RELEASE_FILE) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 5 }",
    "$held.Close()"
  ].join("; ");
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, HOLD_FILE: file, RELEASE_FILE: release },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const exited = new Promise((resolve) => holder.once("exit", resolve));
  try {
    await new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.once("exit", (status) => reject(new Error(`holder exited early with ${status}`)));
      holder.stdout.once("data", resolve);
    });
    const rename = fs.renameSync;
    const refused = [];
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      try {
        return rename(from, to);
      } catch (error) {
        refused.push(error.code);
        fs.writeFileSync(release, "");
        throw error;
      }
    });
    writeJsonAtomic(file, { v: 2 });
    mock.mock.restore();
    assert.ok(refused.length >= 1, "the open handle never refused the rename");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 2 });
  } finally {
    fs.writeFileSync(release, "");
    await exited;
  }
});

test("a torn tmp file from a killed write does not affect the committed state", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  await rec.step("a", async () => 1);
  // Simulate a process killed while writing the next state: only the tmp is partial.
  fs.writeFileSync(path.join(dir, "state.json.tmp"), '{"runId": "r1", "sta');
  const state = readState(dir);
  assert.equal(state.steps.a.status, "done");
  // The next save overwrites the stale tmp and renames it away.
  const again = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(again.resumed, true);
  assert.equal(fs.existsSync(path.join(dir, "state.json.tmp")), false);
});

test("step runs its function once and records the result", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(rec.resumed, false);
  const fn = counter({ files: ["a", "b"] });
  const out = await rec.step("build", fn);
  assert.equal(fn.calls, 1);
  assert.deepEqual(out, { files: ["a", "b"] });
  const s = readState(dir).steps.build;
  assert.equal(s.status, "done");
  assert.equal(s.attempts, 1);
  assert.match(s.startedAt, ISO);
  assert.match(s.finishedAt, ISO);
  assert.deepEqual(s.result, { files: ["a", "b"] });
  assert.equal(rec.isDone("build"), true);
  assert.deepEqual(rec.get("build"), { files: ["a", "b"] });
  // get returns a copy; mutating it does not change the record.
  rec.get("build").files.push("z");
  assert.deepEqual(rec.get("build"), { files: ["a", "b"] });
});

test("undefined result is stored as null", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(await rec.step("void", async () => undefined), null);
  assert.equal(readState(dir).steps.void.result, null);
  assert.equal(rec.isDone("void"), true);
});

test("a done step is skipped on a second createRunRecord over the same dir", async () => {
  const dir = tmpDir();
  const first = createRunRecord({ dir, runId: "r1", chore: "c" });
  await first.step("a", async () => ({ x: 1 }));

  const second = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(second.resumed, true);
  assert.equal(second.state().resumes, 1);
  const fn = counter({ x: 2 });
  const out = await second.step("a", fn);
  assert.equal(fn.calls, 0);
  assert.deepEqual(out, { x: 1 });
  assert.equal(readState(dir).steps.a.attempts, 1);
});

test("a step left running by a killed process reruns with attempts incremented", async () => {
  const dir = tmpDir();
  writeJsonAtomic(path.join(dir, "state.json"), {
    runId: "r1",
    chore: "c",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    resumes: 0,
    steps: {
      a: { status: "done", attempts: 1, startedAt: "x", finishedAt: "y", result: 7 },
      b: { status: "running", attempts: 1, startedAt: "x" }
    }
  });
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(rec.resumed, true);
  const fa = counter(0);
  const fb = counter("b-ok");
  assert.equal(await rec.step("a", fa), 7);
  assert.equal(await rec.step("b", fb), "b-ok");
  assert.equal(fa.calls, 0);
  assert.equal(fb.calls, 1);
  const b = readState(dir).steps.b;
  assert.equal(b.status, "done");
  assert.equal(b.attempts, 2);
});

test("a failed step is recorded, rethrown, and reruns next time", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  await assert.rejects(rec.step("flaky", async () => { throw new Error("boom"); }), /boom/);
  const failed = readState(dir).steps.flaky;
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 1);
  assert.equal(failed.error, "boom");
  assert.equal(rec.isDone("flaky"), false);
  assert.equal(rec.get("flaky"), undefined);

  const again = createRunRecord({ dir, runId: "r1", chore: "c" });
  const fn = counter("fixed");
  assert.equal(await again.step("flaky", fn), "fixed");
  assert.equal(fn.calls, 1);
  const done = readState(dir).steps.flaky;
  assert.equal(done.status, "done");
  assert.equal(done.attempts, 2);
  assert.equal(done.error, undefined);

  const log = readLog(again.paths.log);
  const err = log.find((e) => e.event === "step_error");
  assert.equal(err.step, "flaky");
  assert.equal(err.message, "boom");
});

test("non-JSON results fail the step instead of being stored", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  await assert.rejects(rec.step("big", async () => ({ n: 10n })), TypeError);
  const circular = {};
  circular.self = circular;
  await assert.rejects(rec.step("loop", async () => circular), TypeError);
  await assert.rejects(rec.step("fn", async () => () => 1));
  const steps = readState(dir).steps;
  for (const name of ["big", "loop", "fn"]) {
    assert.equal(steps[name].status, "failed", name);
    assert.equal("result" in steps[name], false, name);
  }
  // Values that JSON can only approximate are stored as their JSON form.
  const out = await rec.step("date", async () => ({ when: new Date("2026-01-01T00:00:00.000Z"), gone: undefined }));
  assert.deepEqual(out, { when: "2026-01-01T00:00:00.000Z" });
});

test("step rejects an empty or non-string name without running anything", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  const fn = counter(1);
  await assert.rejects(rec.step("", fn), TypeError);
  await assert.rejects(rec.step(42, fn), TypeError);
  assert.equal(fn.calls, 0);
  assert.deepEqual(Object.keys(readState(dir).steps), []);
});

test("step names that shadow Object.prototype work", async () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.equal(rec.isDone("constructor"), false);
  assert.equal(await rec.step("constructor", async () => 1), 1);
  const again = createRunRecord({ dir, runId: "r1", chore: "c" });
  const fn = counter(2);
  assert.equal(await again.step("constructor", fn), 1);
  assert.equal(fn.calls, 0);
});

test("the log is append-only with events in order and ISO timestamps", async () => {
  const dir = tmpDir();
  const first = createRunRecord({ dir, runId: "r1", chore: "c" });
  await first.step("a", async () => 1);
  const before = fs.readFileSync(first.paths.log, "utf8");

  const second = createRunRecord({ dir, runId: "r1", chore: "c" });
  await second.step("a", async () => 2);

  const text = fs.readFileSync(second.paths.log, "utf8");
  assert.ok(text.startsWith(before), "earlier lines are kept unchanged");
  const log = readLog(second.paths.log);
  assert.deepEqual(log.map((e) => e.event), ["run_start", "step_start", "step_done", "process_stopped", "run_resumed", "step_skipped"]);
  for (const e of log) {
    assert.match(e.ts, ISO);
    assert.equal(new Date(e.ts).toISOString(), e.ts);
    assert.equal(e.runId, "r1");
  }
  for (let i = 1; i < log.length; i += 1) assert.ok(log[i].ts >= log[i - 1].ts, "timestamps do not go backwards");
  assert.equal(log[0].chore, "c");
  assert.equal(log[1].step, "a");
  assert.equal(log[1].attempts, 1);
  assert.deepEqual(log[4].completed, ["a"]);
  assert.equal(log[4].resumes, 1);
  assert.equal(log[5].step, "a");
});

test("appendLog uses the injected clock and creates the directory", () => {
  const file = path.join(tmpDir(), "nested", "deep", "log.ndjson");
  const entry = appendLog(file, "hello", { a: 1 }, () => "2026-01-01T00:00:00.000Z");
  assert.deepEqual(entry, { ts: "2026-01-01T00:00:00.000Z", event: "hello", a: 1 });
  appendLog(file, "again", {}, () => "2026-01-01T00:00:01.000Z");
  assert.deepEqual(readLog(file).map((e) => e.event), ["hello", "again"]);
});

test("finish marks the run done and a finished run is no longer unfinished", async () => {
  const runs = tmpDir();
  const dir = path.join(runs, "r1");
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  await rec.step("a", async () => 1);
  assert.equal(findUnfinished(runs), "r1");
  rec.finish("done", { picked: 1 });
  const s = readState(dir);
  assert.equal(s.status, "done");
  assert.match(s.finishedAt, ISO);
  assert.deepEqual(s.summary, { picked: 1 });
  const last = readLog(rec.paths.log).at(-1);
  assert.equal(last.event, "run_end");
  assert.equal(last.status, "done");
  assert.equal(last.picked, 1);
  assert.equal(findUnfinished(runs), null);
});

test("finish rejects an unknown status and leaves the run running", () => {
  const dir = tmpDir();
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.throws(() => rec.finish("ok"), TypeError);
  assert.throws(() => rec.finish(), TypeError);
  assert.equal(readState(dir).status, "running");
  rec.finish("aborted");
  assert.equal(readState(dir).status, "aborted");
});

test("findUnfinished returns the newest running run id and null otherwise", () => {
  const runs = tmpDir();
  assert.equal(findUnfinished(runs), null, "empty dir");
  assert.equal(findUnfinished(path.join(runs, "missing")), null, "missing dir");

  const at = (ts) => () => ts;
  const old = createRunRecord({ dir: path.join(runs, "old"), runId: "old", chore: "c", now: at("2026-01-01T00:00:00.000Z") });
  createRunRecord({ dir: path.join(runs, "new"), runId: "new", chore: "c", now: at("2026-02-01T00:00:00.000Z") });
  const done = createRunRecord({ dir: path.join(runs, "done"), runId: "done", chore: "c", now: at("2026-03-01T00:00:00.000Z") });
  done.finish("done");
  fs.mkdirSync(path.join(runs, "corrupt"));
  fs.writeFileSync(path.join(runs, "corrupt", "state.json"), "{not json");
  fs.mkdirSync(path.join(runs, "empty"));
  fs.writeFileSync(path.join(runs, "stray-file"), "x");

  assert.equal(findUnfinished(runs), "new");
  createRunRecord({ dir: path.join(runs, "new"), runId: "new", chore: "c" }).finish("aborted");
  assert.equal(findUnfinished(runs), "old");
  old.finish("done");
  assert.equal(findUnfinished(runs), null);
});

test("createRunRecord refuses a dir owned by another run and unreadable state", () => {
  const dir = tmpDir();
  createRunRecord({ dir, runId: "r1", chore: "c" });
  assert.throws(() => createRunRecord({ dir, runId: "r2", chore: "c" }), /belongs to r1/);

  const bad = tmpDir();
  fs.writeFileSync(path.join(bad, "state.json"), "{oops");
  assert.throws(() => createRunRecord({ dir: bad, runId: "r1", chore: "c" }), /unreadable/);
  assert.equal(fs.readFileSync(path.join(bad, "state.json"), "utf8"), "{oops", "corrupt state is not overwritten");

  for (const text of ["null", "[]", "3"]) {
    fs.writeFileSync(path.join(bad, "state.json"), text);
    assert.throws(() => readState(bad), /not a JSON object/, text);
  }
});

test("resuming a finished run sets it running again and clears finishedAt", () => {
  const dir = tmpDir();
  createRunRecord({ dir, runId: "r1", chore: "c" }).finish("done");
  const rec = createRunRecord({ dir, runId: "r1", chore: "c" });
  const s = readState(dir);
  assert.equal(s.status, "running");
  assert.equal("finishedAt" in s, false);
  assert.equal(rec.state().resumes, 1);
});

test("SIGKILL mid-step: resume reruns the killed step as attempt 2 and skips done steps", async () => {
  const runs = tmpDir();
  const dir = path.join(runs, "killed");
  const child = `
    import { createRunRecord } from ${JSON.stringify(pathToFileURL(MODULE).href)};
    const rec = createRunRecord({ dir: ${JSON.stringify(dir)}, runId: "killed", chore: "c" });
    await rec.step("first", async () => ({ ok: 1 }));
    await rec.step("second", async () => "two");
    await rec.step("hang", () => {
      process.stdout.write("STARTED\\n");
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    });
    process.stdout.write("UNREACHABLE\\n");
  `;
  const proc = spawn(process.execPath, ["--input-type=module", "-e", child], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error(`child never started the step: ${err}`)); }, 10_000);
    proc.stdout.on("data", (d) => {
      out += d;
      if (out.includes("STARTED")) { clearTimeout(timer); resolve(); }
    });
    proc.on("exit", () => { clearTimeout(timer); reject(new Error(`child exited early: ${err}`)); });
  });
  proc.kill("SIGKILL");
  const { code, signal } = await exited;
  assert.ok(signal === "SIGKILL" || code !== 0, "child was killed");
  assert.equal(out.includes("UNREACHABLE"), false);

  const killedState = readState(dir);
  assert.equal(killedState.status, "running");
  assert.equal(killedState.steps.hang.status, "running");
  assert.equal(killedState.steps.hang.attempts, 1);
  assert.equal(findUnfinished(runs), "killed");

  const rec = createRunRecord({ dir, runId: "killed", chore: "c" });
  assert.equal(rec.resumed, true);
  const first = counter("again");
  const second = counter("again");
  const hang = counter("finished");
  assert.deepEqual(await rec.step("first", first), { ok: 1 });
  assert.equal(await rec.step("second", second), "two");
  assert.equal(await rec.step("hang", hang), "finished");
  assert.equal(first.calls, 0);
  assert.equal(second.calls, 0);
  assert.equal(hang.calls, 1);
  rec.finish("done");

  const s = readState(dir);
  assert.equal(s.steps.hang.status, "done");
  assert.equal(s.steps.hang.attempts, 2);
  assert.equal(s.steps.first.attempts, 1);
  assert.equal(s.resumes, 1);
  assert.equal(findUnfinished(runs), null);

  const events = readLog(rec.paths.log).map((e) => `${e.event}${e.step ? `:${e.step}` : ""}`);
  assert.deepEqual(events, [
    "run_start",
    "step_start:first", "step_done:first",
    "step_start:second", "step_done:second",
    "step_start:hang",
    "process_stopped:hang",
    "run_resumed",
    "step_skipped:first", "step_skipped:second",
    "step_start:hang", "step_done:hang",
    "run_end"
  ]);
});
