import fs from "node:fs";
import path from "node:path";
import { canonical, sha256 } from "./util.mjs";

export const GENESIS = "0".repeat(64);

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

// Walks the chain checking seq, prev and each entry's own hash, in that order.
export function verifyChain(file) {
  let entries;
  try {
    entries = readChain(file);
  } catch (error) {
    return { ok: false, length: 0, head: GENESIS, error: `unreadable: ${error.message}` };
  }

  let head = GENESIS;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const fail = (reason) => ({ ok: false, length: entries.length, head, error: `entry ${i}: ${reason}` });
    if (entry.seq !== i) return fail(`bad seq ${entry.seq}, expected ${i}`);
    if (entry.prev !== head) return fail("prev does not match the entry before it");
    if (entryHash(entry) !== entry.hash) return fail("content does not match its hash");
    head = entry.hash;
  }
  return { ok: true, length: entries.length, head };
}

// Appends one entry after verifying the existing chain; writes nothing when the chain is broken.
export function appendAttestation(file, fields, now = () => new Date().toISOString()) {
  const check = verifyChain(file);
  if (!check.ok) {
    const error = new Error(`attestation chain is broken: ${check.error}`);
    error.code = "chain_broken";
    throw error;
  }

  const entry = { seq: check.length, ts: now(), prev: check.head, ...fields };
  entry.hash = entryHash(entry);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return entry;
}
