# Setup wizard re-review

Scope: `git diff 563462b HEAD -- ops/setup ops/report ops/connect ops/cli.mjs ops/doctor`, and `ops/test/setup*.test.mjs` (`setup-fixes.test.mjs` is new).
This was a read-only review. No source or test file was changed and no tests were run. I didn't read `.env.local`, `.omega/store.key` or any credential file. Line numbers are for HEAD `817776e`.

## The 8 defects from the first review

| # | Defect | Status | Where it is fixed | Would the test fail without the fix? |
|---|---|---|---|---|
| 1 | The GitHub group writes before the checks and never rolls back | **FIXED**, with a residual (N1) | `wizard.mjs:194-251` runs `connectGroup` inside `hold` with a journal. `cli.mjs` adds the `beforeWrite`/`onIssued`/`onWrite` hooks (`signIn` ~819-825; `connectGitHub` 717-743; `fileState` 760-763). `reportInterrupt` (`wizard.mjs:567-577`) now says what was actually restored. | Yes. In `setup-fixes.test.mjs:117-133`, the Ctrl-C-at-repo-prompt test checks that the token was on disk at the prompt, then checks byte-exact `.env.local`, that no connection file is left, and that the "nothing was saved" text is absent. The post-check test (135-144) and the issued-then-discarded test (146-153) also fail on the old code. The anchor-file restore is not tested. |
| 2 | `--from-env` secrets reach `tirion`/`omega` | **FIXED** for every doctor check. One path the wizard uses outside the doctor still leaks (N2). | `wizard.mjs:148-154`, and `wizard.mjs:159` passes `withoutSetupNames(env)` on every `check`, including `summarize`. | Yes (`setup-fixes.test.mjs:157-175`). `engines.mjs:77,114` passes `ctx.processEnv` (= `deps.env`), so on the old code the recorded env holds `NIGHTSHIFT_SETUP_SLACK_TOKEN`. If env were not passed at all, `Object.keys(undefined)` would throw, so the test can't pass vacuously. |
| 3 | Rollback erases others' edits; no lock | **FIXED**, with caveats (N3, N4, N6) | `lock.mjs` (taken at `wizard.mjs:583`, released in `finally` at 596). `journal.mjs:36-58` restores only a file that still holds exactly what the wizard wrote, and otherwise reports "changed by someone else". | Yes. `setup-fixes.test.mjs:179-197` (second run refused), 199-208 (stale-lock rules) and 231-243 (an edit during the post-check is kept) all fail on the old code. There is no test for a failure inside rollback (`could NOT restore`), or for the `foreign` flag. |
| 4 | Non-ASCII values corrupted | **FIXED** | `envfile.mjs:39`: `UNSAFE = /[^\x21-\x7e]\|["'#=]/`. | Yes. In `setup-secrets.test.mjs`, "refuses every character outside printable ASCII" uses `ab\u00e9` and `ab\u20ac`, which the old rule accepted. |
| 5 | Google store written before it is judged | **FIXED as designed, PARTLY by the strict reading** (N5) | `google.mjs:135-142` (`memoryStore`). `signIn` writes only to `pending` (290). The real `store.put` comes at 306, after the in-memory live check (299) passes. The revoke hint is at 251-252 and 334. | Yes. On the old code the real store had 1 record during the live check, so `setup-google.test.mjs:324-336` fails, and 338-346 fails because `put` would be called. **But the title of 324-336, "not written until both live checks pass", is false.** It only samples while `.env.local` lacks the secret, which is the first check. The real store *is* written before the second, from-disk check (306 vs 321). |
| 6 | Echo-off prompt rough edges | **PARTLY** | Fixed: split escape (`prompt.mjs:24-41`), trailing newline in a paste (`withoutLineEnd`, 16-20 and 34-37), Ctrl-D only on an empty line (~61-64), raw mode restored when `write` throws (`setRawMode` and `write` now inside `try`, ~87-90), and SIGINT around `save()` (`hold` at `wizard.mjs:468`, plus `unlessInterrupted` at 422). **Not fixed:** type-ahead between prompts. Raw mode is off while a network check runs, so the terminal echoes that text and the next prompt consumes it. | Yes for the fixed items (`setup-fixes.test.mjs:272-295` and 297-308). Because `signals` is an injected EventEmitter with no listener on the old code, the old code would return 0, not 130. Type-ahead has no test. |
| 7 | Loopback hardening | **FIXED** | `google.mjs:43-47` (`timingSafeEqual` after a length check), 66 (`Host` must equal `127.0.0.1:<localPort>` before the query is read), and 40-41 and 55-63 (the wait ends after 10 rejected requests; at most 3 `[refused]` lines). | Yes (`setup-google.test.mjs:364-376`, 378-386 and 388-401). The spy counts calls to `crypto.timingSafeEqual` on the same default-import object that `google.mjs` uses, so `!==` would give 0 calls. |
| 8 | File-replacement side effects | **PARTLY** | Symlinks are refused (`envfile.mjs:79-90`, called at 98, so it also covers the journal restore and `saveConnection`). Not fixed, and now documented in the comment at 92-96: hard links are broken, ACLs and ownership are lost, a restored mode is filtered by umask, a read-only file is replaced on POSIX, and the report temp file `nightshift.report.json.<hex>.tmp` is not git-ignored. | Partly. The symlink tests (`setup-fixes.test.mjs:325-341`) fail on the old code. Where Windows refuses `symlinkSync`, they fake `lstat`, so they test the code path, not the OS. **"The temp file is removed when the rename fails" (343-354) cannot catch a regression from this fix:** the old `writeAtomic` already had the same `finally rmSync`. |

Info item 9 from the first review is unchanged: `cli.mjs:1195` still redacts unexpected errors without `session.secrets`. I found no error text that holds a secret.

## What the fixes broke or introduced (N-series), smallest failing input each

### N1. Low-Medium: Ctrl-C is swallowed inside a held section, and the only way out (closing the terminal or killing the process) skips every rollback

- `watchInterrupts` installs a SIGINT listener, so Node's default exit on SIGINT is gone for the whole run.
- Inside `hold`, a SIGINT only sets a flag (`interrupt.mjs:19-23`). The section must reach a `stopIfInterrupted`/`unlessInterrupted`/`ask` before it stops. A second Ctrl-C does nothing more.
- `connectGitHub`'s GitHub API calls have no timeout (no `AbortSignal` anywhere in `connect/github.mjs`), so they only end at undici's default 300 s headers timeout.
- There is no SIGTERM, SIGHUP or Windows console-close handling.
- The GitHub token is still written *before* the doctor judges it: `signIn` saves it before the repository is listed. On those exits it stays in `.env.local`, which is exactly the state defect 1 was about.

**Smallest input:**
1. Run `setup --only github` and approve the device code.
2. Black-hole the network so the `/user/repos` listing hangs, then press Ctrl-C. Nothing happens for up to 5 minutes.
3. Close the terminal. `.env.local` keeps the new `NIGHTSHIFT_GITHUB_TOKEN`, and the lock stays behind as well.

**Fix:**
- Give the GitHub fetches `AbortSignal.any([timeout, interruptSignal])`.
- Treat a second SIGINT inside a hold as "roll back now, then exit".
- Handle SIGTERM and SIGHUP like SIGINT.

### N2. Low: the wizard's own `git` child still gets the raw env, including `NIGHTSHIFT_SETUP_*`

`originName` (`wizard.mjs:180-186`) calls `originOf(session.home, session.exec, session.processEnv)`, and `originOf` (`connect/github.mjs:354-357`) passes that env straight to `git remote get-url origin`. This is outside `check`, so `withoutSetupNames` doesn't apply. `gitIgnores` correctly uses `strippedEnv`.

- **Smallest input:** `NIGHTSHIFT_SETUP_SLACK_TOKEN=x NIGHTSHIFT_SETUP_SLACK_CHANNEL_ID=C1 node ops/cli.mjs setup --from-env --only sonar,slack`. `git` runs with `x` in its environment.
- **Impact:** git is a trusted binary, and `remote get-url` runs no hooks. But it contradicts the comment at `wizard.mjs:147`.
- **Fix:** pass `connectChildEnv()` or `strippedEnv()`.

I found no other path where a setup value or a typed secret reaches a child process:

- `judge` puts the typed token only in the env of a check for that one group, which spawns nothing.
- The Google candidate env reaches only the gmail and calendar checks.
- `summarize` uses the stripped `processEnv`.

I found no path into a log line either. Typed tokens of 4+ characters, `--from-env` tokens, the client secret, the code, the verifier and the access/refresh tokens are all added to `session.secrets` before any later `say`.

### N3. Low: the lock is per `--home`, but the Google connection store is per OS user

`acquireLock` locks `<home>/.nightshift/setup.lock`. `createConnectionStore` writes `os.homedir()/.nightshift/connections.json` (`connections.mjs:18`), and every home shares it. The standalone `connect github` and `doctor` (whose refresh can rotate store tokens through `doctorStore.put`) take no lock at all.

- **Smallest input:** `setup --only google --home A --user me` and `setup --only google --home B --user me` at the same time.
- **Effect:** both runs read-modify-write the store, so one record can be lost. `restoreRecord` checks the refresh token before it restores, so a rollback refuses rather than overwrites. That check is itself a get-then-put race.
- Path aliases of the *same* home (case on Windows, a junction, a symlink) are fine, because the lock lives inside the directory.

### N4. Info: stale-lock replacement can drop a live lock when three runs race

In `removeStale` (`lock.mjs:38-54`):
1. Runs A and B both judge the same stale lock `L`.
2. A renames `L` aside and then takes the lock with `wx`.
3. B renames *A's* lock aside, sees it differs from `L`, and is about to write it back.
4. In that gap a third run C takes the lock with `wx`, so B's write-back fails with EEXIST.
5. A and C now both believe they hold the lock.

If A instead releases during that gap, B writes A's text back as a lock with a fresh `startedAt`, and that lock blocks setup for 30 minutes.

All of this needs a lock that is both over 30 minutes old and held by a dead pid, plus three runs started within microseconds of each other.

Other lock behaviour:
- **Pid reuse** keeps a dead run's lock forever, until it is deleted by hand. That fails closed, and the message says what to do.
- **SIGKILL** leaves the lock for at least 30 minutes, also fail-closed.
- **Permissions:** the lock file is created with the default mode (0644 on POSIX, the directory ACL on Windows). It holds only a pid, a time and a UUID, so it doesn't need to be secret. Any process running as the operator can delete or forge it.

### N5. Low: the Google record reaches the real store after one live check, not two; the test title says otherwise

The real `store.put` (`google.mjs:306`) comes before `writeGoogle` and the from-disk check (321). This is unavoidable if the second check is to read the record from disk. A SIGKILL, SIGTERM or closed terminal during that check leaves a record that passed one live check plus the new `.env.local` lines, which is the same "judged but not re-checked" state the Telegram, Slack and Discord groups can reach.

The candidate refresh token is never printed. It goes into `session.secrets` right after `connect` (`google.mjs:232-233`), and `exchangeRefusal` builds its message only from fixed strings or `OAuthError` text that is already redacted.

There is one revoke-hint gap. If the exchange succeeds and `connect` then refuses the token (extra scopes, or no refresh token), `signIn` throws before the `try` at 297, so `GOOGLE_REVOKE` is not printed. Smallest input: Google grants one scope beyond read-only.

- **Fix:** rename the test to "…until the in-memory live check passes", and print the hint whenever an access token was issued.

### N6. Info: limits of the journal

- **Time-of-check race:** between `readOrNull` and the restoring `rename` (`journal.mjs:40-49`), a writer's edit can still be overwritten. The window is microseconds, down from tens of seconds.
- **A rollback that is refused leaves the wizard's write in place.** If someone else edited `.env.local` during the post-check, the token that *failed* the post-check stays saved, while the report file is restored. The run exits 1 with "check it by hand". That fails loudly, but the state is inconsistent.
- **Failure inside rollback:** each file is in its own `try`, and the result is `could NOT restore <file>`. On an interrupt, `reportInterrupt` turns this into exit 1, not 130. That is correct, but untested.
- **Scope:** it never deletes or overwrites more than the wizard wrote. A file is removed only when its bytes equal exactly what was written and there was no file before. Directories it created (`ops/`, `.nightshift/`) are left behind, empty.
- **Unrecorded write:** if `fs.readFileSync(anchorFile)` throws after `writeAnchor` succeeds (`cli.mjs:743`), the anchor write is never recorded, so it is not restored.

### N7. Info: interrupt handling details that hold

- Only one listener is added per run, and it is removed in `finally`. The test at `setup-fixes.test.mjs:307` checks that the listener count is 0.
- Outside a hold, `race` returns 130 at once and `cli.mjs:1199` calls `process.exit`. Background work can't write, because `hold` checks the flag before entering a section.
- Rollback is synchronous, so a SIGINT can't interleave with it.
- Exit codes: 0 all ok, 1 open or a restore problem, 130 interrupted with a clean rollback.
- `interrupted.then(...)` is attached once per `unlessInterrupted` and once per `waitForCode`. Each attachment creates a promise that never settles if no interrupt comes. That is not a listener leak.

### N8. Info: symlinks, junctions and hard links on Windows

- **Symlinks and junctions:** `lstat().isSymbolicLink()` is true for file and directory symlinks and for junctions (libuv reports a mount-point reparse point as a link), so a junction at `.env.local` is refused. A swap after the `lstat` makes `rename` replace the link; it never writes through one.
- **Hard links** are not refused. A hard-linked `.env.local` is split: the other names keep the old bytes and the secret is not written into them, so nothing leaks.
- **Parent directories** that are junctions or links (`ops\`, `.nightshift\`) are followed. Writes land wherever they point, the lock included. `git check-ignore` refuses a path "beyond a symbolic link", so `.env.local` still fails closed.
- **Permissions:** on Windows, `mode: 0o600` sets nothing but the read-only bit. `.env.local` inherits the parent directory's ACL.

## `saveToken` and the git-ignore guard

Neither is weakened.

- **`saveToken`** (`connect/github.mjs`) still checks `TOKEN_CHARS` first. It then calls `saveSecret`, which:
  - accepts only the allow-listed name;
  - adds `isSavableValue`, which is stricter: at most 512 characters of printable ASCII;
  - fails closed unless `isIgnored` is a function that answers true;
  - keeps every other byte via latin1;
  - writes with mode 0600 through `writeFileAtomic`, which now also refuses symlinks.
- **Error codes:** `SecretWriteError` codes are mapped to `GitHubError` with the same codes (`read_failed`, `write_failed`), plus the new `symlink` and `invalid_value`. `notIgnoredError` is passed through unchanged.
- **The guard:** `gitIgnores` is unchanged (`check-ignore -q` with a stripped env). The Google group checks it up front, and each `writeSecret` checks it again.

The live run of `connect github --repo ... --local ...` covers only the standalone path, where the new hooks are no-ops plus an extra `readFileSync`. It does not exercise the wizard's rollback; only the fake-fetch tests do.

## What a local process running as the operator can still do

- Read `.env.local`, `~/.nightshift/connections.json` and its key, the environment of a `--from-env` run (`/proc/<pid>/environ` or the Windows equivalent), and the terminal scrollback, which holds the state in the URL.
- Attach a debugger to node.
- Race the browser to the callback port, sending `Host: 127.0.0.1:<port>` and the state it read from the URL.
- Abort the Google sign-in with 10 requests to the port. A web page that guesses the port can do the same.
- Delete or forge `setup.lock`, either to block setup or to let two runs overlap.
- Edit `.env.local` during the post-check, so that the rollback refuses and the failed token stays.
- Kill the process with SIGKILL, SIGTERM or a closed console to skip rollback (N1).

As before, closing these needs an OS keychain. The protections here are against commits, logs, output and child processes, not against same-user processes.

## Remaining defects, by severity

1. N1, Low-Medium: Ctrl-C is swallowed in a held section; there is no fetch timeout in GitHub connect and no SIGTERM/SIGHUP rollback, so the GitHub token can stay unjudged.
2. N2, Low: `originName` gives `git` the raw env, including `NIGHTSHIFT_SETUP_*`.
3. N3, Low: the lock doesn't cover the per-user Google connection store, or `connect github`/`doctor`.
4. N5, Low: the Google store is written after one of the two checks, and the test title claims both; there is no revoke hint for a token refused at the exchange.
5. Defect 6 remainder, Low: type-ahead between prompts is still echoed.
6. Defect 8 remainder, Low: hard links, ACLs, umask, read-only files and the un-ignored report temp file (documented).
7. N4 / N6 / N8, Info: the stale-lock race with three runs, the journal's time-of-check race, untested restore failure and anchor rollback, and parent-directory junctions being followed. There is also a test that cannot catch a regression: "the temp file is removed when the rename fails".

None of these makes a secret reach a commit, a log line or a third-party agent process, or lets an unjudged credential be reported as ok. N1 and N2 should be fixed next, but they don't block a merge.

VERDICT: SAFE TO MERGE
