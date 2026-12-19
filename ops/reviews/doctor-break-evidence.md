# Doctor: each prerequisite broken on purpose (2026-12-19, real machine)

Each row is a real `node ops/cli.mjs doctor` run with one prerequisite broken. "Fake Tirion" is a small Windows exe placed first on PATH that prints a chosen report and exit code (it only stands in for a Tirion that is signed out, which was not done to the real one). Environment variables override `.env.local`, which is how wrong tokens were injected without touching the file. No message was sent to anyone.

| # | Broken | Result | Line (abridged) |
|---|---|---|---|
| A | tirion not on PATH | FAIL | tirion was not found on PATH; fix: install Tirion |
| B | fake Tirion: provider not signed in, exit 1 | FAIL | provider claude-plan is not signed in and ready: ...; fix: `claude auth login`, then `tirion doctor` (first run said "no usable report": defect, fixed in prompt 89 and re-run) |
| C | fake Tirion: ok:true, no provider check | FAIL | Tirion reported no provider check for profile claude-plan |
| D | fake Tirion: exit 1, garbage output | FAIL | no usable report (exit code 1) |
| D2 | fake Tirion: provider ok but detail says API key | FAIL | not signed in and ready (no `signed in`) |
| D3 | fake Tirion: exit 0, not JSON | FAIL | no usable report (exit code 0) |
| D4 | control: genuine sign-in text | ok | Tirion x, provider claude-plan: signed in with your Pro plan |
| E | ANTHROPIC_API_KEY set | FAIL | the build would fall back to a metered key; fix: remove it |
| F | omega not on PATH | FAIL | the omega launcher was not found; fix: install |
| G | omega config backend openai | FAIL | backend is openai, not claude-code |
| H | omega config missing | FAIL | missing or not valid JSON |
| I | telegram wrong token | FAIL | Telegram rejected the bot token (bot and chat lines) |
| J | discord wrong token | FAIL | HTTP 401; fix: reset the token |
| K | slack wrong token | FAIL | invalid_auth |
| L | sonar wrong project key, no workflow | FAIL | project does not exist; no analysis; no workflow |
| M | sonar no properties file | FAIL | sonar-project.properties missing |
| N | github token rejected | FAIL | GitHub did not accept the token (HTTP 401) |
| O | github corrupt connection file | FAIL | invalid field: github.repo.fullName (names the field, not contents) |
| P | google: only the client id set | FAIL | the client secret setting is missing |
| Q | google: both set, no user | FAIL | no user named |

Not breakable on the real machine without damaging it (covered by injected tests only): signing the real Tirion out, a revoked Google grant, Slack `not_in_channel`/`missing_scope`, Discord 403/404, a GitHub token without the `repo` scope, a clone whose origin differs.

## What the real, unbroken machine says (operator terminal tab)

- tirion ok (signed in with the Pro plan); omega launcher ok, backend claude-code; omega plan `not checked` without `--probe`; with `--probe`: `answered by claude-code:claude-opus-5-5`.
- sonar properties, workflow, project and a main analysis ok; the repo secret SONAR_TOKEN `not checked` (no GitHub token yet, so the repo secrets cannot be read).
- telegram ok (token, bot, chat visible). discord ok. **slack: token accepted but `conversations.history` fails with channel_not_found: the configured slack.channelId is wrong or the bot is not in that workspace's channel.** github: FAIL (no token, no connection file, expected until the OAuth App exists). gmail and calendar `off`.
- Run from the Bash tool instead of the operator terminal, the tirion check is FAIL ("no provider check for profile claude-plan"): that environment has no Tirion provider profile, which is the failure CLAUDE.md warns about, and the doctor reports it.
