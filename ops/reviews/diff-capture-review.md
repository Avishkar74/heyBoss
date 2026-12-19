VERDICT: DO NOT MERGE UNTIL FIXED

# Review: diff capture and spec protection (branch nightshift/diff-capture, `origin/main..HEAD`)

Read-only review. Files read: ops/harness/loop.mjs, ops/harness/patch.mjs, ops/harness/worktree.mjs, ops/chores/docs-drift/index.mjs (diff), ops/nightshift.config.json, plus the unchanged files ops/harness/attest.mjs, runrecord.mjs, redact.mjs, util.mjs, chore.mjs (pathMatches), gate.mjs (scope and exemptions, lines 30-215), and parts of ops/cli.mjs (config loading, anchor check, schedule, publish). No test was run, no file other than this report was written, and no credential file was read.

The hash and chain design itself is sound: the sha256 is computed over the same buffer that is written, the attestation cannot gain or change a patch after its decision is attested, and old entries still verify. The blocking problems are operational and come from the new step's position in the attestation path, plus one new publication path.

## Findings, by severity

### H1 (blocking): a failure in the patch step stops the attestation and leaks the worktree
- Evidence: loop.mjs:226-233 runs `rec.step("patch", ...)` inside `conclude`, before `attest` (236-244) and `dispose` (246-253), with no catch. The comment at loop.mjs:220 says that failures here propagate. runChore's catch (loop.mjs:47-54) only marks the run as aborted. It does not discard the worktree.
- Failure scenario: on Windows, `fs.renameSync(tmp, file)` (patch.mjs:24) gets EPERM or EBUSY because Defender or the indexer briefly holds `change.patch.tmp`. attest.mjs:36-44 has a `retrying` helper for this exact case, but patch.mjs does not use it. A `git diff` that exceeds the 60 s `GIT_TIMEOUT_MS` (worktree.mjs:142, util.mjs:183-187), for example after the builder writes a very large text file, does the same. So does ENOSPC. In each case the run aborts with a decision already reached but never attested. `.nightshift/wt/<runId>`, with its `npm ci` node_modules, and the branch `nightshift/<runId>` are left behind. The state is `aborted`, not `running`, so `findUnfinished` (runrecord.mjs:80) never resumes it. Each later cycle uses a new runId, and the leftover cleanup at loop.mjs:135-138 only handles the same runId, so leaks accumulate over a six-hour run. Before this change, a non-essential evidence step could not block the attestation.
- Suggested fix: make capture failure-tolerant without hiding the failure. Catch inside the step and return a recorded result such as `{ stored: false, sha256: null, error: "<short reason>" }`, so the step is "done" and deterministic on resume. The attestation then says plainly that no patch was kept, and attest and dispose still run. Wrap the rename in the same EPERM/EBUSY/EACCES retry that attest.mjs uses. verifyPatch already fails closed on `stored !== true`.

### H2 (decide before the run): rejected diffs are now persisted and, with `--publish`, pushed
- Evidence: the patch is written to `runs/<runId>/change.patch` (loop.mjs:41, patch.mjs:50-51). cli.mjs:1028-1042 force-adds (`git add -f`) every `runs/<sessionId>-c<N>` folder and pushes it. HANDOFF.md:174 plans the six-hour run with `--publish origin`. Redaction (redact.mjs:22-32, 78-84) catches only the env-secret values present in process.env and a few token shapes.
- Failure scenario: before this change, the content of a rejected change was destroyed with its worktree. Now every cycle's diff, including rejected ones (the cases most likely to contain something wrong), is committed to a branch and pushed to origin. Any secret the builder copied from a file it could read is stored in clear and published permanently in git history: a base64 or hex encoding, a value split across lines, or a credential type without a listed shape. The builder runs with `strippedEnv()` (cli.mjs:1090), but HANDOFF.md:135 notes that the build step is not isolated from the credential store. Each cycle can also add up to 2 MiB to the pushed history.
- Suggested fix: decide explicitly. Either keep `change.patch` local, by having `commitAndPush` exclude `change.patch` and `*.tmp` from the force-add and publish only the attested hash (the chain already binds it), or accept the exposure in writing in HANDOFF/README. If the patch is published, publish it for accepted runs only.

### M1: required operator step: the config change trips the connect anchor
- Evidence: this branch changes ops/nightshift.config.json. `checkAnchor` (cli.mjs:310-333) refuses a schedule whose config differs from `.nightshift/connect-anchor.json` and says to run `node ops/cli.mjs connect accept`. HANDOFF.md:263 item (1) says the two `--publish` tests in cli.test.mjs fail until the same command is run.
- Failure scenario: after merge, the unattended run stops at start with `refusing to run: nightshift.config.json changed since ...`, and `npm test` shows the two publish tests red.
- Suggested fix: after merging, read the change and run `node ops/cli.mjs connect accept` once in the runner checkout, before starting the six-hour session. Record this in HANDOFF.

### M2: the stored patch is not always a faithful copy of the commit (the hash is still honest)
- Evidence: util.mjs:58-59 decodes git's stdout as UTF-8. patch.mjs:47-48 redacts the decoded string and re-encodes it. worktree.mjs:141 has no `--binary` or `--text`.
- Failure scenario: a Latin-1 or other non-UTF-8 text file has its bytes replaced with U+FFFD. The stored file then differs from what `git diff` produced and does not apply as a patch. Binary files appear only as `Binary files ... differ`. A `-diff` attribute in `.git/info/attributes`, which the worktree shares with the main repo, or in a tracked `.gitattributes`, makes text files show as binary, so a builder that can write those files can hide content from the stored patch. In every case the sha256 still describes the bytes on disk, so this is a fidelity problem, not a hash-honesty problem. CRLF survives unchanged, because no newline normalisation happens.
- Suggested fix: document `change.patch` as "redacted, UTF-8, human-readable, not guaranteed applicable". Optionally record a `lossy: true` flag when the decoded text contains U+FFFD, and pass `-c core.attributesFile=` plus `--text` only if raw content is wanted.

### M3: the temp file is opened through a symlink
- Evidence: patch.mjs:16-17 opens `${file}.tmp` with flag `"w"`, which follows a symlink or junction that already exists. runrecord.mjs:16-17 has the same pattern, but that code is unchanged.
- Failure scenario: a builder or leftover process that can write to `runs/<runId>/` before capture creates `change.patch.tmp` as a link to another file, for example `runs/attestations.jsonl.head` or `.nightshift/connection.json`. Capture then truncates that target and overwrites it with builder-influenced diff text. The rename then moves the link, not the content. This only matters if the builder is not confined to its worktree. HANDOFF says it is not fully isolated.
- Suggested fix: `fs.rmSync(tmp, { force: true })`, then open with `"wx"`, which fails if the path exists. Better, use a random temp name as cli.mjs:294 does.

### L1: output above 64 MiB is truncated silently
- Evidence: util.mjs:47-57 drops output past `maxBytes` without flagging it. worktree.mjs:136 sets `MAX_DIFF_BYTES` to 64 MiB.
- Failure scenario: for a diff above 64 MiB, `bytes` reports about 64 MiB instead of the true size, which contradicts the comment at worktree.mjs:135. Nothing is stored, so there is no honesty impact. The countNumstat totals are also truncated. Peak memory is about 4 copies of 64 MiB per capture, which is acceptable.
- Suggested fix: record `bytes` as a lower bound (`truncated: true`) when stdout length equals the cap.

### L2: no evidence is kept for the largest changes
- Evidence: patch.mjs:49-52.
- Failure scenario: a change above 2 MiB, the most suspicious kind, leaves no content behind. The attestation keeps only its size and counts.
- Suggested fix: accept as designed, or store the first 2 MiB as a separately named, separately hashed `change.patch.head`.

### L3: event and comment wording
- loop.mjs:238 logs `decision_recorded` before `appendAttestation`. If the append then fails (lock_timeout, chain_broken), the log claims a recording that never happened, and a retry logs the event again.
- loop.mjs:186's claim that a resume "does not repeat the event" holds only for completed steps. A step killed after `rec.log("change_committed")` and before its state save logs again on rerun.
- Suggested fix: rename the event to `attesting`, or log it after the append returns.

### L4: no directory fsync after the rename
- Evidence: patch.mjs:24.
- Failure scenario: after a power loss, the rename of `change.patch` may not be durable even though `state.json`, renamed later, is. A resume would then see the patch step as done with no file, verifyPatch would report "missing", and the attestation would stand. This is honest but loses evidence. Ordinary process kills, which is what the resume tests cover, are not affected.

## Answers to the six questions

1. **Honesty of the hash.**
   - The hash is computed over the in-memory buffer (patch.mjs:48, 54), and the same buffer is written whole (patch.mjs:19), so it always describes the bytes on disk. Redaction happens before hashing (patch.mjs:47).
   - Above the cap, nothing is stored, `sha256` is null and any old file is removed (patch.mjs:49-54).
   - A partial write or a crash before the rename leaves only `.tmp`, and the step reruns. A rerun truncates `.tmp` (flag `"w"`), but see M3.
   - `redactText` falling back to `"[unredactable]"` (redact.mjs:90-91) stores and hashes that literal, which is honest.
   - verifyPatch catches a changed byte (hash, patch.mjs:74), truncation or extension (size, line 73), a missing file (line 71) and an unreadable path (line 71). A swapped file from another run is caught unless its bytes are identical.
   - Caveat: verifyPatch trusts the `patchField` it is given. The dashboard must take that field from a chain entry that verified and whose `runId` matches the directory, never from `state.json`, which is not hashed.
2. **Order and resume.**
   - The patch is taken from the committed `baseCommit..commit` (worktree.mjs:141) inside `conclude`, before attest and dispose (loop.mjs:225-253). That covers accept, gate red, review rejected, and errors thrown after the commit.
   - Build failed, finalize failed and "changed nothing" have no commit, so `patch` is null. Uncommitted builder output in those cases is not kept.
   - When the chain is broken inside `judge`, the run throws before `conclude`, so there is no patch and no attestation. When the chain is broken at attest, the patch already exists and the worktree is then discarded.
   - A kill between patch and attest resumes with the stored result (`isDone("patch")`), and the file on disk matches it.
   - A run attested before this change takes `settled.patch ?? null` and never captures (loop.mjs:226-227). A run already attested cannot change its decision: `conclude` uses `settled` (loop.mjs:123), and the patch step is not a judging step.
   - A capture that is rerun after a kill during the patch step could differ only if process.env secrets changed between tries, and it would still precede the attestation.
   - The exception is H1: a failing capture blocks the attestation entirely.
3. **The attestation entry.**
   - `patch` is a plain field hashed into the entry by `entryHash` (attest.mjs:14-18). Old entries lack it and verify unchanged, because verifyChain checks no schema. Its key names (`sha256`, `bytes`, `files`, `added`, `removed`, `stored`, `redacted`) do not match `SECRET_NAME`, so `redactDeep` leaves them intact.
   - The builder influences only the content, and therefore the sizes and counts. The file name is fixed, and the run directory comes from the runId validated in the CLI. The builder cannot forge chain fields, because reserved keys are refused (attest.mjs:197-214).
   - Secrets can survive into the file (H2). The new log events carry only ids: `{commit}` and `{decision}` (loop.mjs:189, 238, 250).
   - A huge diff cannot hang the run, because of the 60 s timeout and the 64 MiB collector, but it can abort it (H1, L1).
4. **Scope and spec protection.**
   - `docs/dashboard-spec.md` is in both `protectedPaths` and `neverExemptPaths` of the committed config (nightshift.config.json:15-32).
   - The CLI reads `ops/nightshift.config.json` (cli.mjs:55). `applyDefaults` can only add entries from a connection; the test at connect-github.test.mjs:582-590 checks this.
   - `pathMatches` (chore.mjs:56-68) compares after NFC normalisation, backslash-to-slash and lowercasing. Case variants and Windows separators are therefore caught, and on a case-sensitive file system it over-protects.
   - Renames show up as a delete of the protected path (`--no-renames`). Symlinks and gitlinks are rejected before any exemption (gate.mjs:189-197).
   - `unprotect()` naming the file anywhere is refused, because never-exempt matching is by basename (gate.mjs:46-62, 104-107). docs-drift has no `unprotect` anyway, and its allowedPaths is only the candidate's own file.
   - Detection skips the file with `FROZEN_DOCS` (docs-drift/index.mjs:9, 112).
   - Not checked: 8.3 short names or trailing-dot names on NTFS. Git normally refuses those under `core.protectNTFS`, and they would create a different path, not modify the spec.
5. **Core hygiene.** I scanned every added line in ops/harness (loop.mjs, patch.mjs, worktree.mjs) against the `FORBIDDEN` regex (core-is-chore-agnostic.test.mjs:9) and found no matches. I did not run the test. The new events carry only ids (see 3).
6. **Other risks for the six-hour run.**
   - H1 is the worktree leak and missing attestation.
   - H2 is the publication of diffs and up to 2 MiB per cycle in pushed history. At 72 cycles that is at most about 144 MiB, typically kilobytes.
   - M1 means the run will not start without `connect accept`.
   - Capture runs two extra `git diff` processes per committed cycle, which is negligible.
   - Pre-existing and unchanged, noted only: the review step's `git diff` (loop.mjs:205) is not hardened, has no `--no-ext-diff`, and uses the default 2 MB cap.

## Not checked
- I did not read or run ops/test/patch-capture.test.mjs in depth, and I did not run any test.
- I did not inspect `runSchedule` internals beyond the comment at cli.mjs:424, or `openSession`, `connectionDefaults` and `applyDefaults` bodies.
- I did not check whether the builder sandbox confines writes to the worktree, which decides how serious M3 is.
- I did not read the full docs-drift chore beyond the diff and `allowedPaths`.
- I did not check the behaviour of `git diff` under unusual user git config (`diff.noprefix`, `diff.algorithm`), which can change the bytes between machines but not between resumes on the same machine.
