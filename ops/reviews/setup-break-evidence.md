# Setup wizard: each credential refused when wrong (2026-12-19, real machine, real APIs)

Method: `node ops/cli.mjs setup --only <group> --reconfigure --from-env` with a deliberately wrong candidate in `NIGHTSHIFT_SETUP_*`. The sha256 of `.env.local` and `ops/nightshift.report.json` was taken before and after every run (hashes only; no value was read). Exit code 1 = refused, 2 = usage.

| # | Broken | Result | Files |
|---|---|---|---|
| R1 | Telegram wrong token | `[FAIL] telegram/telegram-bot: Telegram rejected the bot token`, fix: copy from @BotFather; "nothing was saved"; exit 1 | byte-identical |
| R2 | Slack wrong token | `auth.test failed (invalid_auth)` with fix; nothing saved | byte-identical |
| R3 | Discord wrong token | `the bot sign-in failed (HTTP 401)` with fix; nothing saved; exit 1 | byte-identical |
| R4 | Slack token containing a newline plus `NIGHTSHIFT_X=1` | refused as "characters or a length that cannot be saved" before any request | byte-identical |
| R6 | the fake secret anywhere in the output | 0 occurrences | n/a |
| R7 | Sonar (manual group) | `[needs you]` with 7 numbered steps, repository secret URL from the git origin; writes nothing | n/a |
| R8 | No terminal, no `--from-env` | `[needs you] slack` with the 5 steps; nothing written | byte-identical |
| usage | `--only nonsense` | exit 2 | n/a |
| ok path | Discord already working | `[ok] discord: already working` with no prompt and no write | n/a |

Not exercised on the real machine (injected tests only): the interactive echo-off prompt (needs a human at a TTY), a successful write of a real credential (the operator's own secrets must not be read or replaced by me), the Google loopback sign-in with a real client, rollback after a failed re-check, an unreachable network (Node's fetch ignored `HTTPS_PROXY`, so that run reached Discord and got a real 401; the offline refusal is covered by tests only), `.env.local` not git-ignored, a malformed report config.
