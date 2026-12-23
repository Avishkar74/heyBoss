<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/devpal-logo-dark.svg">
  <img src="assets/devpal-logo-light.svg" alt="DevPal" width="360">
</picture>

### Overnight repository maintenance, judged by a gate the agents cannot influence

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=Avishkar74_heyBoss&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Avishkar74_heyBoss)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=Avishkar74_heyBoss&metric=coverage)](https://sonarcloud.io/summary/new_code?id=Avishkar74_heyBoss)
[![CI](https://github.com/Avishkar74/heyBoss/actions/workflows/sonar.yml/badge.svg?branch=main)](https://github.com/Avishkar74/heyBoss/actions/workflows/sonar.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b3fd9)](LICENSE)

![Node 24](https://img.shields.io/badge/Node-24-339933?logo=nodedotjs&logoColor=white)
![Windows](https://img.shields.io/badge/platform-Windows-0078D4)
![Built with Tirion](https://img.shields.io/badge/builds-Tirion-372a45)
![Agents on Omega](https://img.shields.io/badge/agents-Omega-372a45)
![Judged by SonarQube Cloud](https://img.shields.io/badge/gate-SonarQube_Cloud-126ED3)
![Chat by Gemini](https://img.shields.io/badge/chat-Gemini-4285F4)
![Telegram](https://img.shields.io/badge/bot-Telegram-26A5E4?logo=telegram&logoColor=white)

[Quick start](#quick-start) · [The agents](#the-agents) · [Setup guide](#setup-guide) · [Trust model](#trust-model) · [Limitations](#limitations)

</div>

---

DevPal works on your repository while you sleep. It finds a small maintenance job, has a coding agent write the fix in a throwaway copy, and lets an independent quality gate decide whether the fix is kept. In the morning you read what happened on a web page or on Telegram, and you can ask questions about it.

> [!IMPORTANT]
> **Status: the gate has accepted its first real change.** On 22 December 2026 it accepted `semver` 7.5.4 to 7.8.6, [pull request 97](https://github.com/Avishkar74/heyBoss/pull/97), left open for review and never merged. The step that opens a pull request for analysis (`--propose`) now runs against GitHub. Before that, a six-hour unattended run rejected all 18 of its attempts because SonarQube Cloud had no pull request to analyse.

## Table of contents

- [Highlights](#highlights)
- [How it works](#how-it-works)
- [The agents](#the-agents)
- [Capabilities](#capabilities)
- [Quick start](#quick-start)
- [Setup guide](#setup-guide)
- [Command reference](#command-reference)
- [Morning report and chatbot](#morning-report-and-chatbot)
- [Trust model](#trust-model)
- [Security](#security)
- [Results and evidence](#results-and-evidence)
- [Limitations](#limitations)
- [Development](#development)
- [Roadmap](#roadmap)
- [More documentation](#more-documentation)
- [License](#license)

## Highlights

- **Agents propose, the gate decides.** No agent can approve its own work, and the reviewer can only reject.
- **Isolated work.** Every fix is written in a temporary git worktree. A rejected change is discarded.
- **Tamper-evident record.** Every decision is added to a hash chain that anyone can check from a clone.
- **Survives interruptions.** A killed run resumes and skips the steps it had finished.
- **Memory across runs.** The triage agent remembers what was rejected before.
- **Ask about it.** A Gemini chatbot, on the web page and on Telegram, remembers the conversation. What it says about a run is checked against the report before you see it.

## How it works

```mermaid
flowchart LR
    Triage["<b>Triage agent</b><br/>picks one job<br/>the chore found"] --> Tirion["<b>Tirion</b><br/>writes the fix<br/>in a worktree"]
    Tirion --> Gate{"<b>Gate</b>"}
    Sonar["SonarQube<br/>Cloud"] -. verdict .-> Gate
    Gate -->|green| Reviewer["<b>Reviewer agent</b><br/>can only reject"]
    Gate -->|red| Reject["Discard<br/>the change"]
    Reviewer -->|objects| Reject
    Reviewer -->|no objection| Keep["Keep<br/>the branch"]
    Reject --> Record["<b>Attest and report</b><br/>web, Telegram, chat"]
    Keep --> Record
```

An accepted change is kept as a branch for you to look at. `pr-babysitter` also pushes it to the pull request it repairs. DevPal never merges anything.

### One cycle, step by step

Each step is saved as it finishes, in `runs/<run id>/state.json` and an append-only `log.ndjson`. That record is what lets a killed run resume.

```mermaid
flowchart LR
    Find["<b>Find</b><br/>detect<br/>triage"] --> Build["<b>Build</b><br/>worktree<br/>setup<br/>build<br/>finalize<br/>commit"]
    Build --> Judge["<b>Judge</b><br/>gate<br/>review"]
    Judge -->|accept or reject| Record["<b>Record</b><br/>patch<br/>settle<br/>attest<br/>publish<br/>dispose<br/>report"]
    Build -. build failed .-> Record
```

| Phase | Steps | What happens |
|---|---|---|
| Find | `detect`, `triage` | The chore lists candidates and the triage agent picks one |
| Build | `worktree`, `setup`, `build`, `finalize`, `commit` | Dependencies are installed in a fresh worktree, Tirion writes the fix, and it is frozen as a commit |
| Judge | `gate`, `review` | The gate checks that exact commit. The reviewer is asked only when the gate is green |
| Record | `patch`, `settle`, `attest`, `publish`, `dispose`, `report` | The diff is saved, the decision is attested, and the worktree is cleaned up |

`finalize` runs only for chores that need it. `settle` runs only when a rejected change left a pull request open. `publish` runs only for an accepted change of `pr-babysitter`.

## The agents

Four AI workers take part in a run, and a separate chatbot answers questions afterwards.

| Agent | Runs on | What it does | What it cannot do |
|---|---|---|---|
| **Builder** | Tirion, Claude Sonnet 5.5 | Writes the fix in the worktree | Decide whether the fix is kept |
| **Triage** | Omega, with Claude Sonnet 5.5 | Picks the next candidate and skips proposals that were already rejected | Add a candidate or bring back one the rules skipped |
| **Reviewer** | Omega, with Claude Sonnet 5.5 | Looks for oversized changes, credentials, repeated diffs, weakened tests and unrelated edits | Approve anything the gate refused |
| **Reporter** | Omega, rules only | Writes the run's report and stores the outcome for the next triage | Change a decision |
| **Chatbot** | Gemini | Answers questions on the web page and Telegram | Start, change, approve or merge anything |

**Rules come first.** Triage and the reviewer start from fixed rules, and the model can only reorder what the rules kept or add a rejection. If the model is unavailable or its answer is unusable, the rules decide. The record names who decided in `triageDecidedBy` and `reviewDecidedBy`.

### Who talks to whom

```mermaid
sequenceDiagram
    participant H as Harness
    participant T as Triage (Omega)
    participant B as Builder (Tirion)
    participant G as Quality gate
    participant R as Reviewer (Omega)
    participant A as Attestation chain
    participant P as Reporter (Omega)
    H->>T: candidates
    T-->>H: one pick, using memory of past rejections
    H->>B: prompt, in a new worktree
    B-->>H: edited files
    H->>G: the exact commit
    G-->>H: green or red, with reasons
    opt gate is green
        H->>R: the diff
        R-->>H: no objection, or reject
    end
    H->>A: commit, gate result, decision
    H->>P: the finished record
    P-->>T: outcome, remembered for the next run
```

### How to run them

You do not start the agents one by one. The harness starts each one when its step comes.

| I want to | Command |
|---|---|
| Run every agent once, on one job | `node ops/cli.mjs run docs-drift` |
| Run them all night | `node ops/cli.mjs schedule docs-drift --hours 6 --every 20m --session night-1` |
| Run without model judgement in triage and review | `node ops/cli.mjs run docs-drift --rules-only` |
| Continue a run that was killed | `node ops/cli.mjs resume` |
| Start the Telegram chatbot | `node ops/cli.mjs assistant` |
| Start the web page and its chatbot | `node ops/web/server.mjs` |

`--rules-only` still uses Tirion to write the fix.

## Capabilities

What DevPal does today, written so you can check each line against the code. A chore is a kind of job: it supplies a detector, a description of a good fix and its own checks. The harness knows nothing about any specific chore, and [a test](ops/test/core-is-chore-agnostic.test.mjs) fails if that changes.

### The hackathon's nine chore ideas

The hackathon page lists nine ideas to start from. DevPal builds four of them, and each is narrower than the idea.

| Idea on the hackathon page | In DevPal |
|---|---|
| Dependency night watch | Built: [`dependency-watch`](ops/chores/dependency-watch/index.mjs) |
| Docs drift fixer | Built: [`docs-drift`](ops/chores/docs-drift/index.mjs) |
| Flaky test hunter | Built: [`flaky-hunter`](ops/chores/flaky-hunter/index.mjs) |
| Pull request babysitter | Built: [`pr-babysitter`](ops/chores/pr-babysitter/index.mjs) |
| Tech debt night crew | **Not built.** SonarQube judges DevPal's own changes; nothing works through its open issues |
| Issue triage desk | **Not built** |
| Overnight incident watcher | **Not built** |
| Alert triage desk | **Not built** |
| Config drift checker | **Not built** |

### What each chore does, and does not do

| Chore | What it does | What it will not do | How narrow it is | Used so far |
|---|---|---|---|---|
| `docs-drift` | Finds references in `docs/` that no longer match the code and corrects that document | Change code, change another document, or cut a page below 60% of its lines | One document per run. It checks `npm run` scripts, `src/` and `test/` paths and exported functions, not whether the prose is true | Ran all night: 18 attempts, all rejected |
| `dependency-watch` | Updates a vulnerable or outdated npm package. Vulnerabilities come from [OSV.dev](https://osv.dev), worst severity first | Take a release less than 7 days old, touch a version range, or hide a vulnerability that has no fix: that one is reported to you | One direct, exactly pinned package per run, in `package.json` and its lockfile | The gate accepted one real change on 22 December: `semver` 7.5.4 to 7.8.6, [pull request 97](https://github.com/Avishkar74/heyBoss/pull/97), left open for review and never merged |
| `flaky-hunter` | Runs each test file 5 times, and repairs a test that passes and fails on the same code | Change product code, skip a test, or remove or comment out an assertion | One test file per run, in `test/` only, with `node --test` | Unit tests only |
| `pr-babysitter` | When a test in `test/` fails on your open pull request, repairs the `src/` code behind it, and pushes to the same branch once the gate is green | Touch a fork, someone else's pull request or the default branch; edit a test or a workflow; force a push; merge. If it cannot tell why the check failed, it says so and does nothing | In this repository: `src/` code judged by `test/`, and nothing else. A failing test under `ops/test/` makes it hold, because the repair would be in the harness; so does any check that is not a `node --test` failure in a GitHub Actions log. The failure must also happen on your machine, and the pull request must change at most 6 code files | It has read four real failed jobs of this repository, all under `ops/test/`, so it would hold on each. The repair and push are unit-tested only, against a repository on disk |

### Limits that apply to all of them

- **One real change has been accepted.** On 22 December the gate accepted `semver` 7.5.4 to 7.8.6, [pull request 97](https://github.com/Avishkar74/heyBoss/pull/97), left open for review and never merged.
- **One repository.** The one it is connected to.
- **It runs on your own computer**, in a terminal that has to stay open. There is no hosted service.
- **One chore per run, or the `night-shift` rotation chore to take them in turn.** One change per cycle.
- **It tries again before it moves on.** When the gate could not judge a change, the same job is proposed again in the next cycle.
- **Without a pull request there is no SonarQube verdict**, so a change is refused unless `--propose` is used. With `--propose` and a pull request the analysis exists and the gate can finish, which is how the change accepted on 22 December was judged. For `pr-babysitter`, a repair is pushed only when the gate passes.
- **JavaScript and npm only**, and only Windows has been tried by hand.

### What makes it a system

| Part | What it does | Where |
|---|---|---|
| Gate | Counts a check that could not be computed as a refusal, never as a pass | [`gate.mjs`](ops/harness/gate.mjs), [tests](ops/test/gate.test.mjs) |
| Attestation chain | Records every decision with the hash of the one before it, so an edited entry shows | [`attest.mjs`](ops/harness/attest.mjs), [the chain](runs/attestations.jsonl) |
| Resume after a kill | Saves each step as it finishes. The same command with the same `--session` carries on | [`runrecord.mjs`](ops/harness/runrecord.mjs), [tests](ops/test/loop-resume.test.mjs) |
| Night schedule | Keeps the computer awake and writes a heartbeat every 5 minutes. If the provider refuses, the log says when and why | [`schedule.mjs`](ops/harness/schedule.mjs) |
| Omega agents | Triage, review and report, with memory across runs. None can approve what the gate refused | [`omega-agents.mjs`](ops/agents/omega-agents.mjs) |
| Morning report | Tells you what was kept, what was refused and why, what needs you, and which night you are reading | [`ops/report/`](ops/report/) |

## Quick start

For a machine that already has the [prerequisites](#prerequisites):

```powershell
git clone https://github.com/Avishkar74/heyBoss
cd heyBoss
npm ci --ignore-scripts
npm --prefix ops ci --ignore-scripts
copy .env.example .env.local
node ops/cli.mjs doctor
```

`doctor` checks everything in one pass. Each line is `[ok]`, `[FAIL]` with a `fix:`, `[not checked]` or `[off]`. When the required groups are ok, run one cycle and open the page:

```powershell
node ops/cli.mjs run docs-drift
node ops/web/server.mjs
```

The server prints a private link. Open that link in your browser.

## Setup guide

This is the short version. [docs/onboarding.md](docs/onboarding.md) covers every step with what success looks like and what to do when it fails. Allow about 25 minutes if you already have the accounts.

### Prerequisites

| Need | Why | Required |
|---|---|---|
| Windows with PowerShell | The only system DevPal has been run on by hand | Yes |
| Node 24, git, GitHub CLI (`gh`) | Runtime and repository access | Yes |
| Claude plan | Tirion and Omega use your plan sign-in | Yes |
| Tirion and Omega | The coding agent and the agent runtime | Yes |
| SonarQube Cloud account | The analysis the gate reads | Yes |
| Gemini API key | The chatbot | For chat |
| Telegram account | Briefing and chat on your phone | Optional |
| Google, Slack, Discord | Extra read-only sources | Optional |

```mermaid
flowchart LR
    A["<b>1. Install</b><br/>the code"] --> B["<b>2 and 3. Agents</b><br/>Claude, Tirion, Omega"] --> C["<b>4 and 5. Judge</b><br/>GitHub, SonarQube"] --> D["<b>6 and 7. Chat</b><br/>Gemini, Telegram"] --> E["<b>8. First run</b>"]
```

### Steps

**1. Install.** Run the first five commands of the [quick start](#quick-start). Your keys go in `.env.local`, which git ignores.

**2. Sign in to Claude.** Make sure `ANTHROPIC_API_KEY` is not set, because model judgement is refused while it is.

```powershell
claude auth login
claude auth status
```

The status must say `authMethod: claude.ai`.

**3. Install Tirion and Omega.** Install Tirion from its own install page, then install Omega and choose the `claude-code` backend:

```powershell
npm install -g @future-agi/omega
omega config
node ops/cli.mjs doctor --only tirion --only omega
```

**4. Connect GitHub.** Register an OAuth App on GitHub with **Enable Device Flow** ticked, and put its client id in `.env.local` as `NIGHTSHIFT_GITHUB_CLIENT_ID`. Then connect:

```powershell
node ops/cli.mjs connect github
```

**5. Set up SonarQube Cloud.** Import your repository at sonarcloud.io, put the organization and project keys in `sonar-project.properties`, and add a token as the GitHub Actions secret `SONAR_TOKEN`. Push once so that an analysis exists.

```powershell
node ops/cli.mjs doctor --only sonar
```

**6. Add Gemini.** Put your key in `.env.local`. Without it the page and the report still work, but questions are not answered.

```
GEMINI_API_KEY=your-key
```

**7. Add Telegram.** Create a bot with @BotFather, put its token in `.env.local` as `NIGHTSHIFT_TELEGRAM_TOKEN`, and send the bot one message. Then:

```powershell
node ops/cli.mjs setup --only telegram
node ops/cli.mjs report --to telegram --test
```

**8. Do a first run.** Try one cycle by hand before you leave it alone overnight:

```powershell
node ops/cli.mjs run docs-drift
node ops/cli.mjs report
```

### Running a night

```powershell
node ops/cli.mjs schedule docs-drift --hours 6 --every 20m --publish-manifest origin --session night-1
```

- Keep the laptop on and awake for the whole window.
- `--publish-manifest origin` pushes one line per cycle to a branch, so GitHub holds an independent record of the times.
- If the scheduler is killed, start it again with the same `--session`. It skips the cycles that finished.

## Command reference

All commands run from the repository root.

| Command | What it does |
|---|---|
| `node ops/cli.mjs doctor` | Checks the whole setup and prints a fix for each failure |
| `node ops/cli.mjs setup` | Guided setup. `--only <group>` does one part |
| `node ops/cli.mjs connect github` | Connects a repository through GitHub's device sign-in |
| `node ops/cli.mjs run <chore>` | Runs one cycle |
| `node ops/cli.mjs resume` | Continues a killed run |
| `node ops/cli.mjs schedule <chore> --hours <n> --every <time>` | Runs cycles for a number of hours |
| `&night=2026-12-19` at the end of the link the web page prints | Opens the page on the night that started on that date; the page and the chat both say which night it is |
| `node ops/cli.mjs report` | Prints the report. `--to telegram` sends it |
| `node ops/cli.mjs assistant` | Runs the Telegram chatbot |
| `node ops/web/server.mjs` | Runs the web page on `127.0.0.1:8787` |

<details>
<summary><b>Useful options</b></summary>

| Option | Works with | Effect |
|---|---|---|
| `--rules-only` | `run`, `resume`, `schedule` | Triage and review use fixed rules only |
| `--propose` | `run`, `resume`, `schedule` | Opens a pull request so SonarQube can analyse the change. Needs `NIGHTSHIFT_PROPOSE_TOKEN`. Never run against GitHub yet |
| `--session <id>` | `schedule` | Names the night, so it can be continued |
| `--publish-manifest <remote>` | `schedule` | Pushes one evidence line per cycle |
| `--only <group>` | `doctor`, `setup` | Limits the command to one part |
| `--probe` | `doctor` | Asks Omega one short question to prove the backend answers |
| `--test` | `report` | Sends one test line instead of the report |

</details>

<details>
<summary><b>Environment variables</b></summary>

They go in `.env.local`, which is never committed.

| Variable | Used for |
|---|---|
| `NIGHTSHIFT_GITHUB_CLIENT_ID` | Connecting GitHub |
| `GEMINI_API_KEY` or `NIGHTSHIFT_GEMINI_API_KEY` | The chatbot |
| `GEMINI_MODEL` | A Gemini model to use instead of the automatic choice |
| `NIGHTSHIFT_TELEGRAM_TOKEN` | The Telegram bot |
| `NIGHTSHIFT_PROPOSE_TOKEN` | Opening pull requests with `--propose` |
| `NIGHTSHIFT_GOOGLE_CLIENT_ID`, `NIGHTSHIFT_GOOGLE_CLIENT_SECRET` | Gmail and Calendar, read-only |
| `NIGHTSHIFT_SLACK_TOKEN`, `NIGHTSHIFT_DISCORD_TOKEN` | Slack and Discord, read-only |

</details>

## Morning report and chatbot

The report is built only from the run records and the attestation chain. The web page, the Telegram message and the chatbot all read from it. For the six-hour night it says:

> Nothing was kept: 18 attempts at one candidate, "Fix 3 drifted references in docs/api.md", all rejected.

- **Web page.** *Today* shows the briefing and *Reports* shows each night's changes, checks and proof. It listens on this computer only, and the private link stops working when the server restarts.
- **Telegram.** `report --to telegram` sends the briefing. `assistant` answers questions, but only in your own private chat. The log keeps message ids and topics, never the words.
- **Chatbot.** The assistant answers from the report and also from anything else in your request, such as general questions or small talk. It remembers the last eight exchanges.

```mermaid
flowchart LR
    Q["Your message"] --> G["Gemini<br/>with the report and<br/>the last 8 exchanges"]
    G --> K{"About the run?"}
    K -->|no| Send["Send the reply"]
    K -->|yes| C{"Numbers, names and<br/>commits in the report?"}
    C -->|yes| Send
    C -->|no, first time| G
    C -->|no, again| Refuse["Say it could not answer"]
```

> [!NOTE]
> General answers that are not about a run come from Gemini's own knowledge and are not checked. If Gemini cannot be reached, the chatbot says so. There is no canned backup answer.

If nothing ran in the last overnight window, the report shows the most recent session and says which one it is.

## Trust model

The gate runs these checks in order. The first failure ends the run and the change is discarded.

```mermaid
flowchart LR
    S["1. Scope"] --> I["2. Setup"] --> T["3. Tests"] --> A["4. SonarQube"] --> C["5. Chore checks"] --> V["6. Reviewer"] --> Accept(["Accept"])
    S -.-> Reject(["Reject"])
    I -.-> Reject
    T -.-> Reject
    A -.->|"red or no analysis"| Reject
    C -.-> Reject
    V -.-> Reject
```

| Check | Passes when |
|---|---|
| 1. Scope | Only the files the chore may change were changed |
| 2. Setup | A clean install works |
| 3. Tests | The existing test suite passes |
| 4. SonarQube | The quality gate passed for this exact commit |
| 5. Chore checks | The chore's own checks pass |
| 6. Reviewer | The reviewer agent has no objection |

The rules behind it:

1. **An agent's word is not evidence.** The builder's output is a commit, and only the gate's checks on that commit count.
2. **Missing means no.** If SonarQube has no analysis, or analysed a different commit, the change is refused and the reason is recorded.
3. **SonarQube is read from its public API.** The harness holds no Sonar token, runs no local scanner and leaves the built-in quality gate unchanged.
4. **Every decision is chained.** Each entry in `runs/attestations.jsonl` includes the hash of the one before it, so editing an old entry breaks the chain.
5. **Times are recorded elsewhere too.** With `--publish-manifest`, GitHub's own push times back up the log.

**Why the night was all rejections.** SonarQube Cloud's Free plan analyses only the main branch and pull requests. DevPal had not opened a pull request, so there was no analysis to read, and the gate refused each change.

## Security

- Secrets stay in `.env.local` and `~/.nightshift/connections.json`. Both are outside version control.
- Tests run with an allow-listed environment, so your secrets are not passed to them.
- Installs use `--ignore-scripts`, and a dependency must have been public for at least 7 days.
- Known secret values are removed from run records and reports.
- Chores cannot touch protected paths such as `test/`, `ops/`, `.github/` and the env files. The one exception is a test file that `flaky-hunter` is allowed to repair.

> [!WARNING]
> The builder is **not** isolated from your credentials. Tirion runs with your own configuration and could in principle read `.env.local`. Omega's sandbox also cannot block network access on Windows.

## Results and evidence

| Claim | Result | Where to check |
|---|---|---|
| Unattended run, the night of 19 December | 6 hours, 18 cycles, 0 accepted, 18 rejected | [`evidence/night-20261219-r4/`](evidence/night-20261219-r4/) |
| Attestation chain | 33 entries as committed on 19 December, verifies from a clone | [`runs/attestations.jsonl`](runs/attestations.jsonl) |
| Kill and resume | A real run was killed during the build and resumed without repeating finished steps | `node ops/demo/kill-resume.mjs` |
| Quality gate on main | OK, with 0 bugs, 0 vulnerabilities and 0 code smells | [SonarQube Cloud](https://sonarcloud.io/summary/new_code?id=Avishkar74_heyBoss) |
| Coverage on main | 92.4% on 22 December 2026 | [SonarQube Cloud](https://sonarcloud.io/summary/new_code?id=Avishkar74_heyBoss) |
| Judgement on 20 labelled cases | Rules alone 9 of 20, with the model 20 of 20 | [`runs/model-eval/`](runs/model-eval/) |

We wrote those 20 cases ourselves, to cover what the rules cannot see, and ran each once. They do not measure general accuracy. The full notes are in [evidence/README.md](evidence/README.md).

## Limitations

1. **One real change has been accepted, on 22 December 2026.** `semver` 7.5.4 to 7.8.6, [pull request 97](https://github.com/Avishkar74/heyBoss/pull/97), left open for review and never merged. Everything before that was refused.
2. **The six-hour night of 19 December tried one job 18 times.** It shows endurance and honest rejection, not variety.
3. **The builder shares your credentials.** See [Security](#security).
4. **Writes outside the worktree are not seen** by the scope check, and neither are files git ignores.
5. **When SonarQube has no analysis, the chore's own checks are skipped.** Scope and the test suite are then the only checks on what the diff contains. One cycle added a section nobody asked for, and scope passed it.
6. **The model used is not always the one configured.** In that night, 8 of 18 builds ran on Sonnet and 10 on Haiku. The cause is unknown.
7. **`flaky-hunter` and `pr-babysitter` are unproven** on real changes. `dependency-watch` produced one accepted change, on 22 December.
8. **Connecting GitHub works, but the token lapses.** It was connected on 19 December 2026, refused from 21 December, and connected again on 22 December. When the token is refused, `pr-babysitter` looks at nothing and says so, and `node ops/cli.mjs connect github --reauth` renews it. With a live token it still looks at nothing until one of your own pull requests has a failed check, because that is its only input. The automated tests use a fake GitHub.
9. **Telegram can get stuck** if it refuses the same reply every time. Raise the number in `runs/assistant/offset.json` by hand to move on.
10. **Mail and calendar are on the Today page and in its chat, once Google is connected.** The Telegram briefing does not include them. Mail is never read further back than three days, and only the newest 50 messages are shown in detail.
11. **Some tests prove less than they seem to.** The tree-kill test cannot tell the old code from the new, and `flaky-hunter` only counts assertions, which could be padded.
12. **Old run records may contain paths** from the author's computer, including the Windows user folder. They contain no credentials, email addresses or phone numbers.

## Development

```powershell
npm test
npm --prefix ops test
```

The first command tests the sample app, the second tests the harness, agents, chores and web page. [CI](.github/workflows/sonar.yml) runs both with coverage and a SonarQube analysis on every pull request and on main.

<details>
<summary><b>Repository layout</b></summary>

| Path | Contents |
|---|---|
| `ops/harness/` | The run loop, gate, attestation chain, worktrees, scheduler and redaction |
| `ops/agents/` | The three Omega agents and their model advisor |
| `ops/chores/` | One folder per chore |
| `ops/assistant/` | The chatbot, shared by the web page and Telegram |
| `ops/report/` | The morning report and its delivery |
| `ops/web/` | The web server and page |
| `ops/doctor/`, `ops/setup/`, `ops/connect/` | Setup checks, guided setup and GitHub sign-in |
| `ops/prompts/` | The prompts Tirion was given to build DevPal |
| `ops/test/` | Tests for everything in `ops/` |
| `src/`, `test/` | The sample app that the chores maintain |
| `runs/` | Run records and the attestation chain |
| `evidence/` | Published logs and technical notes |
| `voice/` | A voice experiment, parked and outside SonarQube's analysis |

</details>

**About the names.** The product is DevPal. The repository is still called heyBoss and the hackathon entry is called Nightshift. In the code, Nightshift is the name of the engine, so `NIGHTSHIFT_` variables, `.nightshift/` and `nightshift/` branches keep it.

## Roadmap

- [x] Run `--propose` for real: open a pull request, read SonarQube's verdict and record the pull request number (22 December 2026, pull request 97)
- [ ] Move on to a different job after one or two failed attempts
- [ ] Check that the model used is the model configured
- [ ] Run the chore's checks even when the analysis is missing

Network isolation on Windows is not planned.

## More documentation

| Document | What it covers |
|---|---|
| [docs/onboarding.md](docs/onboarding.md) | Full setup guide and troubleshooting |
| [evidence/README.md](evidence/README.md) | What was run and what it proves |
| [DEMO.md](DEMO.md) | Three-minute walkthrough |
| [SUBMISSION.md](SUBMISSION.md) | Hackathon write-up |
| [HANDOFF.md](HANDOFF.md) | Current status and decisions |

## License

[MIT](LICENSE)
