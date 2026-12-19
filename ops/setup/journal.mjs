// What the wizard wrote, so a rollback undoes only that and never overwrites someone else's edit.
import crypto from "node:crypto";
import fs from "node:fs";
import { envTempFile, writeFileAtomic } from "../report/envfile.mjs";

const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

export function readOrNull(file, io = fs) {
  try {
    return io.readFileSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

const changedElsewhere = (file) => `could not restore ${file}: it was changed by someone else; check it by hand`;

/**
 * `record` is called once per write with the bytes just before it (null: no file), the mode then and the bytes
 * written. `rollback` returns { restored, problems }; a file that no longer holds what was written is left alone.
 */
export function createJournal(io = fs, envFile = undefined) {
  const entries = new Map();
  return {
    record(file, { previous, mode, written }) {
      const entry = entries.get(file);
      if (!entry) entries.set(file, { previous, mode, written, foreign: false });
      else {
        // Something else wrote between two of the wizard's writes: the first bytes are no longer safe to put back.
        if (!same(previous, entry.written)) entry.foreign = true;
        entry.written = written;
      }
    },
    rollback() {
      const restored = [];
      const problems = [];
      for (const [file, entry] of entries) {
        try {
          const current = readOrNull(file, io);
          if (same(current, entry.previous)) continue;
          if (entry.foreign || !same(current, entry.written)) {
            problems.push(changedElsewhere(file));
            continue;
          }
          if (entry.previous === null) io.rmSync(file, { force: true });
          else {
            const temp = file === envFile ? envTempFile(file) : `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
            writeFileAtomic(file, entry.previous, { mode: entry.mode, temp, fs: io });
          }
          restored.push(file);
        } catch {
          problems.push(`could NOT restore ${file}; check it by hand`);
        }
      }
      entries.clear();
      return { restored, problems };
    },
  };
}
