// The change of a judged commit, kept in the run directory after the worktree is gone and bound to the
// attestation by the hash of the exact bytes on disk.
//
// change.patch is for people to read: it is redacted and UTF-8 decoded, and it is not guaranteed to apply.
// The patch field carries lossy: true when decoding produced U+FFFD, and truncated: true when git's output
// reached the collection cap, in which case bytes is only a lower bound. It stays local: publishing carries
// the attested hash, never the file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { retrying } from "./attest.mjs";
import { redactText } from "./redact.mjs";
import { commitDiff } from "./worktree.mjs";

export const PATCH_FILE = "change.patch";
export const PATCH_CAP = 2 * 1024 * 1024;

const hashBytes = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

// Removing a link removes the link itself, never its target.
function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort: temp names are random, so a leftover is never opened again.
  }
}

function removeStaleTemps(runDir) {
  for (const name of fs.readdirSync(runDir)) {
    if (name.startsWith(`${PATCH_FILE}.`) && name.endsWith(".tmp")) removeQuietly(path.join(runDir, name));
  }
}

// Makes the rename durable. Windows cannot sync a directory and says so with EPERM, EISDIR or EINVAL.
function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    if (!["EPERM", "EISDIR", "EINVAL"].includes(error?.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Flushed before the rename, so a kill leaves either no file or the complete one.
function writeDurablyAtomic(file, bytes) {
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    retrying(() => {
      fs.rmSync(tmp, { force: true });
      // "wx" refuses anything already there, so nothing is ever written through a link.
      const fd = fs.openSync(tmp, "wx");
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
    retrying(() => fs.renameSync(tmp, file));
  } finally {
    removeQuietly(tmp);
  }
  syncDirectory(path.dirname(file));
}

// "<added> TAB <removed> TAB <path>" records, NUL separated; a binary file has "-" for both counts.
function countNumstat(numstat) {
  const counts = { files: 0, added: 0, removed: 0 };
  for (const record of numstat.split("\0")) {
    if (record === "") continue;
    const [added, removed] = record.split("\t");
    counts.files += 1;
    counts.added += Number(added) || 0;
    counts.removed += Number(removed) || 0;
  }
  return counts;
}

// The recorded result of a capture that failed. The reason is built from fixed words and an error code only,
// because an error message can hold paths or content.
function notKept(stage, error) {
  const code = /^E[A-Z0-9]+$/.test(error?.code) ? ` (${error.code})` : "";
  return {
    sha256: null,
    bytes: 0,
    files: null,
    added: null,
    removed: null,
    stored: false,
    redacted: false,
    error: `${stage} failed${code}`,
  };
}

/**
 * Writes the redacted diff from the worktree's base to `commit` into runDir and returns the patch field
 * { sha256, bytes, files, added, removed, stored, redacted }, plus lossy or truncated when true. Above the cap
 * nothing is stored and sha256 is null. The same commit always produces the same bytes.
 * Never throws: keeping the change must not stop its attestation. A failure returns stored: false and an error.
 */
export async function capturePatch({ wt, commit, runDir, env, run, maxDiffBytes }) {
  const file = path.join(runDir, PATCH_FILE);
  let stage = "reading the diff";
  try {
    const { text, numstat, truncated } = await commitDiff(wt, commit, env, { run, maxBytes: maxDiffBytes });
    const safe = redactText(text);
    const bytes = Buffer.from(safe, "utf8");
    const stored = !truncated && bytes.length <= PATCH_CAP;
    stage = "writing the patch file";
    removeStaleTemps(runDir);
    if (stored) writeDurablyAtomic(file, bytes);
    else fs.rmSync(file, { force: true });
    return {
      sha256: stored ? hashBytes(bytes) : null,
      bytes: bytes.length,
      ...countNumstat(numstat),
      stored,
      redacted: safe !== text,
      ...(text.includes("\uFFFD") ? { lossy: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    // A file left by an earlier try must not sit beside an entry that says nothing was kept.
    removeQuietly(file);
    return notKept(stage, error);
  }
}

/** Re-reads the stored file and compares it with what was attested. Returns { ok, reason }; never throws. */
export function verifyPatch(runDir, patchField) {
  const fail = (reason) => ({ ok: false, reason });
  if (!patchField) return fail("No patch was recorded for this run.");
  if (patchField.error) return fail(`no patch was kept: ${patchField.error}`);
  if (patchField.stored !== true) return fail("The patch was not stored because it is larger than the size limit.");
  let bytes;
  try {
    bytes = fs.readFileSync(path.join(runDir, PATCH_FILE));
  } catch (error) {
    return fail(error?.code === "ENOENT" ? "The patch file is missing." : "The patch file could not be read.");
  }
  if (bytes.length !== patchField.bytes) return fail("The patch file size differs from the attested size.");
  if (hashBytes(bytes) !== patchField.sha256) return fail("The patch file hash differs from the attested hash.");
  return { ok: true, reason: "The patch file matches the attestation." };
}
