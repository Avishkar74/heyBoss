import fs from "node:fs";
import path from "node:path";
import { canonical, sha256 } from "./util.mjs";

export const GENESIS = "0".repeat(64);

export function entryHash(entry) {
  const { hash, ...rest } = entry;
  return sha256(canonical(rest));
}

export function readChain(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

/** Check every link: sequence numbers, each entry's own hash, and that `prev` is the entry before. */
export function verifyChain(file) {
  let entries;
  try {
    entries = readChain(file);
  } catch (error) {
    return { ok: false, length: 0, head: GENESIS, error: `unreadable: ${error.message}` };
  }
  let prev = GENESIS;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e.seq !== i) return { ok: false, length: entries.length, head: prev, error: `entry ${i}: bad seq ${e.seq}` };
    if (e.prev !== prev) return { ok: false, length: entries.length, head: prev, error: `entry ${i}: prev does not match the entry before it` };
    if (entryHash(e) !== e.hash) return { ok: false, length: entries.length, head: prev, error: `entry ${i}: content does not match its hash` };
    prev = e.hash;
  }
  return { ok: true, length: entries.length, head: prev };
}

/**
 * Append one attestation. The chain is verified first and nothing is written when it is broken,
 * so a tampered log stops the harness instead of being extended.
 */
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
