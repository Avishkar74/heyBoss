# DevPal onboarding

How to set DevPal up on your own laptop, in the order that keeps you out of trouble. Every command here is checked against the code in this repository; the setup screens that will show the same steps are not built yet (see the end).

Tested on Windows with PowerShell. Steps for other systems may differ.

**What DevPal does.** It works on your repository overnight, then greets you each morning with a short, plain summary of your day and what happened in the repo. You can ask it questions by typing or speaking. It only reads: it never sends, changes or merges anything.

## Before you start

Setup takes about 25 minutes if you already have the accounts.

| Account | Needed for | Tier |
| --- | --- | --- |
| GitHub | Your repo, the pull requests, the Sonar workflow | Required |
| Claude plan | Tirion and Omega run on your plan sign-in | Required |
| SonarQube Cloud | Code quality gate and vulnerability checks | Required |
| Telegram | Delivering the briefing and answering questions from your phone | Recommended |
| Google (Gmail, Calendar) | Mail and schedule in the morning briefing, read-only | Optional |
| Slack, Discord | Extra read-only sources for the report | Optional |

**On the laptop:** Node 24, git, and the GitHub CLI (`gh`). Two more CLIs are installed in step 4: Tirion and Omega.

**Three ways through**

- **Minimum path (about 15 minutes):** the Required items only. You get nightly runs and the Reports tab.
- **Recommended path:** the minimum plus Telegram, so the briefing also reaches your phone.
- **Full path:** everything, including mail, calendar and chat sources in the morning message.

A source you skip is left out of the briefing rather than shown empty.

Run `node ops/cli.mjs doctor` after every step. It is the only thing that decides whether a step worked; nothing else in this guide is proof.

## Step 1. Check your tools

**Do this:** `node --version`, `git --version`, `gh --version`. Install anything missing, then `gh auth login` and finish the sign-in.

**Worked when:** Node prints v24 or higher and `gh auth status` says you are logged in.

**If it fails:** Node 22 or lower means install Node 24 and open a new terminal.

## Step 2. Get the code and create your env file

**Do this:**

```
git clone https://github.com/Avishkar74/heyBoss
cd heyBoss
npm ci --ignore-scripts
npm --prefix ops ci --ignore-scripts
copy .env.example .env.local
```

`ops/` is a separate package on purpose: a dependency bump in the app cannot touch the code that judges it.

**Worked when:** `git status` does not list `.env.local`, and `node ops/cli.mjs doctor --only github` runs and prints its lines (they will be red until step 5).

**If it fails:** if `git status` lists `.env.local`, stop and fix `.gitignore` before you add any value to it.

## Step 3. Sign in with your Claude plan

**Do this:** `claude auth login`, then `claude auth status`. Make sure `ANTHROPIC_API_KEY` is not set in that shell.

**Worked when:** `claude auth status` prints `authMethod: claude.ai`.

**If it fails:** a different `authMethod` means you signed in with a key. Sign out and sign in with your plan. The harness refuses model judgement while `ANTHROPIC_API_KEY` is set, because it would quietly bill a metered key.

## Step 4. Install Tirion and Omega

**Do this:** install Tirion from its own install page (the repository does not ship an installer for it), then:

```
npm install -g @future-agi/omega
omega config
```

Choose the `claude-code` backend, then run `tirion doctor` and `omega --version`.

**Worked when:** `node ops/cli.mjs doctor --only tirion --only omega` shows every line ok. Add `--probe` to make Omega answer one short question; without `--probe` the backend is reported as not checked, because a configured backend is not proof that it works.

**If it fails:** `omega` not found means the global npm folder is not on your PATH. Open a new terminal.

## Step 5. Connect your GitHub repo

**Do this, once:** on GitHub open Settings, Developer settings, OAuth Apps, New OAuth App. Give it a name, put any homepage in (your repository URL is fine), tick **Enable Device Flow**, and register. Device flow does not use the callback URL. Copy the Client ID, which is not a secret, into `.env.local` as `NIGHTSHIFT_GITHUB_CLIENT_ID`. `node ops/cli.mjs connect github` prints these same steps if the id is missing.

**Do this, to connect:** `node ops/cli.mjs connect github`. It prints a short code; open github.com/login/device, enter the code and approve. It then lists your repositories, you pick one, and it records the local folder and detects your test command. The token is validated against GitHub before it is accepted, written only to `.env.local` (which is git-ignored), and never echoed.

**Worked when:** `node ops/cli.mjs doctor --only github` shows `github-token`, `github-auth`, `github-connection` and `github-clone` as ok.

**If it fails:** "device flow disabled" means the box is not ticked on the OAuth App. An expired code means run the command again. If `git status` ever lists `.env.local`, the write is refused and nothing is saved.

## Step 6. Set up SonarQube Cloud

**Do this:** sign in at sonarcloud.io with GitHub, choose Analyze new project, import your repository, and copy the organization and project keys into `sonar-project.properties`. Then open My Account, Security, generate a token, and add it as the repository secret `SONAR_TOKEN` (Settings, Secrets and variables, Actions). Push once so the workflow runs and an analysis exists.

**Worked when:** `node ops/cli.mjs doctor --only sonar` shows all six lines ok: `sonar-properties`, `sonar-workflow`, `sonar-project`, `sonar-analysis`, `sonar-secret`, `sonar-token`.

**If it fails:** each failing line prints its own `fix:`. The usual one is `sonar-analysis`: no analysis exists until the workflow has run once on the branch.

SonarQube Cloud's Free plan analyses only the main branch, so a candidate change can only be judged once a pull request exists for it. Without an analysis the gate records the condition as not computed and rejects the change. It never passes a change it could not judge.

## Step 7. Telegram (recommended)

**Do this:** in Telegram, message @BotFather, send `/newbot`, follow the prompts, and put the token in `.env.local` as `NIGHTSHIFT_TELEGRAM_TOKEN`. Send your new bot any message, then run `node ops/cli.mjs setup --only telegram`: it asks the doctor's checks about the token before writing anything, asks for your chat id, and stores the id in `ops/nightshift.report.json`.

**Worked when:** `node ops/cli.mjs doctor --only telegram` shows `telegram-config`, `telegram-bot` and `telegram-chat` as ok, and `node ops/cli.mjs report --to telegram --test` delivers one test line.

**If it fails:** an empty or wrong chat id usually means the bot has never received a message from you. Send it one and try again. The bot token is part of Telegram's request URL, so anything on the machine that records full URLs can see it; it lives only in `.env.local`.

## Step 8. Gmail and Calendar (optional)

**Do this:** in Google Cloud Console create a project, enable the Gmail API and the Calendar API, configure the consent screen (External, and add your own address under Test users), and create an OAuth client of type **Desktop app**: the connect step listens on `127.0.0.1` on a port it picks, which is what a Desktop client allows. Put the id and secret in `.env.local` as `NIGHTSHIFT_GOOGLE_CLIENT_ID` and `NIGHTSHIFT_GOOGLE_CLIENT_SECRET`, then run `node ops/cli.mjs setup --only google` and approve the two read-only permissions.

**Worked when:** `node ops/cli.mjs doctor --only gmail --only calendar` shows both ok.

**If it fails:** in testing mode the consent can expire after about seven days; run the Google step again. If the token comes back with more than read-only Gmail and Calendar scopes, it is refused rather than stored.

Tokens are kept per user in `~/.nightshift/connections.json`, outside the repository. Nothing about the account is baked into the code: each user connects their own.

## Step 9. Slack and Discord (optional)

**Do this:** create a Slack app with the `channels:history` scope (or `groups:history` for a private channel), install it to your workspace, and put its bot token in `.env.local` as `NIGHTSHIFT_SLACK_TOKEN`. For Discord, create a bot, invite it to the channel you want read, and put its token in `.env.local` as `NIGHTSHIFT_DISCORD_TOKEN`. Put the two channel ids in `ops/nightshift.report.json` as `slack.channelId` and `discord.channelId`. `node ops/cli.mjs setup --only slack` and `--only discord` will do the token and id part for you.

**Worked when:** `node ops/cli.mjs doctor --only slack --only discord` shows both ok.

**If it fails:** a missing channel id, or a bot that was never invited to the channel, is the usual cause. Slack's `missing_scope` fix line names the exact scope to add.

Both are read sources for the morning report. Neither is a place the briefing is sent.

## Step 10. Choose your night window

There is no start-and-end clock in this version. A night is one `schedule` run that starts when you start it and lasts for the hours you give it.

**Do this:** start it before you stop working:

```
node ops/cli.mjs schedule docs-drift --hours 6 --every 20m --publish-manifest origin --session night-1
```

`docs-drift` can be replaced by `dependency-watch` or `flaky-hunter`. `--every` takes a duration such as `90s`, `20m` or `2h`. `--publish-manifest` pushes one line per cycle to a `nightshift/manifest-<session>` branch, so the log is public evidence rather than a local file. A killed scheduler restarted with the same `--session` skips the cycles that already finished.

**Worked when:** the command prints `session <id>` and the path of the session log, cycles start appearing in `runs/<session>-cNN/`, and the manifest branch appears on the remote. `doctor` has no schedule check, so it cannot confirm this; the session log is the record.

**If it fails:** your laptop must stay on and awake for the whole window. Two test suites must not run at the same time on that machine: CLI-spawning tests stall and fail identically when they do.

## Step 11. Start DevPal and open it

There are two processes, and they are separate on purpose.

**The page, on the laptop:**

```
node ops/web/server.mjs
```

It listens on `127.0.0.1:8787` only, and prints an access link with a key on its own terminal. Open that link. The key is per process: it changes every time the server restarts, and every route needs it.

**The Telegram bot:** `node ops/cli.mjs assistant`. It long-polls the bot and answers questions from the last report. Only your configured private chat is answered.

**Worked when:** the page opens on the laptop and shows the dashboard and the chat box, and `node ops/cli.mjs assistant` prints `assistant: listening for chat id ending <last four digits>`.

**If it fails:** a port already in use means close the other program or pass `--port`. The page files are read from disk on every request, but the server and the answering modules load at start, so a merge to those needs a restart.

## Step 12. Open it on your phone (recommended)

**Do this:** put a private tunnel in front of the page, for example:

```
ssh -R 80:127.0.0.1:8787 nokey@localhost.run
```

Open the address the tunnel prints, and add the access key from the server's terminal: `/?k=<key>` or `/<key>/`. Use a private tunnel, because the page shows your mail and calendar. There is no QR code and no reachability check in this version.

**Worked when:** the phone shows the same page and answers a question.

**If it fails:** a 401 that says the page needs its access link means the key is missing, or the server restarted and the old key is dead. Read the new key from the server's terminal. If the key is right and you still see it, your browser is refusing the cookie; allow cookies for that site.

## Step 13. Run your first night

**Do this:** run one cycle by hand against the connected repo before you trust it overnight:

```
node ops/cli.mjs run docs-drift
```

Add `--rules-only` to switch model judgement off. `node ops/cli.mjs resume` continues a run that was killed.

**Worked when:** `node ops/cli.mjs report` renders the run, the report shows the gate's decision, and a rejected change is discarded cleanly rather than left half-applied. Ask one question with `node ops/cli.mjs assistant` and check the answer cites its source.

**If it fails:** open the run's record under `runs/`. Steps that could not be proven are shown as not computed, with the reason, not hidden.

## Troubleshooting

Every row keys to a real `doctor` id. Run `node ops/cli.mjs doctor --only <group>` for the group named in the row.

| Check | Usual cause | Fix |
| --- | --- | --- |
| `github-token` | Token missing or revoked | `node ops/cli.mjs connect github` |
| `github-clone` | Local folder missing or wrong | Run `connect github` again and choose the folder |
| `sonar-secret` | `SONAR_TOKEN` is not a repository secret | Add it in the repo's GitHub settings |
| `sonar-analysis` | The workflow has not run on this branch | Push a commit so the workflow runs once |
| `tirion-provider`, `omega-backend` | Omega not configured, or the plan sign-in is not `claude.ai` | `omega config`; check `claude auth status`; unset `ANTHROPIC_API_KEY` |
| `telegram-chat` | The bot has never received a message from you | Message the bot once, then re-check |
| `gmail`, `calendar` | Consent expired, often after about seven days in testing mode | Run `setup --only google` again |

## Security: what DevPal can and cannot do

- **Secrets stay local.** They live in `.env.local` and in your per-user connection store at `~/.nightshift/connections.json`, both outside version control. The app never displays them, and no error message carries a token.
- **Read-only assistant.** The chat answers from the report, your mail and your calendar. It cannot send, edit, delete or merge anything.
- **Read-only Google access.** Only `gmail.readonly` and `calendar.readonly` are requested, and a token with more is refused.
- **The unattended run is scoped.** A chore may only change the files its own scope allows; `test/`, `ops/`, `.git/`, `.github/`, `runs/`, `.nightshift/`, `.env`, `.env.local`, `sonar-project.properties` and the dashboard spec are refused, and a change outside the scope is discarded.
- **The gate decides, never the agent.** A change is kept only if the gate passes at that commit. A condition the gate cannot compute counts as a refusal, and no analyser finding is ever suppressed.
- **Your phone link must be private.** The page shows mail and calendar, so use a tunnel only you can reach.
- **Revoking.** Delete the token in each service (GitHub, Sonar, Telegram, Google, Slack, Discord) and remove its line from `.env.local`. DevPal then shows that item as missing.

## Not built yet

- The setup screens, and the single steps file that would feed both them and this guide. Until they ship, this guide is the only copy, so the two cannot drift.
- The phone reachability check.
- The briefing as structured sections, each line carrying its source. The Today screen is being rebuilt against it.
