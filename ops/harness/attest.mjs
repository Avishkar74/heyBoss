import fs from "node:fs";
import path from "node:path";
import { canonical, sha256 } from "./util.mjs";
import { redactDeep } from "./redact.mjs";

export const GENESIS = "0".repeat(64);

const HEX64 = /^[0-9a-f]{64}$/;
const RESERVED = ["seq", "ts", "prev", "hash"];
const LOCK_TIMEOUT_MS = 15_000;
const STALE_LOCK_MS = 30_000;

// Hash of an entry's content, excluding its own "hash" field.
export function entryHash(entry) {
  const content = { ...entry };
  delete content.hash;
  return sha256(canonical(content));
}

// Parsed entries, one per non-empty line; [] when the file is absent.
export function readChain(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  return lines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasRunId = (entry) => entry.runId !== undefined && entry.runId !== null;
const anchorFile = (file) => `${file}.head`;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows can refuse a rename or read while another process briefly holds the file open.
export function retrying(action) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt >= 50 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      sleep(10);
    }
  }
}

// The anchor { length, head } kept beside the log; null when there is none.
function readAnchor(file) {
  const target = anchorFile(file);
  if (!fs.existsSync(target)) return null;
  const anchor = JSON.parse(retrying(() => fs.readFileSync(target, "utf8")));
  if (!isPlainObject(anchor) || !Number.isInteger(anchor.length) || anchor.length < 1 || typeof anchor.head !== "string" || !HEX64.test(anchor.head)) {
    throw new Error("head anchor is malformed");
  }
  return anchor;
}

function writeAnchor(file, anchor) {
  const tmp = `${anchorFile(file)}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify(anchor));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  retrying(() => fs.renameSync(tmp, anchorFile(file)));
}

// Walks the chain checking shape, seq, prev, each entry's own hash, unique runIds and the head anchor. Never throws.
export function verifyChain(file) {
  let head = GENESIS;
  let length = 0;
  try {
    const logExists = fs.existsSync(file);
    const entries = readChain(file);
    length = entries.length;

    const seen = new Set();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const fail = (reason) => ({ ok: false, length, head, error: `entry ${i}: ${reason}` });
      if (!isPlainObject(entry)) return fail("not an object");
      if (typeof entry.seq !== "number" || !Number.isInteger(entry.seq)) return fail("seq is missing or not a number");
      if (typeof entry.prev !== "string" || !HEX64.test(entry.prev)) return fail("prev is missing or not a 64-hex hash");
      if (typeof entry.hash !== "string" || !HEX64.test(entry.hash)) return fail("hash is missing or not a 64-hex hash");
      if (entry.seq !== i) return fail(`bad seq ${entry.seq}, expected ${i}`);
      if (entry.prev !== head) return fail("prev does not match the entry before it");
      if (entryHash(entry) !== entry.hash) return fail("content does not match its hash");
      if (hasRunId(entry)) {
        const key = canonical(entry.runId);
        if (seen.has(key)) return fail(`duplicate runId ${key}`);
        seen.add(key);
      }
      head = entry.hash;
    }

    const anchor = readAnchor(file);
    if (anchor) {
      const fail = (reason) => ({ ok: false, length, head, error: `anchor: ${reason}` });
      if (!logExists) return fail("the log is absent but its head anchor exists");
      if (entries.length < anchor.length) return fail(`log has ${entries.length} entries, anchor records ${anchor.length}`);
      if (entries[anchor.length - 1].hash !== anchor.head) return fail(`entry ${anchor.length - 1} does not match the anchored head`);
    }
    return { ok: true, length, head };
  } catch (error) {
    return { ok: false, length, head, error: `unreadable: ${String(error?.message ?? error)}` };
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// A lock is stale when its owner pid is gone or it is older than staleMs.
function isStale(lockPath, staleMs) {
  let stat;
  let owner = null;
  try {
    stat = fs.statSync(lockPath);
    owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    // An empty or half-written lock is judged by its age alone.
  }
  if (!stat) return null;
  const age = Date.now() - stat.mtimeMs;
  if (age > staleMs) return stat;
  if (isPlainObject(owner) && Number.isInteger(owner.pid) && !pidAlive(owner.pid)) return stat;
  return null;
}

function breakStaleLock(lockPath, staleStat) {
  const aside = `${lockPath}.${process.pid}.${Date.now()}.stale`;
  try {
    fs.renameSync(lockPath, aside);
  } catch {
    return; // someone else broke or released it
  }
  // If a fresh lock was renamed by mistake (it changed after we judged it stale), put it back.
  try {
    const moved = fs.statSync(aside);
    if (moved.mtimeMs !== staleStat.mtimeMs || moved.ino !== staleStat.ino) {
      try {
        fs.linkSync(aside, lockPath);
      } catch {
        // a newer lock already exists; ours stays aside
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

function acquireLock(file, { lockTimeoutMs = LOCK_TIMEOUT_MS, staleLockMs = STALE_LOCK_MS } = {}) {
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => fs.rmSync(lockPath, { force: true });
    } catch (error) {
      if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
    }
    const stale = isStale(lockPath, staleLockMs);
    if (stale) {
      breakStaleLock(lockPath, stale);
      continue;
    }
    if (Date.now() > deadline) {
      const error = new Error(`attestation log is locked: ${lockPath}`);
      error.code = "lock_timeout";
      throw error;
    }
    sleep(5 + Math.floor(Math.random() * 20));
  }
}

function invalidFields(message) {
  const error = new Error(`invalid attestation fields: ${message}`);
  error.code = "invalid_fields";
  return error;
}

// Fields as they will survive JSON; reserved chain keys are refused.
function normaliseFields(fields) {
  if (!isPlainObject(fields)) throw invalidFields("fields must be a plain object");
  const reservedIn = (obj) => RESERVED.filter((key) => Object.prototype.hasOwnProperty.call(obj, key));
  let bad = reservedIn(fields);
  if (bad.length) throw invalidFields(`reserved keys ${bad.join(", ")}`);
  let normal;
  try {
    const text = JSON.stringify(fields);
    if (text === undefined) throw new Error("not serialisable");
    normal = JSON.parse(text);
  } catch (error) {
    throw invalidFields(String(error?.message ?? error));
  }
  if (!isPlainObject(normal)) throw invalidFields("fields do not serialise to an object");
  bad = reservedIn(normal);
  if (bad.length) throw invalidFields(`reserved keys ${bad.join(", ")}`);
  return normal;
}

// Appends one entry under an exclusive lock after verifying the existing chain.
// Writes nothing when the chain is broken, the fields are invalid, or the runId is already attested.
export function appendAttestation(file, fields, now = () => new Date().toISOString(), options = {}) {
  // Redacted after validation and before hashing, so the chain verifies over what is stored.
  const normal = redactDeep(normaliseFields(fields));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const release = acquireLock(file, options);
  try {
    const check = verifyChain(file);
    if (!check.ok) {
      const error = new Error(`attestation chain is broken: ${check.error}`);
      error.code = "chain_broken";
      throw error;
    }

    if (hasRunId(normal)) {
      const key = canonical(normal.runId);
      if (readChain(file).some((entry) => hasRunId(entry) && canonical(entry.runId) === key)) {
        const error = new Error(`run ${key} is already attested`);
        error.code = "duplicate_run";
        throw error;
      }
    }

    const entry = JSON.parse(JSON.stringify({ ...normal, seq: check.length, ts: now(), prev: check.head }));
    entry.hash = entryHash(entry);
    const line = JSON.stringify(entry);
    if (entryHash(JSON.parse(line)) !== entry.hash) throw invalidFields("entry does not survive a JSON round trip");

    const fd = fs.openSync(file, "a");
    try {
      fs.writeSync(fd, `${line}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    writeAnchor(file, { length: entry.seq + 1, head: entry.hash });
    return entry;
  } finally {
    release();
  }
}
