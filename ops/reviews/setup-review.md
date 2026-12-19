# Setup wizard review

Scope: `git diff 92c3737 HEAD -- ops/setup ops/report ops/connect ops/cli.mjs ops/doctor` and `ops/test/setup*.test.mjs`.
This was a read-only review. No source or test file was changed and no tests were run. I didn't read `.env.local`, `.omega/store.key` or any credential file.

## What holds

- **Sign-in URL and callback page.** The sign-in URL holds only the client id, the loopback redirect, the state, the S256 challenge and the scopes. The client secret can't get into it: `CLIENT_ID_SHAPE` stops a secret pasted into the id field, because a secret has no `.apps.googleusercontent.com` suffix. The callback page is a constant string in both the accept and reject cases, so nothing from the query is echoed back.
- **Redaction of typed and fetched secrets.** Typed and env-supplied secrets, the authorization code, the PKCE verifier and the access/refresh tokens are pushed to `session.secrets` before any later `say`. Every line except the URL goes through `redactText`. `recentChats` swallows fetch errors whose text could hold the bot URL.
- **Loopback server.**
  - It binds `127.0.0.1:0`, uses a 192-bit state and a 32-byte PKCE verifier with S256, and checks for an exact `state` match before it accepts a code.
  - The callback is single-use (`used`). A wrong path gets 404, a wrong method 405, and a wrong state 400 while the wait goes on.
  - `close()` and `closeAllConnections()` run in `finally` on success, timeout, listen error and SIGINT. The timer is cleared in the same `finally`.
  - Node's default 16 KB header limit and its header/request timeouts cover huge headers and slow clients. A GET or POST body is never read.
- **Writes to `.env.local`.**
  - `isSavableValue` refuses Cc, Zl, Zp, whitespace, quotes, `#`, `=` and anything over 512 characters. The callers also limit values to ASCII shapes.
  - `withLine` replaces only the first `NAME=` line and drops duplicates. This matches `parseEnvText`'s last-wins reading. The latin1 round trip keeps every other byte, including a BOM and CRLF.
  - The name comes from a fixed allow-list, so the regex can't be injected through it.
- **Atomic writes.** The temp file is opened with `wx` and renamed over the target. The env temp name matches `.env.*.local`, so a crash before the rename leaves an ignored file.
- **Git-ignore guard.** `git check-ignore -q` fails closed when git is missing, when there is no repo, and when the file is tracked.
- **Validate before write (Telegram, Slack, Discord).** The token is judged by the doctor check named for it, then token and id by the whole group on candidate env and candidate `reportConfig`. Only then are the files written, and the group is checked again from disk without the env override. Any failure restores the snapshot bytes and mode, and deletes a file the wizard created. A restore failure is reported with the path only.
- **Offline.** An `unchecked` result refuses with `cannot validate`.
- **Validate before write (Google).** The live gmail/calendar check runs on candidate env before any file is written, and again from disk after. The store record is restored by `put(previous)` or `delete`.
- **Final line.** "setup complete" prints only from `summarize`, after one more doctor pass. `allPass([])` is false, and no status other than `ok` counts, except the optional local `sonar-token` being `off`.
- **`saveToken` refactor.** It is behaviour-equivalent to the old code: the same `TOKEN_CHARS` pre-check, the same ignore guard, the same line logic and mode, and `GitHubError` codes are kept. The only weakening is the stricter-or-equal `isSavableValue`, which TOKEN_CHARS tokens always pass. `saveConnection` uses the same atomic writer. `connections.problem()` only reads.

## Defects, by severity

### 1. Medium: the GitHub group writes the token before the wizard's checks, never rolls back, and can print "nothing was saved" after saving

`githubGroup` calls `connectCommand`. Its `signIn` (`ops/cli.mjs:807-808`) checks only `validateToken` and then runs `saveToken`, which writes `NIGHTSHIFT_GITHUB_TOKEN` to `.env.local`. After that, `connectGitHub` goes on to ask for the repository and writes `.nightshift/connection.json`. The wizard runs the doctor's `github` group only afterwards (`wizard.mjs:196`). If that check fails, it returns `FAIL` and leaves the token and the connection file in place, with no snapshot and no restore. This breaks the "every doctor check ok on the candidate before write" rule that the other groups follow.

- **Smallest failing input:** at a terminal, run `setup --only github`, approve the device code, then press Ctrl-C at the repository prompt. `session.interrupted` is set and `runSetup` prints `interrupted; nothing was saved for the group in progress`, but `.env.local` already holds the new token.
- **Fix:** snapshot `.env.local` and `.nightshift/connection.json` around the connect call, and restore them on a non-zero code, a failed post-check or an interrupt. Also make the interrupt message conditional on what was actually written.

### 2. Medium: `--from-env` secrets reach the `tirion` and `omega` child processes

The doctor starts `tirion` (`engines.mjs:77`) and `omega --version` (`engines.mjs:114`) with `env: ctx.processEnv`. In the wizard that is `session.processEnv`, which is the real process env, both in `runGroup`'s checks of the tirion/omega groups and in `summarize`'s final pass over every selected group. With `--from-env`, that env holds `NIGHTSHIFT_SETUP_TELEGRAM_TOKEN`, `NIGHTSHIFT_SETUP_SLACK_TOKEN`, `NIGHTSHIFT_SETUP_DISCORD_TOKEN` and `NIGHTSHIFT_SETUP_GOOGLE_CLIENT_SECRET`, so every one of them is inherited by two third-party agent CLIs.

- **Smallest failing input:** `NIGHTSHIFT_SETUP_TELEGRAM_TOKEN=x NIGHTSHIFT_SETUP_TELEGRAM_CHAT_ID=1 node ops/cli.mjs setup --from-env`. The final pass runs `tirion` with `x` in its environment.
- **Note:** this is the same pre-existing doctor behaviour as for shell-set real secrets, but the wizard adds new secret-bearing names and encourages putting them in the env.
- **Fix:** delete the `NIGHTSHIFT_SETUP_*` names from the env given to `check`, or run engine checks with `strippedEnv`.

### 3. Medium: rollback can erase another writer's changes, and there is no lock against concurrent runs

`save` and `configureGoogle` snapshot `.env.local` and the report file, write them, then wait on network checks that can take tens of seconds. On failure, `restore` puts the snapshot back whenever the file differs from it. Any edit made in that window is silently reverted, whether by another `setup` run, a `connect github`, or the operator's editor. The read-modify-write in `saveSecret` also has no lock, so two concurrent runs can lose an update even with no failure.

- **Smallest failing input:** start `setup --only telegram` and `setup --only slack` together. If Slack succeeds and Telegram's post-write check then fails, Telegram's restore removes `SLACK_BOT_TOKEN`.
- **Fix:** take an exclusive lock file (`wx`) in `home` for the whole run. In the meantime, restore by removing only the lines and keys the wizard wrote, rather than writing the whole snapshot back.

### 4. Low (latent): `saveSecret` corrupts non-ASCII values that `isSavableValue` accepts

The file is written with `Buffer.from(..., "latin1")` but read back by `loadEnvFile` as `utf8`. `isSavableValue("é")` and `isSavableValue("€")` are both true. `€` is written as byte `0xAC`, and `é` is written as `0xE9`, which reads back as U+FFFD. So the documented guarantee, "written to one line and read back unchanged", is false.

- **Current impact:** every current caller first limits values to ASCII (`TOKEN_SHAPE`, `CLIENT_SECRET_SHAPE`, `TOKEN_CHARS`), so this is not reachable today.
- **Smallest failing input:** `saveSecret({ name: "TELEGRAM_BOT_TOKEN", value: "é", ... })`.
- **Fix:** add `[^\x21-\x7e]` to `UNSAFE`.

### 5. Low: the Google store record is written before the doctor judges it

`connect()` runs `store.put` as soon as the exchange succeeds, before the live gmail/calendar check. The record is needed for that check, and SIGINT and failures do restore it. But a SIGKILL, a SIGTERM, a closed terminal or power loss in that window leaves an unjudged record in the store.

Separately, rollback discards a freshly issued Google refresh token, or a GitHub token in item 1, without revoking it. The grant stays live at the provider until it expires (7 days in Testing).

- **Smallest failing input:** kill the process during the live check.
- **Fix:** let the doctor read the candidate record from an in-memory store, and `put` it only after the check passes.

### 6. Low: rough edges in the echo-off prompt (`ops/setup/prompt.mjs`)

None of these echoes a secret typed at a prompt. Only the type-ahead case below can echo one, and only for text typed between prompts.

- **Split escape sequence.** If a chunk ends just after `ESC` or `ESC[`, `afterEscape` runs past the chunk end. The next chunk's `200~...` is then added to the value as literal text. The value is refused or corrupted, not echoed.
- **Bracketed paste with a trailing newline.** `\x1b[200~TOKEN\r\x1b[201~` is treated as a multi-line paste and refused as "characters that cannot be saved", which is confusing.
- **Ctrl-D anywhere** aborts the whole run, not only on an empty line.
- **`output.write(question)` throwing** after `setRawMode(true)` rejects the promise without restoring the mode. Normal process exit does reset the TTY.
- **Type-ahead between prompts.** Raw mode is off between prompts, so text typed while a network check runs is echoed by the terminal and then consumed by the next prompt. No secret prompt currently follows a long wait, so this is low.
- **No SIGINT handler around Telegram/Slack/Discord `save()`.** Ctrl-C during the post-write check kills the process without rollback. The values were already judged before the write, so the result is a judged but not re-checked file, not an unvalidated one.

### 7. Low: loopback server hardening

- There is no `Host` header check. DNS rebinding can't succeed without the state, but it can make requests.
- Wrong-state requests are unlimited, and each one prints a `[refused]` line. A local process or a rebinding page can flood the terminal for 5 minutes.
- `state` is compared with `!==`, not in constant time. That is acceptable for a 192-bit, single-use value, but the brief asked about it.
- **Smallest input:** `for i in 1..1e5: GET http://127.0.0.1:<port>/?state=x`.
- **Fix:** check `Host === 127.0.0.1:<port>`, and stop the wait with a refusal after N wrong states.

### 8. Low: file-replacement side effects

- `rename` replaces a symlinked or hard-linked `.env.local` or report file with a regular file. A symlink's target is copied, never written through.
- On POSIX, a read-only `.env.local` is overwritten because rename depends on directory permissions.
- ACLs and ownership are lost.
- The mode restored on rollback is filtered by umask, so the bytes are exact but the mode may not be.
- The report temp file `nightshift.report.json.<hex>.tmp` is not git-ignored. It holds no secret.

### 9. Info: unredacted path for unexpected errors

A non-`Stop` error from the wizard reaches `run aborted: ${redactText(message)}` with the default redaction, which doesn't include `session.secrets`. I found no current error whose text holds a secret: store, prompt and `TypeError` messages have none.

## Test gaps

There are no tests for:

- the GitHub group's write, rollback and interrupt behaviour (item 1);
- the child-process env (item 2);
- concurrent or external edits during rollback (item 3);
- non-ASCII values in `saveSecret` (item 4);
- a restore that itself fails;
- escape sequences split across chunks.

## Residual

A local process running as the operator can:

- read `.env.local`, the connection store and its key, and `/proc/<pid>/environ` (or the Windows equivalent) of a `--from-env` run;
- attach a debugger to node;
- read the terminal scrollback, which holds the state in the URL;
- race the browser to the callback port once it sees the URL;
- swap `.env.local` for a symlink between the ignore check and the write.

None of this is closed by the wizard, and it can't be without an OS keychain. The protections here are against commits, logs and output, not against same-user processes.

VERDICT: DO NOT MERGE UNTIL FIXED
