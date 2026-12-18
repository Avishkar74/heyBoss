Create the file ops/harness/attest.mjs. Touch no other file.
Node 24 ES module. Import { canonical, sha256 } from "./util.mjs" (already exists).
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/attest.mjs

A hash-chained, append-only JSON-lines log of decisions.

Exports:
- GENESIS: a string of 64 zero characters.
- entryHash(entry): sha256(canonical(entry without its "hash" field)).
- readChain(file): parsed entries, one per non-empty line; [] when the file does not exist.
- verifyChain(file): returns { ok, length, head } or { ok:false, length, head, error }. head is the last verified hash (GENESIS for an empty chain). Checks in order for each entry i: seq === i; prev equals the previous entry's hash (GENESIS for the first); entryHash(entry) === entry.hash. Error strings must start with `entry ${i}:` and say what is wrong ("bad seq", "prev does not match the entry before it", "content does not match its hash"). An unreadable or unparsable file gives ok:false with error starting "unreadable:".
- appendAttestation(file, fields, now = () => new Date().toISOString()): FIRST verify the whole chain; if broken, throw an Error whose message starts "attestation chain is broken: " with error.code = "chain_broken" and write nothing. Otherwise build { seq: length, ts: now(), prev: head, ...fields }, set hash = entryHash(entry), create the parent directory if needed, append one JSON line, and return the entry.
