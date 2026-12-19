// The durable record of one run: state.json is what the program reads, log.ndjson is
// append-only evidence. Both are flushed to disk as the run goes, so a killed process can
// be restarted and carry on.
//
// A step that was killed mid-run is rerun from its start. Only steps recorded as done are
// skipped, so a step must be safe to run twice.
import fs from "node:fs";
import path from "node:path";
import { redactDeep } from "./redact.mjs";
import { retrying } from "./attest.mjs";

const STATE_FILE = "state.json";
const LOG_FILE = "log.ndjson";
const isoNow = () => new Date().toISOString();
const copy = (value) => JSON.parse(JSON.stringify(value));

function writeDurably(file, flag, text) {
  const fd = fs.openSync(file, flag);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Appends one line, which is on disk before this returns.
export function appendLog(file, event, fields = {}, now = isoNow) {
  const entry = redactDeep({ ts: now(), event, ...fields });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeDurably(file, "a", JSON.stringify(entry) + "\n");
  return entry;
}

// A kill at any point leaves either the old complete file or the new complete file.
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`;
  writeDurably(tmp, "w", JSON.stringify(redactDeep(value), null, 2));
  // A reader holding the old file open makes Windows refuse the rename for a moment.
  retrying(() => fs.renameSync(tmp, file));
}

export function readState(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, STATE_FILE), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch (err) {
    throw new Error(`run state is unreadable: ${err.message}`, { cause: err });
  }
  // Returning a bare null here would look like "no run yet" and overwrite the file.
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("run state is unreadable: not a JSON object");
  }
  return state;
}

// The runId of the newest run still marked "running", or null.
export function findUnfinished(runsDir) {
  let entries;
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  let newest = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let state;
    try {
      state = readState(path.join(runsDir, entry.name));
    } catch {
      continue; // an unreadable run cannot be resumed
    }
    if (state?.status !== "running") continue;
    const createdAt = String(state.createdAt ?? "");
    if (!newest || createdAt > newest.createdAt) newest = { runId: entry.name, createdAt };
  }
  return newest ? newest.runId : null;
}

export function createRunRecord({ dir, runId, chore, now = isoNow }) {
  const paths = { state: path.join(dir, STATE_FILE), log: path.join(dir, LOG_FILE) };
  fs.mkdirSync(dir, { recursive: true });

  const stored = readState(dir);
  const resumed = stored !== null;
  if (resumed && stored.runId !== runId) {
    throw new Error(`run record belongs to ${stored.runId}, not ${runId}`);
  }

  const state = resumed
    ? { ...stored, status: "running", resumes: (stored.resumes ?? 0) + 1 }
    : { runId, chore, status: "running", createdAt: now(), resumes: 0 };
  delete state.finishedAt;
  // No prototype, so a step may have any name, "constructor" included.
  state.steps = Object.assign(Object.create(null), stored?.steps);

  const save = () => writeJsonAtomic(paths.state, state);
  const log = (event, fields = {}) => appendLog(paths.log, event, { ...fields, runId }, now);
  const isDone = (name) => state.steps[name]?.status === "done";
  const get = (name) => (isDone(name) ? copy(state.steps[name].result) : undefined);

  async function step(name, fn) {
    if (typeof name !== "string" || name === "") {
      throw new TypeError("step name must be a non-empty string");
    }
    if (isDone(name)) {
      log("step_skipped", { step: name });
      return get(name);
    }

    const attempts = (state.steps[name]?.attempts ?? 0) + 1;
    const startedAt = now();
    state.steps[name] = { status: "running", attempts, startedAt };
    save();
    log("step_start", { step: name, attempts });

    let result;
    try {
      result = await fn();
      // Only plain JSON data is stored; a value that cannot be serialized fails the step.
      result = result === undefined ? null : copy(result);
    } catch (err) {
      const message = String(err?.message ?? err);
      state.steps[name] = { status: "failed", attempts, startedAt, finishedAt: now(), error: message };
      save();
      log("step_error", { step: name, message });
      throw err;
    }

    state.steps[name] = { status: "done", attempts, startedAt, finishedAt: now(), result };
    save();
    log("step_done", { step: name, attempts });
    return copy(result);
  }

  function finish(status, summary = {}) {
    if (status !== "done" && status !== "aborted") {
      throw new TypeError(`finish status must be "done" or "aborted", got ${String(status)}`);
    }
    state.status = status;
    state.finishedAt = now();
    state.summary = summary;
    save();
    log("run_end", { status, ...summary });
  }

  save();
  if (resumed) {
    log("run_resumed", { completed: Object.keys(state.steps).filter(isDone), resumes: state.resumes });
  } else {
    log("run_start", { chore });
  }

  return { resumed, paths, log, isDone, get, step, state: () => copy(state), finish };
}
