# Fourth review: R1a, R1b, GIT_DIR and the util.run retry (commit d32bcbe)

This was a read-only review with scope `ops/prompts/85-fourth-review.md`. I read
`git diff 4c18921 d32bcbe -- ops/cli.mjs ops/connect/github.mjs ops/harness/util.mjs ops/report/morning.mjs`
(`github.mjs` is unchanged), the test diff, and the code around it. Line numbers are for d32bcbe. I changed no
source or test file and ran no tests.

## R1a: home anchor — FIXED

**Every entry point compares the anchor before any work.**

| Entry | Anchor check | Comes before |
|---|---|---|
| `run`, new id or existing id | `checkAnchor`, cli.mjs:350 | `connectionDefaults` (:351) and `runChecked` → `runOne` (:353) |
| `resume` | `checkAnchor`, cli.mjs:385 | `connectionDefaults` (:386) and `runOne` (:388) |
| `schedule`, new or `--session` | `checkAnchor`, cli.mjs:411 | the first `currentDefaults` (:413), `recordBaseline` (:414) and `runSchedule` (:423) |
| each schedule cycle | `session.verify()`, cli.mjs:430 | `currentDefaults` (:432) and `runOne` (:437) |

- **Schedule cycles.** A cycle does not re-read the anchor, but nothing is lost by that. `verify()` compares
  the files on disk with the bytes the session read. Those bytes matched the anchor at :411, or became the anchor
  there. So a cycle is refused for any file that differs from the anchor. It is also refused when someone runs
  `connect accept` between cycles, which makes it stricter than a fresh anchor read.
- **No other entry point.** `runChore` and `runSchedule` are called only from cli.mjs (:1010, :423), apart from
  tests.
- **Before the check.** The only things that run before the anchor check are reads: `parseCommandLine`,
  `openSession`, `repoDirFor`, `readState`/`knownChore` in resume, and `assertRecordIsFor` (now at :348 and
  :404).
- **Failure modes.**
  - An unreadable anchor (EACCES, EISDIR, invalid JSON, wrong shape) is refused (:279, :281, :323).
  - A mismatch in either hash is refused (:324-325).
  - The refusal is a `SessionStop`, so the process exits 1 with `run aborted: refusing to run: …`.
- **The R1a input is now refused.** That input was: a gate test command appends a byte to
  `ops/nightshift.config.json`, and the next run uses a new id. The test "a file changed during a run leaves the
  next run refused" covers this (connect-session.test.mjs).

**Trust-on-first-use creation.**
- Creation writes a temporary file with `wx` and renames it into place (:289-291). It hashes the bytes the session
  read, not a second read.
- "Never overwrites" holds except in a race. `existsSync` followed by `renameSync` (:290-291) is a TOCTOU window,
  and `renameSync` replaces an existing target on both Windows and POSIX. Two processes on first use can both
  rename. In practice both write the same hashes, unless the files change between their two `openSession` reads.
  - Low. Fix: `fs.linkSync(temp, file)`, which fails with EEXIST, in place of the exists-and-rename pair.
- If another process wins, the anchor is read back and compared (:313, :319), which is correct.

**A deleted anchor is treated as first use, so it fails open. It is not worse than before this commit.**
- **What it allows.** A writer that changes `connection.json` or the config and deletes
  `.nightshift/connect-anchor.json` has the next run trust the changed files. The only sign is one stdout line,
  `connect anchor created: … (trusted on first use)` (:316). Nothing is written to a run or session log, so the
  morning report does not show it.
- **Compared with before.** Before d32bcbe every new run adopted the files silently. With the anchor deleted, a
  new run behaves as it did then, and `resume` still has its run baseline.
- **What still catches it.** If the change was made during a run that exited normally, that run has already
  written `connect_file_changed`, and the report flags it (R1b). Only a change made while no run is active, or
  during a run that was killed, is adopted with no logged trace.
- **The deletion adds nothing for a hostile writer.** It could just as well rewrite the anchor with the new
  sha256 values, which needs no deletion and prints nothing.
- **Cheap hardening (low).**
  - Refuse first use when `runsDir` already holds a `connect-baseline.json` or a `connect_baseline_recorded`
    event. A deleted anchor then fails closed for every repository that has run before.
  - Log `connect_anchor_created` to the run or session log, so the morning report shows when trust was taken.
- **Created even when the run is then refused.** The anchor is created before `connectionDefaults` validates
  the connection and checks the origin. A malformed or wrong-origin connection is therefore anchored, and the run
  is then refused for the other reason. This is harmless, because a wrong origin is refused again on every run.
  Info.

**Who can re-anchor without a human.**
- **`connect accept` without `--yes`.** It needs `stdin.isTTY && stdout.isTTY` (:663). `util.run` spawns children
  with the default piped stdio (util.mjs:159), so a gate test command, an install command or a build child is
  refused (`no terminal to confirm in`, exit 1).
- **`connect accept --yes`.** This is reachable from any gate test command:
  `node <home>/ops/cli.mjs connect accept --yes`.
  - The `home` it uses is the directory of the `cli.mjs` it runs (cli.mjs:1113). A copy inside a worktree
    re-anchors only that worktree's `.nightshift`. To reach the real anchor, the command needs the absolute path
    of the real harness.
  - The refusal message prints the exact command to run (:322). An automated agent that reads it can learn the
    command from the message.
  - Stated honestly, this gives a hostile writer nothing new. A process that can write `connection.json` can
    compute two sha256 values and write the anchor itself. `--yes` only matters against a naive script or agent,
    and for those it is a documented bypass.
- **`connect github` also re-anchors (:719-727), with no confirmation of its own.**
  - With a valid token in `<home>/.env.local`, `signIn` reuses it without a prompt (:781-785). With `--repo`,
    `--local` and `--test-command` given, no other step asks anything.
  - So a non-interactive child that has network access and knows the real home path can rewrite the connection
    and re-anchor both files. The config change is only mentioned in a `note:` line (:725).
  - The comment "The operator is present" (:719) is therefore not guaranteed.
  - This is the same power as writing the files directly, so it is low or info. Fix if wanted: have
    `connect github` re-anchor only the connection hash and keep the anchored config hash. A config change would
    then still need `connect accept`.

## R1b: event and report line — FIXED

- **Names only.** `reportChanged` writes `connect_file_changed` with `files: changed.map(path.basename)` (:336-337).
  That is `connection.json` or `nightshift.config.json`, never a path or file content.
  - The single-run caller writes it to the run's log (:361).
  - A schedule cycle writes it to the cycle's log and the session log (:440).
  - A change between cycles is written to the session log (:445).
- **Report line.** `changedFilesOf` collects string names from those events. `changedText` builds the
  `needsHuman` item "changed during the run: …; read the change before the next run" for runs
  (morning.mjs:461-462) and for sessions (:393). The tests check both the item and the rendered Markdown.
- **The case the author noted.** A run that changed a file and died before writing `state.json` is not listed,
  because `loadRecords` skips a record with no state (morning.mjs:119). A killed process never reaches the
  `finally`, so it writes no event either. The next run is still refused: `checkAnchor` compares the files with
  the anchor, which still holds the pre-run hashes, whatever the logs say. That is correct. The only escape is the
  deleted or rewritten anchor described above.
- **Info.** The schedule's `changed` flag covers the whole session (:415, :445). Suppose file A changed during a
  cycle and was logged, and file B then changes before the next cycle. B is not added to the session log's
  `files`. The stop message names `changed()[0]`, which is A again. Fix if wanted: log
  `reportChanged(session, dir)` without the `!changed` guard and dedupe by name.
- **R1 residual from review 3.** The pre-feature note path, where a deleted baseline plus a removed log line
  passes `resume`, now also has to pass the anchor. So a tampered file needs the anchor tampered as well. This is
  an improvement, and it is still not authentication.

## GIT_DIR for the run-time origin check — FIXED

- `connectionDefaults` now calls `originOf(repo, exec, strippedEnv())` (cli.mjs:535). `strippedEnv` passes only
  the allow-list (env.mjs:6-10), so `GIT_DIR`, `GIT_WORK_TREE` and `GIT_CONFIG_*` are dropped.
- The new test sets `GIT_DIR` to a clone whose origin is the connected repository, and checks that the run is
  still refused for localPath's `mallory/other`. That is the review-3 input.
- **Side effects (info).**
  - `HOME` is now an empty temporary directory, so git reads no global config. A user-level `url.*.insteadOf` or
    `safe.directory` no longer applies.
  - A clone that needs `safe.directory` now gives `originOf` → `null` → refused. That fails closed, and it matches
    the stripped env the run and `verifyLocalClone` already use.
  - Each call makes two or three temporary directories (env.mjs:20-53) that are never removed. This now happens
    once per schedule cycle as well as once per run.

## util.run start-up retry — FIXED

- `isRetryableStartFailure` (util.mjs:196-199) retries only when the command's basename is `git` or `git.exe`
  (any case, any directory), with code 3221225794, empty stdout and stderr, and no timeout. `run` also requires
  `isWindows` (:207).
  - `node`, `process.execPath`, `npm`, `git.cmd` and `git-lfs` are not retried. The tests cover both lists and
    check that a real `node` exiting with the code runs once.
- **No other path retries through `util.run`.** The other retries are not new and are not in `util.run`:
  - `attest.mjs` `retrying` around file system calls;
  - `worktree.mjs` `rmSync` with `maxRetries`;
  - the builder's own attempt loop.

  None repeats a repository command.
- **Residual (info).** git can run repository-controlled code, such as hooks, an alias defined with `!` in a
  worktree's config, or filters. For a retry to repeat that code, git itself would have to exit with 0xC0000142
  and print nothing after running it, which git does not do for a failing hook or filter. A gate test command of
  the form `git <alias>` would be retried. That command is the operator's choice.

## Entry-point move

- The block moved to the end of the file (cli.mjs:1104-1126) is byte-for-byte the removed one. It has the same
  `parseCommandLine` call, `home`, `fromConnection`, the `UsageError` → 2 and other → 1 mapping, `redactText`, and
  `process.exit`.
- `invokedDirectly` is a hoisted function declaration with unchanged logic.
- It is the only top-level statement in the file. Every other top-level line is an import or a declaration, and
  there is no `unhandledRejection` or `uncaughtException` handler anywhere in `ops`.
- So the only change in order is that every top-level binding is now initialised before a handler runs. That is
  the purpose of the move. A pending schedule promise still ends at `process.exit`, as before.
- **Related order change.** `assertRecordIsFor` now also runs at the start of `runCommand` (:348). A run id that
  belongs to another chore now fails before `checkBaseline`, `checkAnchor` and the origin check, instead of inside
  `runOne`. The exit code and message are unchanged: a plain `Error`, so 1 and `run aborted: …`. The tests in
  cli.test.mjs:202 and cli-advisor.test.mjs:117 still match. The check in `runOne` (:1000) remains.

## Anything the changes introduced (one pass)

- **Wrong repository.** None found.
  - Every anchor is `<home>/.nightshift/connect-anchor.json`: in `checkAnchor`, in `connect accept` (where `repo`
    is `home` because `repoIsName`), and in `connect github`.
  - The anchor check does not affect `repo`, `runsDir` or the origin check.
- **Weakened protection.** None. The baseline, `verify()`, the D1, D2 and D3 checks and the origin check are
  unchanged or stricter.
- **Fail-open.**
  - A deleted anchor leads to trust on first use, as described above. It is no worse than before.
  - The `writeAnchor` race described above.
  - Nothing else turns an error into a pass. `checkAnchor` throws on every non-ENOENT problem.
- **A test that depends on the checkout's real anchor (low).**
  - The two `--publish` tests run the real `ops/cli.mjs` as a child (cli.test.mjs:248, :268), so `home` is this
    checkout. `schedule` reaches `checkAnchor(home)`.
  - The test suite therefore creates and compares the real `.nightshift/connect-anchor.json`. It exists now,
    with `{connection: "absent", config: <sha of ops/nightshift.config.json>}`, written at 04:50 on 2026-12-19,
    two minutes before the commit. So the first use was taken by `npm test`, not by the operator.
  - This cannot mask a failure. Both tests assert exit 0 and the exact publish-refusal line, so a refusal fails
    them loudly.
  - It is brittle, though. Any commit or pull that changes the tracked `ops/nightshift.config.json` makes those
    two tests fail on this machine until someone runs `connect accept`. It also means `npm test` silently
    re-creates a deleted anchor from whatever files are present.
  - Fix: run those two tests through a harness copy with its own home, as the new TDZ test does
    (cli.test.mjs:285-322), or give the CLI a test-only home override.
- **Other tests.** The new tests in connect-session.test.mjs use temporary homes. The TDZ test copies the harness
  and removes the junction before the temporary home. None of them touches the real anchor.

## Residual: what a hostile writer with file system access can still do

The commit's own `LIMITS` text says this honestly: these checks detect accidental or naive edits, not a hostile
writer. A process running as the operator, such as a gate test command, an install command or a build child, can:

- rewrite `connection.json` or the config and write a matching anchor (two sha256 values). The next run trusts
  it, with no output;
- do the same with `connect accept --yes`, or with `connect github` using the stored token;
- delete the anchor, which leads to trust on first use with one stdout line;
- remove `connect_file_changed` lines from logs under `runs/`, so the report shows nothing;
- read `.env.local` and the GitHub token directly.

Only a protection outside the operator's own write access would change this, for example a read-only anchor
location, a separate user for test children, or a signature with a key the children cannot read.

## Defects, most severe first

1. **Low.** `npm test` creates and depends on the real checkout's anchor, through the `--publish` tests
   (cli.test.mjs:248, :268). They can fail loudly after a config change, and they take first use for the
   operator. This cannot mask a failure.
2. **Low.** A deleted anchor leads to silent trust on first use (cli.mjs:307-318). It is no worse than before.
   Refuse it when `runsDir` already holds baselines, and log `connect_anchor_created`.
3. **Low.** `writeAnchor` without `replace` can still overwrite in a race (cli.mjs:290-291). Use `linkSync`.
4. **Low or info.** `connect github` re-anchors the config with no confirmation, and with a stored token it can
   run without a human (cli.mjs:719-727, :781-785). `connect accept --yes` is reachable from any child. Neither
   gives a hostile writer more than it already has.
5. **Info.**
   - A second file changed between schedule cycles is not named in the session log (cli.mjs:445).
   - `strippedEnv` leaves temporary directories behind on each origin check.
   - An anchor is created even when the run is then refused for a malformed or wrong-origin connection.
   - A gate test command of the form `git …` would be retried.

VERDICT: SAFE TO MERGE
