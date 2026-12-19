VERDICT: SAFE TO MERGE

# Re-review: diff capture review fixes (`git diff fcb4af0..HEAD`, commit c7baa07)

Read-only. Files read: ops/harness/patch.mjs (whole), loop.mjs:184-262 plus the fcb4af0..HEAD hunks, worktree.mjs (commitDiff and `hardened`), attest.mjs:22-63 plus its diff, util.mjs:45-62 (collector), ops/cli.mjs:1009-1069 (publishCycle, commitAndPush, git), .gitignore, ops/test/patch-capture-fixes.test.mjs (whole), and ops/reviews/diff-capture-review.md. No file other than this report was written, no test was run, and no credential file was read.

Merging is safe. Before the unattended run, the operator must still do the M1 step (see below). It is not a code defect, but the run will not start without it.

## Status of the original findings

| Item | Status | Where | Would the test fail without the fix? |
|---|---|---|---|
| H1 capture failure stops attestation, leaks worktree | FIXED | patch.mjs:105-131 (`capturePatch` never throws; catch → `notKept`), patch.mjs:52-63 (`retrying` around open/write and rename), loop.mjs:229-233 | Yes. "a diff command that throws…" (test:68) and "a rename that is always refused…" (test:93) would reject in `go()`. "refused five times then allowed" (test:82) would throw on the first EPERM. |
| H2 patches published with `--publish` | FIXED | cli.mjs:1042-1043 (`:(exclude,glob)runs/**/change.patch`, `runs/**/*.tmp` on both `add -f` and `commit --`), .gitignore:19-20, patch.mjs:6-7 | Yes. test:183 checks `ls-tree HEAD` for change.patch and .tmp. |
| M1 config change trips the connect anchor | NOT FIXED (operator step, not code) | No HANDOFF entry in this diff. HANDOFF.md:263 item (1) still describes the general problem. | n/a. The new publish test (test:183) runs the real CLI `schedule … --publish` too, so it also stays red until `node ops/cli.mjs connect accept` is run. |
| M2 stored patch not faithful | FIXED WITH A RESIDUAL | patch.mjs:4-7 documents "redacted, UTF-8, not guaranteed to apply"; patch.mjs:123 adds `lossy: true` | Yes, test:158. Residual: a `-diff` attribute (tracked `.gitattributes` or the shared `.git/info/attributes`) still shows text as `Binary files … differ`. `hardened()` (worktree.mjs:35-42) does not set `core.attributesFile=` and no `--text` is passed. This is acceptable as documented fidelity and does not affect hash honesty. |
| M3 temp file opened through a link | FIXED | patch.mjs:50 (random name), :53-55 (`rmSync` then `"wx"`), :29-33 (`removeStaleTemps`), :20-27 | Only partly. The link half of test:127 discriminates, but it is skipped when the platform refuses symlinks (Windows without Developer Mode, likely on the runner laptop). The "stale file" half passes with the old code too, because the old code also ended with a single change.patch. |
| L1 silent truncation | FIXED | worktree.mjs:151-153 (`truncated` when either output reaches `maxBytes`), patch.mjs:112 (not stored when truncated), :124 | Yes, test:148. |
| L3 event order and comment | FIXED WITH A RESIDUAL | loop.mjs:238-242 logs after the append; comment at loop.mjs:186-187 | Yes. test:105 asserts no `decision_recorded` after a failed append. Residual, now documented: a kill after the log and before the step's state save logs `decision_recorded` or `change_committed` twice. Log noise only; the chain is unaffected (`findEntry` prevents a second append). |
| L4 no directory fsync | FIXED | patch.mjs:35-46, :67 | Yes, test:165 (the EIO case). On Windows the sync is skipped by design (EPERM/EISDIR/EINVAL is tolerated), so durability there is unchanged. |

attest.mjs: the only change is `function retrying` → `export function retrying` (attest.mjs:36, diff +1 -1). Hashing (`entryHash`), chain order, the anchor and `verifyChain` are untouched.

## New defects hunted

Findings are ranked. None blocks merge.

### N1 (low): the publish exclusion test depends on the connect anchor
- ops/test/patch-capture-fixes.test.mjs:206-211 runs the real `ops/cli.mjs schedule … --publish origin` from the checkout, so it inherits HANDOFF.md:263 item (1).
- Scenario: right after merge, `npm test` shows this test red with "refusing to run: nightshift.config.json changed", in addition to the two older publish tests. An operator could read that as "patches are being published". The fix behind it is fine; the test just cannot prove that until the anchor is accepted.

### N2 (low): a failure's "stage" label can be wrong
- patch.mjs:107-113: `stage` changes to "writing the patch file" only after `redactText` and `Buffer.from`. A throw inside redaction is therefore reported as "reading the diff failed".
- This has no safety impact. The entry still says nothing was kept, and the text has no path or secret in it.

### N3 (info): false `truncated` on non-UTF-8 output close to the cap
- worktree.mjs:153 compares the byte length of the *decoded* string. The collector (util.mjs:52-59) cuts raw bytes at exactly `maxBytes`, and decoding can only grow a cut tail (1-3 bytes become one 3-byte U+FFFD). So a real truncation is always flagged. Invalid bytes elsewhere also inflate the decoded length, so raw output between about 21 MiB and 64 MiB can be flagged `truncated` when it was not.
- This is fail-safe: such output is far above PATCH_CAP and would not be stored anyway. Only the "lower bound" wording is wrong. A truncated stream that cuts a character also sets `lossy: true`, which is harmless.

### N4 (info): comment at loop.mjs:221 is now partly stale
- "Failures here propagate" is no longer true of the patch step. Other failures (state save, attest lock_timeout) still propagate, and a non-`chain_broken` attest failure still leaves the worktree behind. That is pre-existing behaviour and outside this diff.

### Checked and found sound
- **Can a recorded failure be mistaken for success?** No. `notKept` (patch.mjs:85-97) sets `stored: false`, `sha256: null`, `bytes: 0`, null counts, and an `error`. `verifyPatch` checks `error` first (patch.mjs:137) and returns `no patch was kept: <reason>`. The catch also removes any change.patch left by an earlier try (patch.mjs:128), so a leftover file cannot sit beside a failure entry. If that removal itself fails, verifyPatch still reports the failure, because it reads the attested field, not the file.
- **Is the error text free of paths and secrets?** Yes. It is built from a fixed stage string plus `error.code`, and only when the code matches `^E[A-Z0-9]+$` (patch.mjs:86). `commitDiff`'s message, which contains git's stderr, is never copied. test:44 injects `C:\private\place` and asserts that the exact text excludes it.
- **Is the step deterministic on resume?** Yes, once it has finished. `rec.step("patch")` stores the result, failures included, and the resume reuses it (test:105 shows a failed capture is not retried and is attested as recorded). A kill *during* capture reruns it, and the outcome may then differ, but always before attest, as the first review noted.
- **Can the retry loop hang?** No. `retrying` (attest.mjs:36-45) makes at most 51 tries with 10 ms between them, about 0.5 s of blocking `Atomics.wait` per call and two calls per capture. It retries only EPERM, EBUSY and EACCES. EEXIST from `"wx"` and ENOSPC fail at once and are recorded. The git reads are bounded by `GIT_TIMEOUT_MS` (60 s each, two reads), and a timeout now carries `ETIMEDOUT` (worktree.mjs:145).
- **"wx" random temp: leaks and cleanup.** The `finally` (patch.mjs:64-66) removes the temp on every path. A temp orphaned by a process kill is swept by `removeStaleTemps` on the next capture in that run directory. Any that remain in other run directories are ignored by .gitignore and excluded from publishing. Removal unlinks a link and never touches its target. If someone plants a link at the random name between the `rmSync` and the open, `"wx"` fails with EEXIST and the capture is recorded as not kept. Nothing is written through the link.
- **Can change.patch still be force-added another way?** No. `commitAndPush` is the only `git add` in cli.mjs (grep of `"add"` in ops/*.mjs: the others are in worktree.mjs, which runs in the worktree, and in tests and demos). The pathspec always contains the positive `runs/<sessionId>` (cli.mjs:1029), so the exclude-only case, which git would treat as "everything", cannot happen. The same pathspec is passed to `commit --` (cli.mjs:1050), so commit-only mode cannot pull in a matching file either. `:(glob)` `**/` also matches zero directories, so `runs/<id>/change.patch` is covered (test:202).
- **Event reordering.** `decision_recorded` now follows a successful append or `findEntry` (loop.mjs:239-241). A resume after a kill between the append and the log finds the entry and logs once. `branch_kept` and `tree_restored` were already present at fcb4af0.
- **Risk to a six-hour unattended run.** I found no path in the patch step that can now abort a run or leak a worktree. The extra cost per committed cycle is two `git diff` calls and at most about 1 s of blocking retries in the worst case.

## Not checked
- I did not run any test, so it is not confirmed that patch-capture-fixes.test.mjs or the existing suite passes, including on Windows, where the symlink case may be skipped.
- I did not check whether `node ops/cli.mjs connect accept` has been run in the runner checkout (M1).
- I did not check whether any branch pushed from fcb4af0, before this fix, already contains a `runs/*/change.patch`. If one was published, it stays in remote history. The exclusion only stops new additions.
- I did not read the `run()` timeout kill path in util.mjs beyond the collector, so I did not verify that a timed-out `git diff` child is actually killed on Windows.
- I did not read runrecord.mjs `step`/`isDone`, `findEntry`, or the resume path that re-opens `wt` for a pending patch step. These were unchanged in this diff.
- I did not review redaction coverage again (H2 now keeps the file local, so redaction is defence in depth only).
- I did not check how a dashboard consumer reads `patch` (it must come from a verified chain entry, as the first review said).
