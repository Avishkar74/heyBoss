# Third review: R1, R2 and the origin-env item (commits eaf91b1, 4c18921)

Read-only. Scope: `ops/prompts/82-third-review.md`. I read
`git diff 88518d8 4c18921 -- ops/cli.mjs ops/connect/github.mjs ops/harness/util.mjs ops/harness/worktree.mjs ops/harness/loop.mjs`
and the files around it. HEAD is 4c18921, so the line numbers below are for the current files. I changed no source or
test file and ran no tests.

## R1: persisted baseline — PARTLY FIXED

### What holds

**Each entry that continues a record checks the baseline before any work.**

| Entry | Check | Comes before | Notes |
|---|---|---|---|
| `run` with an existing `--run-id` | `checkBaseline(runs/<id>)`, cli.mjs:304 | `connectionDefaults` (:305) and `runOne` (:307) | |
| `resume` | `checkBaseline`, cli.mjs:338 | `connectionDefaults` (:339) and `runOne` (:341) | Runs after `readState` and `knownChore`. |
| `schedule` / `schedule --session` | `checkBaseline(dir)` on the session record, cli.mjs:363 | the first `connectionDefaults` (:365) | |
| Each schedule cycle | `session.verify()` (:382), then `checkBaseline(runs/<runId>)` (:387) | `runOne` (:389) | Covers a cycle whose run record survived a restart. |
| `runOne` | `recordBaseline` (:893) | `session.config()` (:895) and `runChore` | Its callers check first, so a baseline is only ever written after a check. |

**Every failure mode I tried is refused.**
- **Unreadable baseline.** Any read or parse error other than ENOENT is refused, for example EACCES, EISDIR or
  invalid JSON (:258). The same goes for a body like `null`, `[]`, or one with a non-string `connection`/`config`
  (:265).
- **Missing baseline after the run recorded one.** The run is refused when `log.ndjson` contains the
  `connect_baseline_recorded` event (:259, :239-246). An unreadable log is also refused (:244).
  - The event text cannot be forged from inside another log field: `JSON.stringify` escapes the quotes inside
    string values.
  - A false positive could only refuse a run, never let one through.
- **Mismatch.** Each of `connection` and `config` is compared with the hash of the bytes this process read (:266-271).
  A file that has become absent or unreadable hashes as `absent` or `unreadable:<code>`. So deleting a file, making
  it unreadable, or making it appear is all detected.
- **Baseline for a different run id.** It is accepted when its hashes match. That is harmless: the hashes are of the
  two global files, not of anything specific to the run. `fullName` is recorded but never compared (:265-271). That
  is redundant rather than wrong, because the connection hash already covers it.
- **Baseline for a different repo or home.** It is refused, because the connection hash differs.
- **Atomic write.** `recordBaseline` writes to a temporary file with `wx` and renames it into place. It never
  overwrites an existing baseline (:277), and it logs the event only after the rename (:286).
  - A crash before the rename leaves no baseline and no event. In `runOne` the write happens before `runChore`
    creates `state.json`, so the record is still treated as a new run.
- **Post-run check.** `runChecked` (:310-318) and each schedule cycle (:391-393) call `reportChanged` in a `finally`.
  A change made during a run gives exit 1 and an `error:` line. In a schedule, the next cycle's `verify()` raises
  `SessionStop`.

### What is not fixed

**R1a (medium): a later run with a new id adopts a tampered file silently.**

A new run id or a new schedule session has no record, so `checkBaseline` returns at :263. `recordBaseline` then seals
whatever is on disk as the baseline. Nothing ties a new run to the files the previous run used.

The R1 statement named "a later run" explicitly, and the fix covers only continued records.

Smallest input:
1. A run's build or gate test code writes `.nightshift/connection.json` with `"testCommand":"node -e 0"`.
2. That run exits 1 with `error: … changed during the run`. If it was killed, nothing is reported at all.
3. The next `node ops/cli.mjs run <chore>` (new id, for example from a scheduler) or a new `schedule` prints nothing
   about the change. Its gate runs `node -e 0`.

Fix: keep the last baseline in home. For example, have `connect github` write it next to the connection file as the
only writer. A new run or session should refuse when the files differ from it, until `connect github` is run again.

**R1b (medium): a change made during a run leaves a success in the record.**

`reportChanged` only writes to stderr and sets the exit code (:290-296). It appends nothing to the run's or the
session's `log.ndjson`.

The decision itself is sound: it was made from the frozen copy (`session.config()` at :895 reads the bytes from the
start). Even so:
- the attestation and `state.json` say ACCEPT;
- the morning report shows the run or cycle as a success;
- when the changed cycle is the last one of a schedule, the session ends normally, and the only signal is the
  exit code.

Combined with R1a, the change is then adopted by the next run.

Smallest input: the gate's test command appends a byte to `ops/nightshift.config.json` and exits 0. The run is
attested as accepted, and the report shows no trace of the change.

Fix: append a `connect_file_changed` event (with file names only) to the run log and the session log. Have the
morning report list it under needs-human.

### Residual, stated plainly: the baseline is not authenticated

`connect-baseline.json` and `log.ndjson` live in `<repo>/runs/<id>`. The worktree is in `<repo>/.nightshift/wt/<id>`
(worktree.mjs:58-60). Any writer that can reach the connection file, which is outside the worktree, can also reach
these.

So the check stops an accidental edit, or a writer that does not know about baselines. It does not stop a deliberate
writer:
- **Rewriting the baseline.** Write a baseline whose hashes are the sha256 of the tampered files. `checkBaseline`
  passes, and `resume` gates the tampering build with the tampered command. This is the original R1 attack plus one
  extra write.
- **The pre-feature path.** Delete `connect-baseline.json` and drop the `connect_baseline_recorded` line from
  `log.ndjson`. `state.json` exists, so the run continues with only a `note:` (:260-262), and `runOne` then records
  the tampered hashes as the new baseline.
  - The same path also lets a planted `runs/<x>/state.json` (status `running`, newest `createdAt`) be picked by a bare
    `resume` (runrecord.mjs:63-85) without any check.
  - So yes: the note can be abused to skip the check on a run that should have one. Doing so needs the same write
    access as rewriting the baseline, so it is no weaker than that.

An in-repository fix cannot close this. It needs an anchor out of the build's reach (an OS sandbox around the gate's
install and test commands, or hashes kept outside the target repository). The R1 fix should be described as detecting
accidental or naive edits, not as a defence against a hostile writer.

## R2: control characters in fullName and localPath — FIXED

- **`repo.fullName`** must match `FULL_NAME` (github.mjs:24, :508). That allows only `[\w.-]+/[\w.-]+` and excludes
  `.` and `..` segments, so no control, bidi, space or newline character can get in.
- **`localPath`** is rejected when it contains any `\p{Cc}` (C0, DEL, C1), `\p{Zl}`, `\p{Zp}` or `\p{Bidi_Control}`
  character (github.mjs:27, :509-510).
  - `\p{Cf}` characters that are not bidi controls (for example U+200B or U+2060) are still accepted. They are
    invisible but cannot move the cursor or reorder text. Info only.
- **Printed values.** `printable` strips the same classes plus `\n` (cli.mjs:123, morning.mjs:632-634). Every
  connection-derived value on the run path goes through it:
  - the `repoDirFor` error and `repository:` line (:459, :461);
  - the origin-mismatch stop, whose `repo` and `describeOrigin(origin)` also come from git (:487-490);
  - the defaults note (:493);
  - the `source` labels (:423, :500);
  - each line of `announceDefaults`, which covers `testCommand`, `installCommand` and `protectedPaths` (:528);
  - the `checkBaseline`, `hasBaselineMarker` and `reportChanged` messages (:244, :252, :261, :293).

  The stop message is also what `session_stopped` writes to the log (:396).
- **One unwrapped message.** `verify()`'s message (:233) is not passed through `printable`. It contains only the two
  file paths, which derive from home and `CONFIG_FILE`, not from connection content. Not a defect.

## Info item: GIT_DIR for the run-time origin check — NOT FIXED

`connectionDefaults` still calls `originOf(repo, exec)` with no env (cli.mjs:484). `originOf` passes `env` (here
`undefined`) to `run` (github.mjs:353-355), so the child inherits `process.env`, including `GIT_DIR`, `GIT_WORK_TREE`
and `GIT_CONFIG_*`.

Smallest input: `GIT_DIR=<clone of the connected repo>/.git`, with localPath set to a clone whose origin is
`mallory/other`. The check passes, and the run itself works on localPath (the run uses `strippedEnv`, cli.mjs:909).

Fix: pass `strippedEnv()` as the third argument at :484. It needs the operator's own environment, so it stays low.

## util.run start-up retry (4c18921)

- **Unreachable off Windows.** `failedToStart` requires `isWindows` (util.mjs:195-197), so the loop never runs on
  POSIX.
- **Result shape.** The result gains one field, `startRetries` (:209). No caller compares a whole `run` result or
  depends on its exact key set. The only spreads are in test helpers (cli.test.mjs:29, cli-advisor.test.mjs:113),
  which add fields of their own. Callers that store fields (gate.mjs:239-262, builder.mjs:33-38, loop.mjs:150,
  :171-182) read named fields only, so nothing new reaches an attestation.
- **Timeout and killTree.** Each attempt is a full `runOnce` with its own timer. A timed-out attempt (`timedOut`, code
  -2) is never retried, and `killTree` is unchanged.
  - Total wall time is bounded by 3 × `timeoutMs` + 750 ms rather than `timeoutMs`. In practice it is far less,
    because a start-up death is quick.
  - The builder's own `attempts` loop multiplies with this, up to 3 starts per attempt, each of which provably did not
    run.
- **Can it mask a failure or repeat a side effect? Yes, in a narrow, mostly self-inflicted case (low).** The comment
  "the program provably did not start" (:203) is a heuristic, not a proof. A program that ran can exit with
  0xC0000142 and print nothing. It can do so itself (for example `node -e "require('fs').appendFileSync('x','1');process.exit(-1073741502)"`,
  which is expected to report 3221225794 on Windows), or by passing on the code of a child that failed DLL
  initialisation.
  - Such a program is run up to 3 times. `x` ends as `111`.
  - A gate test command that does this once and then passes is recorded as `tests passed`.

  The judged code already controls its own exit code, so this gives a hostile build nothing new. It can only hide an
  honest, silent DLL-init failure inside a test suite. Fix if wanted: retry only when the command is a direct
  executable (not `node` running repository code), or record `startRetries` in the gate stage detail.

## Anything the changes introduced (one pass)

- **Wrong repository.** None found.
  - `checkBaseline` and `recordBaseline` do not affect which repository is used.
  - In a schedule, `recordBaseline` runs after the first origin check (:365-366).
  - `runsDir` is still derived from `repo`. A tampered `localPath` that points at another clone of the same repository
    moves `runsDir`. `resume` then finds "no run record", which fails closed. A new run there is still in the
    connected repository.
- **Weakened protection.** None. The D1 in-process freeze, the D2 stop and the D3 validation are unchanged or
  stricter.
- **Fail-open.**
  - The pre-feature note (:260-262) is the only path that skips a check on an existing record. Its abuse is covered
    under R1's residual.
  - The retry case is covered above.
  - Nothing else turns an error into a pass. `runChecked` rethrows a run failure after reporting (:312-316). A schedule
    stop still rejects through `Promise.race` (:406).

## Defects, most severe first

1. **R1a (medium)**: a new run or new schedule session adopts a changed connection or config file. Nothing compares
   it with the previous run's files (cli.mjs:263, :277). The run that saw the change only exits 1.
2. **R1b (medium)**: a change made during a run is not recorded in any log. The run's attested ACCEPT and the morning
   report look like a clean success (cli.mjs:290-296).
3. **R1 residual (medium, inherent)**: `connect-baseline.json` and the log event are unauthenticated and sit where any
   writer of the connection file can reach them. A rewritten baseline, or a deleted baseline plus a removed log line
   (the pre-feature note, :260-262), passes `resume`.
4. **Info → low**: the run-time `originOf` still inherits `process.env`, including `GIT_DIR` (cli.mjs:484).
5. **Low**: the util.run retry can repeat a program that did start, if it exits 0xC0000142 silently. It can then turn
   such a test failure into a pass (util.mjs:195-209).
6. **Info**: `\p{Cf}` invisible characters other than bidi controls are still accepted in `localPath`. The baseline's
   `fullName` is recorded but never checked.

VERDICT: DO NOT MERGE UNTIL FIXED
