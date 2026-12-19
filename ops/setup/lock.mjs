// One setup run at a time for a home directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STALE_LOCK_MS = 30 * 60_000;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return error?.code === "EPERM";
  }
}

function readLock(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const pid = Number.isSafeInteger(data?.pid) && data.pid > 0 ? data.pid : null;
  let startedAt = Date.parse(data?.startedAt);
  if (!Number.isFinite(startedAt)) startedAt = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.NaN;
  return { text, pid, startedAt };
}

// Moves a stale lock aside. If what was moved is not what was judged stale, another run got there first.
function removeStale(file, judged) {
  const aside = `${file}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return;
  }
  const moved = fs.readFileSync(aside, "utf8");
  if (moved !== judged) {
    try {
      fs.writeFileSync(file, moved, { flag: "wx" });
    } catch {
      // A newer lock is already there.
    }
  }
  fs.rmSync(aside, { force: true });
}

/**
 * Takes `<home>/.nightshift/setup.lock`. Returns { release } or, when another run holds it, { refusal }.
 */
export function acquireLock(home, { now = Date.now, alive = pidAlive } = {}) {
  const dir = path.join(home, ".nightshift");
  const file = path.join(dir, "setup.lock");
  const madeDir = fs.mkdirSync(dir, { recursive: true }) !== undefined;
  const mine = `${JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString(), id: crypto.randomUUID() })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, mine, { flag: "wx" });
      return {
        release() {
          try {
            if (fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true });
            // Only a directory this run created, and only while it is still empty.
            if (madeDir) fs.rmdirSync(dir);
          } catch {
            // Already gone, or the directory is in use.
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const lock = readLock(file);
    if (lock === null) continue;
    const stale = now() - lock.startedAt > STALE_LOCK_MS && (lock.pid === null || !alive(lock.pid));
    if (!stale) break;
    removeStale(file, lock.text);
  }
  const pid = readLock(file)?.pid ?? "unknown";
  return { refusal: `another setup run holds ${file} (pid ${pid}); wait for it to end, or delete that file if no setup is running` };
}
