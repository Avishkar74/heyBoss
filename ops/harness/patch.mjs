// The change of a judged commit, kept in the run directory after the worktree is gone and bound to the
// attestation by the hash of the exact bytes on disk.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactText } from "./redact.mjs";
import { commitDiff } from "./worktree.mjs";

export const PATCH_FILE = "change.patch";
export const PATCH_CAP = 2 * 1024 * 1024;

const hashBytes = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

// Flushed before the rename, so a kill leaves either no file or the complete one.
function writeDurablyAtomic(file, bytes) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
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

/**
 * Writes the redacted diff from the worktree's base to `commit` into runDir and returns the patch field
 * { sha256, bytes, files, added, removed, stored, redacted }. Above the cap nothing is stored and sha256 is null.
 * The same commit always produces the same bytes.
 */
export async function capturePatch({ wt, commit, runDir, env, run }) {
  const { text, numstat } = await commitDiff(wt, commit, env, { run });
  const safe = redactText(text);
  const bytes = Buffer.from(safe, "utf8");
  const stored = bytes.length <= PATCH_CAP;
  const file = path.join(runDir, PATCH_FILE);
  if (stored) writeDurablyAtomic(file, bytes);
  else fs.rmSync(file, { force: true });
  return {
    sha256: stored ? hashBytes(bytes) : null,
    bytes: bytes.length,
    ...countNumstat(numstat),
    stored,
    redacted: safe !== text,
  };
}

/** Re-reads the stored file and compares it with what was attested. Returns { ok, reason }; never throws. */
export function verifyPatch(runDir, patchField) {
  const fail = (reason) => ({ ok: false, reason });
  if (!patchField) return fail("No patch was recorded for this run.");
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
