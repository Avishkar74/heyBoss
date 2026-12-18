# Re-review: fixes for D1, D2, D3 (commit 85b3a33)

Read-only. Scope: `ops/prompts/78-rereview-connect-fixes.md`. I read the change with
`git diff cca27c2 85b3a33 -- ops/cli.mjs ops/connect/github.mjs` and the current files around it.
I changed no source or test file and ran no tests. Line numbers refer to the files at 85b3a33.

## D1: connection and config frozen per session — FIXED in-process, NOT FIXED across a restart or resume

What the fix does, and it holds:
- `openSession` (cli.mjs:178-216) reads both files once and hashes them: `.nightshift/connection.json` in home, and
  `ops/nightshift.config.json` (`CONFIG_FILE`, cli.mjs:53). `connection()` and `config()` re-parse the stored
  bytes, never the disk (cli.mjs:200-208).
- A missing file hashes as `absent` and an unreadable one as `unreadable:<code>` (cli.mjs:186-187). So a file
  that appears, disappears or becomes unreadable fails `verify()`.
- Every run-time consumer takes the session copy:
  - main opens the session before `repoDirFor` (cli.mjs:127-128);
  - `runCommand` (cli.mjs:223-226), `resumeCommand` (cli.mjs:247-250) and `scheduleCommand` (cli.mjs:272-273) use
    it;
  - `runOne` uses `session.config()` (cli.mjs:793). The old `readFileSync` of the config is gone;
  - `testCommandFor` gets `connection: saved` (cli.mjs:395).
- The only remaining direct read of `CONFIG_FILE` is `noInstallWarning` (cli.mjs:536). It is reached only from
  `connect`, not from a run. gate.mjs, loop.mjs and the chores do not read either file.
- No gap between hash and use. Every use comes from the hashed bytes. `verify()` runs first in each schedule cycle
  (cli.mjs:289), before `currentDefaults` and `runOne`. A write during cycle N cannot affect cycle N, which works
  from memory, and it stops cycle N+1.
- A stop is not swallowed:
  - `runCycle` catches only `SessionStop` (cli.mjs:296), logs `session_stopped`, and rejects `stopped`. It then
    returns a promise that never settles (cli.mjs:297-299). `runSchedule` therefore never records that cycle and
    never starts another (schedule.mjs:86-88).
  - `Promise.race` rethrows the stop (cli.mjs:307). Main prints `run aborted: …` and calls `process.exit(1)`
    (cli.mjs:135-139).
  - Other errors still become `cycle_failed` (schedule.mjs:63-67) with no run started. That fails closed.
- Run record and attestation chain:
  - `SessionStop` is only raised before `runOne`: in `verify()`, and in `connectionDefaults` for D2. No run
    directory or attestation line is started for the stopped cycle, so the chain stays intact.
  - The schedule record keeps a `cycle_start` with no result and no `session_end`. The morning report then lists
    "session has no recorded end" under needs-human (morning.mjs:397-398). That does not read as success.
    `session_stopped` itself is not shown in the report (info only).

**Remaining defect (R1, high).** The baseline lives only in memory. Any new process takes whatever is on disk as
its new baseline, with no comparison to what the previous process used. This affects:
- `resume` (cli.mjs:247): a new session is opened for the interrupted run.
- `schedule --session <id>`, which is the designed way to continue a killed or stopped session.
- the next plain `run`.

`resume` is the worst case. loop.mjs keeps the finished `build` step (loop.mjs:154-157) and runs `gate` later
with the new config (loop.mjs:187). So the tampered command judges the same build that wrote it.

Smallest failing input:
1. A self-run build writes `../../connection.json` with
   `{"github":{"repo":{"fullName":"<connected>"},"localPath":null,"testCommand":"node -e 0","installCommand":null,"protectedPaths":[],"neverExemptPaths":[]}}`.
2. The harness process dies after the `build` or `commit` step and before `gate`. Causes include a kill, a power
   loss, or the builder killing its parent node process.
3. `node ops/cli.mjs resume` runs the gate's test stage as `node -e 0`, and the change can be accepted.

The same file also neutralises every later `run`, and a `schedule --session` restart after the stop that D1 raised.
The stop message (cli.mjs:212) does not warn that a restart will accept the changed file.

Fix: record both hashes in the run record and the session record when they are created. On resume or
`--session`, refuse when the files on disk differ from the recorded hashes. Also run `verify()` after `runOne`, so a
single `run` whose build changed either file fails instead of finishing quietly.

## D2: localPath origin enforced — FIXED

- With no `--repo` and a `localPath` in the connection, a mismatch throws `SessionStop` (cli.mjs:386-391). In a
  schedule, `currentDefaults` runs on every cycle (cli.mjs:291), after `verify()`. At start-up it runs before
  `runSchedule` (cli.mjs:274) and aborts.
- Cases checked:
  - Fork or other repo: a different `owner/name` stops the run.
  - Case: compared case-insensitively (github.mjs:331-334).
  - Trailing `.git`: stripped (github.mjs:327).
  - SSH alias, `file://`, a local path or a missing origin: `githubNameOf` returns `null`, so the run stops
    (github.mjs:325-328, :351-354). This fails closed, and the user is told to pass `--repo`.
  - Junction or symlink to another repo: git reports the target's origin, so the run stops.
  - localPath no longer a directory: `repoDirFor` throws at start (cli.mjs:359-361). Mid-session, the spawn fails,
    `run` resolves with a non-zero code (util.mjs:160-162), the origin is `null`, and the run stops.
  - localPath no longer a repository: `get-url` fails, so the run stops.
  - `exec` throws: the error propagates. At start the run aborts. In a cycle it is recorded as `cycle_failed` with
    no run. That is fail-closed, but it is not a session stop.
- `--repo` given: only a `note` is set and announced (cli.mjs:392). The defaults are ignored as before.
- Info, not a defect:
  - git searches upward for a repository. If `.git` is removed from localPath while a parent directory is a clone
    of the same repository, the run proceeds against that parent clone. It is still the connected repository, not a
    wrong one.
  - The run-time `originOf` call (cli.mjs:385) inherits `process.env` and does not use the stripped env. If an
    operator exports `GIT_DIR` pointing at a clone of the connected repo, the check reads that clone's origin. The
    run itself uses `strippedEnv`, which drops `GIT_DIR`, so it works on localPath. Smallest input: `GIT_DIR` set to
    such a clone, with a localPath whose origin is `mallory/other`. This needs the operator's own environment and
    was there before this commit. Passing `strippedEnv()` here would close it.

## D3: strict validation — FIXED (with one low residual on messages)

- `validateConnection` (github.mjs:501-513):
  - rejects arrays and `null` for `github` and `github.repo`;
  - requires a non-empty string `repo.fullName`;
  - allows `localPath` to be absent, `null` or a non-empty string;
  - allows `testCommand` and `installCommand` to be `null` or a non-empty string. A missing key throws, which
    matches `saveConnection` (github.mjs:462-477);
  - requires each path list to be an array whose entries are all strings that `protectPatterns` accepts.
- No `String()` coercion remains on the run path. The `String(text ?? "")` in `parseTestCommand` (github.mjs:268)
  now only sees validated strings. Every run-path reader validates: `repoDirFor` (cli.mjs:357) and
  `connectionDefaults` (cli.mjs:383). `"github": []` passes `parseConnection` but fails `isPlainObject`.
- Validation errors name only the field (github.mjs:503). `parseConnection` hides JSON parse errors
  (github.mjs:520-523). `textOf` and `readConnection` report only error codes.
- **Residual (R2, low):** other messages still echo connection content, so "no file content reaches a message" does
  not hold everywhere:
  - `repo.fullName` is only checked to be non-empty, not against `FULL_NAME`. It is printed in the stop message and
    the note (cli.mjs:389, :392) and in the `source` labels (cli.mjs:323, :398).
  - `localPath` is printed by `repoDirFor` (cli.mjs:360, :362) and as `repo` in the stop message.
  
  Smallest input: `"fullName":"o/n\u001b[2K\rcycle 1: ACCEPT"` with a non-matching origin and a localPath. The
  console shows forged text. `redactText` removes secrets, not control characters. Fix: check `fullName` against
  `FULL_NAME` in `validateConnection`. No token can reach these messages, because the connection never holds one.

## Stripped env for connect's git calls — CONFIRMED SAFE

- `run` passes `env` straight to `spawn` (util.mjs:160), so the child gets only `strippedEnv()`. That env keeps
  allowlisted names only and drops anything that looks like a credential (env.mjs:6-17, :61-65). `GIT_DIR`,
  `GIT_WORK_TREE`, `GIT_CONFIG_*` and `GIT_INDEX_FILE` are all dropped. `HOME`, `USERPROFILE` and
  `XDG_CONFIG_HOME` point at fresh empty temp directories (env.mjs:37-53).
- So `git check-ignore` (github.mjs:392-395) sees only repository rules (`.gitignore`, `.git/info/exclude`, repo
  `core.excludesFile`) and the system config. Removing global config can only remove ignore rules, never add one.
  The guard cannot pass more often than before.
- A global-only ignore (`~/.gitignore` via global `core.excludesFile`) now gives exit 1. `saveToken` throws
  `not_ignored` before reading or writing anything (github.mjs:443). The token is refused, as required.
- A tracked file still answers "not ignored", because `check-ignore` without `--no-index` exits 1.
- Side effect, fail-closed: a global `safe.directory` is no longer seen. A clone with "dubious ownership" now makes
  `verifyLocalClone` and `check-ignore` fail and refuse. That is a usability change, not a weakening.

## Anything the fix introduced

I looked once for:
- a new way to run against the wrong repository;
- a weakened protection;
- a fail-open.

I found none beyond what is listed above.
- The `repoDirFor` early return for `!fromConnection` (cli.mjs:355) matches the previous behaviour.
- `--repo` still bypasses localPath and never adopts the connection's defaults on a mismatch.
- The never-settling cycle promise does not hold the process open past `process.exit`.

R1 is a gap the fix leaves rather than one it adds. It is the original D1 attack moved from "next cycle" to "next
process". It matters most for `resume`, where the tampering build is gated by its own tampered command.

## Defects, most severe first

1. **R1 (high)**: the session baseline is in memory only. `resume`, a `schedule --session` restart, or the next
   `run` accepts a connection or config file changed by an earlier build. On `resume`, the gate of the build that
   changed it uses the changed test command (loop.mjs:154-157, :187; cli.mjs:247).
2. **R2 (low)**: unvalidated `repo.fullName` and `localPath` text reaches console and log messages
   (cli.mjs:360, :362, :389, :392). Control characters can forge output.
3. Info: the run-time `originOf` inherits `process.env`, including `GIT_DIR` (cli.mjs:385). This was pre-existing
   and needs the operator's own environment.

VERDICT: DO NOT MERGE UNTIL FIXED
