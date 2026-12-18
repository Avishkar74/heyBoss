Edit only ops/harness/gate.mjs and add ops/test/gate-unprotect.test.mjs. Do not run any test; the operator runs the suite.

Context: the gate's scope stage fails any change that touches `config.protectedPaths`, which include "test/". A chore (flaky-hunter) must edit exactly one test file, so a chore may now declare `unprotect(candidate)` returning exact file paths. Implement the narrowest exemption that cannot be abused. Read gate.mjs fully, and ops/harness/chore.mjs, first.

Rules (all of them, the gate must stay fail-closed):
- The exemption applies only to a path that is, after the same normalisation used by pathMatches (NFC, backslashes, lower case), EXACTLY equal to an entry of chore.unprotect(candidate) AND that entry is also exactly in chore.allowedPaths(candidate). Directory prefixes (entries ending in "/"), globs and empty strings are ignored.
- Never exemptable, whatever the chore says: anything under `.git/`, `.github/`, `ops/`, `runs/`, `.nightshift/`, and the files `nightshift.config.json`, `sonar-project.properties`, `package.json`, `package-lock.json`. If a chore lists one of these, the scope stage FAILS with a reason naming the entry.
- The exempted path must be an existing TRACKED file at the base commit (check with git ls-tree or git cat-file on baseCommit); a new, renamed or deleted file is never exempt, so a chore cannot create or widen itself onto an arbitrary file.
- The reason is part of the record: the scope stage detail reads `exempted by chore <chore.name> (test fix, exact file, tracked at base): <path>` and the same text goes into the stage's returned fields so the attestation carries it.
- At most 3 exempted paths; more fails the scope stage.
- unprotect missing, not a function, throwing, or returning a non-array means no exemption (not an error), except a throw is recorded in the scope stage detail as a note.
- Symlink, gitlink and unsafe-path rejection stays ahead of everything; an exempted path is still subject to them.
- The exemption lowers only the protectedPaths check. The allowedPaths check, the mode check and every later stage (setup, tests, static analysis, chore checks) are untouched and still run.
- The scope stage detail lists exempted paths explicitly (e.g. `exempted by chore: test/x.test.js`) so the attestation shows it.

Tests (gate-unprotect.test.mjs, using existing helpers as in ops/test/gate.test.mjs): exempt exact file passes scope; the same file without unprotect fails; a prefix entry ignored; an entry not in allowedPaths ignored; each never-exemptable path fails scope with a reason; four entries fail; unprotect throwing or returning a string means no exemption; a second changed file outside the exemption still fails; case and backslash variants behave as the exact match; the detail text names the exemption; later stages still run and a failing test stage still rejects.
