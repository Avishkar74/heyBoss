# Review: ops/harness attest, gate, worktree, builder, env (+ util)

This was a read-only review. No source or test file was changed. I compared each module with `.spec/harness/<same name>` and read the callers in `ops/harness/loop.mjs`, `ops/cli.mjs`, `ops/harness/sonar.mjs` and `ops/harness/chore.mjs`. I ran `node --test ops/test/{attest,worktree,builder,env}.test.mjs`: 19 pass, 0 fail. No `ops/test` file tests `runGate` directly. Gate behaviour is covered only through `loop.test.mjs`.

Logically, all five modules match `.spec` almost line for line. The only behavioural difference is in `util.run`: the ops version settles as soon as the timeout fires (`util.mjs:87-91`), where the spec waited for `close`. So every defect below is inherited from the reference, not introduced by the weaker model.

| Module | Verdict |
|---|---|
| attest.mjs | **NEEDS REGENERATION** |
| gate.mjs | **NEEDS REGENERATION** (the fail-closed core is correct; the scope check and stage-status normalisation are not) |
| worktree.mjs | **NEEDS REGENERATION** |
| builder.mjs | **CORRECT AS WRITTEN** (it relies on a `util.run` fix for killing the process tree) |
| env.mjs | **CORRECT AS WRITTEN** (low-severity notes only) |
| util.mjs | needs a fix (process-tree kill) |

---

## GATE (`gate.mjs`, plus `sonar.mjs` and `chore.mjs:pathMatches`)

### Mandatory checks

| # | Check | Answer | Evidence |
|---|---|---|---|
| 1 | Fails closed when static analysis is unavailable | **Yes** | `gate.mjs:90-92`: any status other than `passed`/`failed` becomes `unavailable`. `gate.mjs:113`: `pass` requires every stage to be `passed`. `sonar.mjs:103-109`: `createMissingSonar` always returns unavailable. Test: `loop.test.mjs:80-85`. |
| 2 | Fails on "Not computed" or an unknown status | **Yes** | `sonar.mjs:19-21` treats any gate status other than OK or ERROR as a failure. `sonar.mjs:25-28` treats `NO_VALUE` as a failure. A condition status outside `OK` falls into `notOk` (`sonar.mjs:36-40`). `gate.mjs:90-91` maps any adapter status it does not recognise to unavailable. |
| 3 | Fails on an empty condition list | **Yes, but only in the SonarCloud adapter** | `sonar.mjs:22-24`. The gate itself accepts `{status:"passed"}` from any analyser without inspecting conditions (`gate.mjs:90`). |
| 4 | Fails when a measure or condition value is missing or non-numeric | **NO** | `sonar.mjs:36-38` passes when `gateStatus === "OK"` and every condition has `status === "OK"`. `actualValue` and `errorThreshold` are never read except for display (`sonar.mjs:5-6`). A condition `{metricKey:"new_coverage", status:"OK"}` with no `actualValue`, or with `actualValue:"abc"`, passes. Only the literal `NO_VALUE` status is caught (`sonar.mjs:25`). |
| 5 | An analyser exception is never a pass and is recorded with its reason | **Mostly** | `gate.mjs:85-89` catches the error and records `analyser threw: ${error.message}`. Two gaps: (a) `throw undefined` or `throw null` makes `error.message` throw inside the catch block (`gate.mjs:88`); (b) if `analyze()` resolves to `null` or `undefined`, `result.status` throws (`gate.mjs:91`). In both cases `runGate` rejects, and `loop.mjs:110-118` turns that into `reject`. So the run is never a pass, but there is no `static-analysis` stage and no reason is recorded. |
| 6 | A stage that throws fails the run | **Yes, via the loop** | Throws from `changedFiles`, `allowedPaths`, `run` or a malformed result propagate out of `runGate`. `loop.mjs:184` runs the gate inside `judge()`, and `loop.mjs:110-118` catches that and calls `reject("error: …")`. A throw from `chore.check` becomes a failed stage (`gate.mjs:100-104`). |
| 7 | The first red stage stops later stages, and chore checks never run after one | **Yes** | Scope red: setup and tests skipped (`gate.mjs:51-52`). Setup red: tests skipped (`64-65`). Analysis skipped unless everything so far passed (`81-82`). Chore checks likewise (`96-97`). **Defect:** a chore check counts as passed on any *truthy* `ok` (`gate.mjs:109`, `check.ok ? "passed"`). An `ok` of `"false"`, `1` or `{}` passes. |
| 8 | Scope check rejects protected paths and tests, including renames, deletions, symlinks, case tricks and traversal | **NO** | See the defects below. |

Detail for check 8:
- **Renames and deletions: OK.** `--no-renames` (`worktree.mjs:36`) splits a rename into `D old` and `A new`, and both paths are checked (`gate.mjs:35-36`).
- **Traversal inside git: OK.** Git paths are repository-relative and normalised.
- **Symlinks: not rejected.** File mode is never inspected. A symlink at an allowed path, such as `docs/x.md -> ../ops/nightshift.config.json` or `-> /etc/passwd`, passes scope, can be committed and accepted. The same applies to gitlinks (mode 160000), which appear when a nested `.git` directory is added.
- **Case: comparison is case-sensitive.** `chore.mjs:56-61` uses `startsWith` and `===`. On a case-sensitive filesystem, `Test/x.test.js` or `.GitHub/workflows/x.yml` does not match `test/` or `.github/`.
- **Quoted paths.** `git diff --name-status` without `-z` C-quotes non-ASCII and special-character paths (`"test/\303\251.js"`, `worktree.mjs:34-45`). A quoted path never matches `protectedPaths`. Today it still fails closed, because it also fails the allow-list, but it is reported under the wrong reason. It fails open for any chore whose allow-list pattern matches a leading `"`.
- **Writes outside the worktree are invisible.** The worktree is `repo/.nightshift/wt/<id>` (`worktree.mjs:24`). The builder can write `../../../src/x.js` into the main checkout, or into `repo/.git/hooks` and `.git/config`, and the scope check (which only diffs the worktree, `gate.mjs:31`) never sees it. The only protection is Tirion's own sandbox.
- **Ignored files are invisible.** `git add -A` (`worktree.mjs:33`) skips `.gitignore`d paths, so ignored files the builder writes (for example `.env` or test fixtures) are not judged.
- **Tests outside `test/` are not protected.** Only `test/` is protected (`ops/nightshift.config.json:15-24`). `package.json` (the `scripts.test` the gate runs) is not protected. The dependency chore catches a change to scripts (`dependency-watch/index.mjs:76`), but that is per-chore, not part of the gate.

### Gate defects

| Severity | Line | Defect |
|---|---|---|
| High | `gate.mjs:35-36`, `chore.mjs:56-61`, `worktree.mjs:34-45` | Scope uses quoted, case-sensitive paths and ignores file mode, so symlinks and gitlinks are accepted. |
| High | `sonar.mjs:36-38` | Missing or non-numeric `actualValue` passes (check 4). |
| Medium | `gate.mjs:109` | A truthy, non-boolean `ok` passes a chore check. |
| Medium | `gate.mjs:31` (design) | Writes outside the worktree and to ignored files are not observed. |
| Low | `gate.mjs:88`, `gate.mjs:90-91` | A non-Error throw, or a null analyser result, throws instead of recording `unavailable` with a reason. |
| Low | `gate.mjs:90` | Empty conditions are enforced only by the SonarCloud adapter. Any other analyser returning `passed` is trusted. |

**A regeneration prompt must name:**
1. List changed files with `git diff --cached --name-status --no-renames -z` together with `--raw` (or `ls-files -s`) so the scope check sees unquoted paths and file modes.
2. Reject mode `120000` (symlink) and `160000` (gitlink) entries.
3. Compare paths against `protectedPaths` case-insensitively, after NFC normalisation and backslash-to-slash.
4. Reject any path containing `..` or `"`, or starting with `/`.
5. After the builder runs, run `git status --porcelain --ignored -z` and fail scope if any ignored path changed. Also fail scope if the main checkout's `git status` changed, which detects writes outside the worktree.
6. Treat a chore check as passed only when `ok === true`.
7. Wrap the analyser call and the normalisation of its result in one try, using ``String(error?.message ?? error)``. A non-object result becomes `unavailable` with a reason.
8. In the gate itself, require a passed analysis to carry a non-empty `conditions` array in which every `actualValue` is numeric (`Number.isFinite(Number(v))` and `v !== ""`).
9. Add a direct `ops/test/gate.test.mjs` covering each case above.

---

## ATTESTATION (`attest.mjs`)

| # | Check | Answer | Evidence |
|---|---|---|---|
| 1 | Hash covers content plus the previous hash and every field | **Yes, with a caveat** | `attest.mjs:8-12` hashes everything except `hash`. `prev` is inside the hashed object (`:51`). `canonical` sorts keys and drops `undefined`, matching `JSON.stringify` (`util.mjs:10-21`). **Defect:** `{ seq, ts, prev, ...fields }` (`:51`) lets a caller's `fields.seq`, `fields.prev` or `fields.ts` override the chain values. The entry is then written without a re-check, which permanently breaks the chain. A value with `toJSON` (a Date) canonicalises as `{}` but is stored as a string, which also self-breaks. The hash is unkeyed: anyone who can write the file can rewrite it and recompute every hash, so the chain is evidence against naive edits only. |
| 2 | verifyChain fails on a modified, deleted or reordered entry, a wrong seq, a broken or missing prev, malformed JSON, or a truncated file | **Partly** | Modified: `:36`. Deleted or reordered: `:34-35`. Wrong seq: `:34`. Missing or broken prev: `:35` (`undefined !== head`). Malformed JSON: `:18` throws and `:24-28` returns `ok:false`. Mid-line truncation: JSON parse fails. **Not detected:** truncation at an entry boundary (dropping the last N entries) and deletion of the whole file. Both verify `ok:true` (`:16`, `:39`), because the head and length are never anchored outside the file. **Throws instead of returning:** a line that is valid JSON but not an object (`null`, `1`) makes `entry.seq` throw at `:34`, outside the try. |
| 3 | Appending twice for one run id is impossible, including under two concurrent appends | **NO** | `appendAttestation` never looks at `runId`. The loop's `findEntry() ?? appendAttestation(...)` (`loop.mjs:216-219`) is check-then-act. Within `appendAttestation`, verification (`:44`) and `appendFileSync` (`:55`) are not atomic and there is no lock. Two processes with the same `--run-id`, or a `resume` racing a live run, both see length *n* and both write `seq:n`. That produces a duplicate attestation for the run and a permanently broken chain. `verifyChain` does not reject duplicate `runId`s either. Two concurrent appends for *different* runs corrupt the chain the same way. |
| 4 | First prev is a fixed genesis and an empty file verifies as length 0 only | **Yes, but too permissive** | `GENESIS = "0"×64` (`:5`, `:30`). An empty file gives `[]` and `{ok:true,length:0}` (`ops/test/attest.test.mjs:11-14`). An *absent* file, and a file of blank lines (`:18` filters them), also verify as length 0, so deleting the log is undetectable. |

| Severity | Line | Defect |
|---|---|---|
| High | `:43-56`, `loop.mjs:216-219` | No lock and no uniqueness check on `runId`. Concurrent or duplicate appends are possible. |
| High | `:16`, `:39` | Tail truncation and file deletion verify OK. |
| Medium | `:51` | `fields` can override `seq`, `prev` and `ts`. |
| Low | `:34` | A non-object JSON line throws instead of returning `ok:false`. |
| Low | `:51-52` | Non-JSON-stable field values (Date, NaN) produce an entry that cannot be verified later. |

**A regeneration prompt must name:**
1. Take an exclusive lock (`fs.openSync(file + ".lock", "wx")`, with stale-lock handling) around verify, the duplicate check and the append.
2. Inside the lock, reject the append with `code: "duplicate_run"` when any entry already has the same `runId`, and have `verifyChain` fail on duplicate `runId`s.
3. Build entries as `{ ...fields, seq, ts, prev }` and reject the reserved keys `seq`, `ts`, `prev` and `hash` in `fields`.
4. Round-trip `fields` through `JSON.parse(JSON.stringify())` before hashing.
5. Write with `fs.openSync(file, "a")`, then `writeSync` and `fsyncSync`.
6. Keep a head anchor (`file + ".head"` holding `{length, head}`, written atomically), or have the run record keep it. `verifyChain` fails when the file is shorter than the anchor, or absent while the anchor exists.
7. Inside the try, validate that each parsed line is a plain object with a numeric `seq` and 64-hex `prev` and `hash`.
8. Add tests for reorder, truncation, deletion, a non-object line, a duplicate runId and two concurrent appends (two `child_process.fork` calls).

---

## WORKTREE (`worktree.mjs`)

| Topic | Finding | Evidence |
|---|---|---|
| Path or branch injection | `createWorktree` does no validation. `path.join(repo,".nightshift","wt",runId)` (`:24`) escapes the repository for `runId="../../x"`. `fs.mkdirSync(path.dirname(dirPath))` (`:26`) runs *before* git rejects the invalid branch, so directories are created outside the repository. `baseRef` goes to `rev-parse` without `--verify --end-of-options` (`:23`). The only guard is the CLI's `SAFE_ID` (`cli.mjs:36`, `:59`, `:65`). `loop.mjs:130-136` and the module itself trust their caller. | `:22-29` |
| Branch deletion | `discard` runs `branch -D wt.branch` with whatever branch it is given (`:67`). On resume, `wt` comes from the run record on disk (`loop.mjs:130`), so a tampered record holding `branch:"main"` deletes `main`. | `:65-69` |
| Cleanup of a discarded worktree | Every step is `gitQuiet` (`:17-19`) and nothing checks the result. If `worktree remove --force` fails (a Windows file lock held by an orphaned child, a *locked* worktree that needs `-f -f`, or a leftover directory that is not a registered worktree, as in `loop.mjs:131-133`), the directory stays. `branch -D` then also fails, because the branch is still checked out, and `discard` reports nothing. The next `createWorktree` for that id fails on the non-empty directory. There is no `fs.rmSync` fallback and no check afterwards. | `:65-75` |
| Git hooks and config run on builder input | `commitAll` runs `git commit` without `--no-verify` or `core.hooksPath` (`:54-62`). Hooks in the shared `repo/.git/hooks`, or a repository-tracked hooksPath such as `.husky/` that the builder can edit inside the worktree, execute in the harness *before* the gate (`loop.mjs:168-173`). None of the git calls neutralise `core.fsmonitor`, which a written `.git/config` could set to run commands on every `git add` or `git diff`. | `:8-14`, `:54-62` |
| Path quoting | `diff --name-status` without `-z` (`:34-45`); see gate check 8. | |

| Severity | Line | Defect |
|---|---|---|
| High | `:54-62`, `:8-14` | Hooks and fsmonitor can run while the harness handles untrusted worktree content. |
| Medium | `:22-29` | No validation of `runId` or `baseRef`, and `mkdir` runs before validation. |
| Medium | `:65-69` | `discard` deletes any branch it is given and never confirms the cleanup. |
| Low | `:34-45` | Quoted, non-`-z` parsing. |

**A regeneration prompt must name:**
1. Validate `runId` against `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, with no `..` and no `.lock` suffix, and check `git check-ref-format --branch nightshift/<id>` before any `mkdir`.
2. Assert that the resolved worktree path stays inside `repo/.nightshift/wt/`.
3. Resolve the base with `rev-parse --verify --end-of-options <ref>^{commit}`.
4. Prefix every git call with `-c core.hooksPath=<empty dir> -c core.fsmonitor=false -c core.quotePath=false`, and add `--no-verify` to `commit`.
5. Use `-z` parsing.
6. `discard` and `keepBranch` refuse any branch not matching `^nightshift/` and any path outside `.nightshift/wt/`. They run `worktree remove --force --force`, then `fs.rmSync(path,{recursive:true,force:true})` and `worktree prune`, then `branch -D`, and finally return `{removed, branchDeleted}` after checking with `fs.existsSync` and `git branch --list`.
7. Add tests for path traversal, a leftover directory that is not a registered worktree, and a hook that must not run.

---

## BUILDER (`builder.mjs`): CORRECT AS WRITTEN

| Check | Answer | Evidence |
|---|---|---|
| Tirion's exit code or output can never mark a change accepted | **Yes** | `build()` only returns `{ok, attempts}` (`builder.mjs:39-42`). The loop uses `ok` *only to reject* (`loop.mjs:157`). Acceptance needs `gate.pass` (`loop.mjs:186`) and `review.approve` (`loop.mjs:204-205`). No gate stage reads builder output (`gate.mjs:18-19`). |
| Failure detection | Exit code, timeout, or an `^error:` line (`:36`). A missing or undefined `code` counts as a failure (`undefined !== 0`). Tests: `builder.test.mjs:22-40`. | |
| Injection | Arguments go in an argv array with `shell:false` (`util.mjs:69`), so there is no shell injection. | |
| Environment | `strippedEnv` plus the two provider variables only (`:9-14`, `:28`). Test: `builder.test.mjs:42-51`. | |
| Timeout and tree kill | **Defect in util.mjs, not builder.mjs.** `child.kill("SIGKILL")` (`util.mjs:89`) kills only the direct child. On Windows, grandchildren (Tirion's shells, `npm test` workers) survive and can keep editing the worktree while attempt 2, the commit and the gate run. | |
| Low | `:32-40` | Attempt 2 runs on attempt 1's dirty worktree. This cannot cause acceptance, because the gate judges the full diff. |

**util.mjs regeneration must name:** spawn with `detached: true` on POSIX and kill the process group with `process.kill(-pid, "SIGKILL")`. On Windows, run `taskkill /PID <pid> /T /F` (or use a Job Object). Do this both on timeout and when the parent exits, and add a test where a grandchild outlives a timeout.

---

## ENV (`env.mjs`): CORRECT AS WRITTEN

| Check | Answer | Evidence |
|---|---|---|
| No secret-looking variable leaks | **Yes** | Only the 21 fixed names in `ALLOW` can pass (`:6-11`), compared case-insensitively (`:17`). None of them is a credential name, and `SECRET_NAME` is a second filter (`:14`). `extra` is the only unfiltered input (`:32`, `:50`), and the builder only puts the provider and model in it. `droppedNames` shares the same predicate (`:54-56`). Tests: `env.test.mjs:17-51`. npm is pointed at empty config files with scripts off (`:40-49`). |
| Low | `:21-28` | A new temp directory is created on every call and never removed. |
| Note | `:8-9` | `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` pass through, so a child can still *find* on-disk credentials (`~/.npmrc`, `gh`'s `hosts.yml`, `.git-credentials`, Tirion's own store). Removing environment variables does not confine the filesystem, so this needs a sandbox rather than an `env.mjs` change. |

---

## Assumptions
- I treated `sonar.mjs` and `chore.mjs:pathMatches` as part of the gate, because gate checks 2, 3, 4 and 8 are implemented there.
- Severities assume the builder is an untrusted LLM, and that Tirion's own sandbox may not be the only barrier.
