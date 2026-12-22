# DevPal: chores that fix themselves, and a gate that doesn't believe them

> **Name.** The product is **DevPal**. The repository keeps its original name, heyBoss, and the hackathon entry keeps the name Nightshift. Inside the code, `Nightshift` stays as the name of the engine: the `NIGHTSHIFT_` environment variables, the `.nightshift/` folder, the `nightshift/` branch prefix and the file names under `ops/` are unchanged.

DevPal runs routine maintenance chores overnight on a repository. A chore finds something worth fixing, **Tirion** (the coding agent CLI) writes the change in a throwaway git worktree, **Omega** agents triage, review and report with memory that persists across runs, and a gate that no agent can influence decides whether the change is kept. Every decision, accept or reject, leaves a hash-chained attestation, and in the morning a short briefing arrives on Telegram, which you can ask follow-up questions.

**Where it stands, plainly.** It has run unattended for six real hours (18 cycles, no clock gap, all 18 recorded and attested), and the chain verifies. It has **never accepted a real change**: every decision it has made is a reject, because the harness has never opened the pull request that SonarQube Cloud needs in order to analyse a candidate (the step that does is built and merged behind `--propose`, but has never been run against GitHub) (see "The gate and the Free plan" and Limitations). The accept path is proven by unit tests with a fake analyser, not on a real change.

## The trust model (read this first)

The agent never certifies its own work. The gate does.

1. **Tirion proposes, it does not decide.** Its output is a commit in a worktree. Nothing it says counts as evidence.
2. **The gate decides**, in order: scope (only the chore's allowed files changed, protected paths untouched) → setup (`npm ci --ignore-scripts`, secrets stripped from the environment) → the existing test suite, unmodified → static analysis from SonarQube Cloud → the chore's own checks. The first red stage stops the run and the change is discarded cleanly.
3. **SonarQube Cloud is read, never trusted from local state.** The harness reads the public quality-gate result of the pull-request analysis that CI produced for the *exact commit* under judgement. No analysis, a different commit, or "Not computed" is a failure with the reason recorded. There is no token and no local scanner in the loop. The built-in "Sonar way" gate is untouched.
4. **The reviewer can only reject.** The Omega reviewer is consulted only on a green gate and can veto, never approve something the gate refused.
5. **Attestation.** Each decision appends `{commit, gate result, decision, previous hash}` to `runs/attestations.jsonl`, hashed with the previous entry; the verifier checks the whole chain. Rewriting history breaks it. The report prints the check ("Chain verified: 33 entries, 18 attested runs checked, 18 matching, 0 unreadable").
6. **Evidence is corroborated from outside.** Each scheduled cycle commits a manifest line and pushes it; GitHub's own push times are the independent trail. Pushes that touch only `runs/**` do not start the SonarQube job (workflow `paths-ignore`).

### The gate and the Free plan

SonarQube Cloud's Free plan analyses only the main branch, so a candidate change can only be judged once a pull request exists for it... Without it the gate records the condition as not computed and rejects the change; it never passes a change it could not judge. The main branch's own gate is read from Sonar's public API and is OK at the current head (see Numbers). DevPal's own code reached main only through pull requests whose Sonar analysis and CI both passed at the exact head commit.

### Security measures

- A dependency is only considered if its release is at least **7 days old**, re-checked against the registry at gate time. Installs use `--ignore-scripts`.
- The test environment is an allow-list (`ops/harness/env.mjs`): secrets are stripped.
- Tokens are never logged, attested or reported: redaction (`ops/harness/redact.mjs`) is value-based and applied at the report boundary and when run records are written.
- **Limitation, stated plainly:** the build step runs with the same Tirion configuration as the operator, which includes stored credentials. **Credential isolation between the build step and the credential store is not achieved.** Omega's sandbox cannot enforce network "none" on Windows.

## The chores and the loop

`detect → triage → worktree → setup → build → finalize → commit → gate → review → attest → dispose → report` (13 checkpointed steps in a resumable run record: `runs/<id>/state.json` plus an append-only fsynced `log.ndjson`). A chore supplies only a detector, a definition of a good change, and its own checks (`ops/chores/<name>/index.mjs`). The harness (`ops/harness/`) and agents (`ops/agents/`) never mention any chore; `ops/test/core-is-chore-agnostic.test.mjs` fails if chore vocabulary leaks in.

- **dependency-watch**: exact-pinned outdated dependencies; target at least 7 days old; checks the lockfile resolves it, only the public registry is used, no new install scripts appear, and the bump moves forward.
- **docs-drift**: references in `docs/` that no longer match the code. It is the chore that produces real changed lines for the gate to judge, and the one that ran overnight.
- **flaky-hunter**: finds flaky tests; unit-tested, never run on a real flaky repository through the real gate.

## What Omega does here (and does not)

Three Omega processes, started by `ops/agents/omega-agents.mjs` through the Omega SDK: **triage**, **reviewer**, **reporter**, with **society-scoped memory** that persists across runs (in the compressed run triage skipped `semver 7.5.4 -> 7.8.6` in every cycle because memory recorded that exact proposal as rejected earlier).

Triage and the reviewer take judgement from Claude Sonnet 5.5 on the Claude plan, through `omega chat --backend claude-code`; the model is asked a narrow question, its answer is validated, and the Omega agent applies it and keeps the record. A model answer never overrides the gate. **The deterministic rules remain the fallback**: if the model is unavailable, answers something unusable, or `ANTHROPIC_API_KEY` is set (which would bill a metered key instead of the plan), the rules decide and the record says so (`triageDecidedBy`, `reviewDecidedBy`).

**The comparison, honestly.** 20 labelled cases (8 triage, 12 review; `ops/demo/model-eval-cases.json`): the rules alone were right on **9 of 20**, the model-assisted agents on **20 of 20**, evidence in `runs/model-eval/2026-12-18T13-13-06-109Z.json`. Limits: we wrote the cases and gold answers (with Claude's help, the same family that answered), the set is small, each case ran once, and it targets what the rules cannot see, so 9 of 20 measures a deliberate blind spot, not the rules' accuracy on ordinary work. What Omega cannot do here: `omega agents run` does not accept the `claude-code` backend, so judgement is a spawned `omega chat` subprocess (slow, and not saved to Omega's own memory); the agent records each judgement itself.

## Setup guide

The full step-by-step guide, with what each step looks like when it worked and what to do when it does not, is in [docs/onboarding.md](docs/onboarding.md). The first minute:

Prerequisites: Windows with PowerShell (developed and run there), Node 24, git, the GitHub CLI (`gh`), and two CLIs, **Tirion** (`tirion`) and **Omega** (`npm install -g @future-agi/omega`), on a Claude plan signed in on the same shell (`claude auth status` must say `authMethod: claude.ai`).

1. **Clone and install**: `git clone https://github.com/Avishkar74/heyBoss`, then `npm ci --ignore-scripts` and `npm --prefix ops ci --ignore-scripts`.
2. **Check everything in one pass**: `node ops/cli.mjs doctor`. Each line is `[ok]`, `[FAIL]` with an exact `fix:`, `[not checked]` or `[off]`.
3. **Connect GitHub**: `node ops/cli.mjs connect github` (device flow; needs the client id of an OAuth App you register once, with *Enable Device Flow* ticked, in `.env.local` as `NIGHTSHIFT_GITHUB_CLIENT_ID`). **Run once against real GitHub on this machine on 19 December 2026**: it wrote `.nightshift/connection.json` for Avishkar74/heyBoss, which only happens after GitHub accepts the token and returns the repository list. The stored token is no longer accepted (HTTP 401 on 21 December), so the flow is not proven working today, and every automated test uses a fake GitHub.
4. **Run one cycle**: `node ops/cli.mjs run docs-drift` (add `--rules-only` to switch the model off).

SonarQube Cloud, Telegram, the phone page, Gmail, Calendar, Slack, Discord, running a night and troubleshooting are all in [docs/onboarding.md](docs/onboarding.md).

## The morning briefing and the Telegram assistant

`node ops/cli.mjs report` builds the report from run records and the attestation chain only, so it contains no free text from outside the record. The plain-text briefing leads with the verdict, then counts, the chain line, repeated identical outcomes collapsed into one line with a count, and a quiet note when a build needed a second attempt and then went through. Example, for the overnight run below:

> Nothing was kept: 18 attempts at one candidate, "Fix 3 drifted references in docs/api.md", all rejected. runs 18, accepted 0, rejected 18. Chain verified: 33 entries, 18 attested runs checked, 18 matching, 0 unreadable. Fix 3 drifted references in docs/api.md: rejected 18 times (Sonar had no pull request to analyse, and a missing analysis counts as a refusal), cycles 1-18.

The briefing is built once, as data, by `ops/report/briefing.mjs`: `{ generatedAt, window, note, verdict: { text, tone }, sections: [ { id, title, lines: [ { text, source: { kind, label, ref } } ] } ], unavailable }`. The Telegram message, the answers and the report command render from that one object, so the bot and the page cannot disagree. Every line carries the source it came from (`kind` is `run`, `attestation`, `chain`, `calendar` or `mail`; `label` is what a person reads, such as `Night report, 20 Dec` or `Chain, 33 records`; `ref` is a run id, an attestation seq, a calendar event id or a mail message id), and a line whose ref cannot be found in the record is dropped, not shown. Sections come in a fixed order: `yourDay` (calendar events with their times), `whileYouSlept` (mail count and senders), `highlights` (mail picked by a fixed word and organizer rule in the code, never by a model) and `overnight` (what the repo did, as above). A section with nothing to show, or whose source is not configured, is absent. When there is nothing at all, the briefing is one line, for example `Nothing was recorded for 2026-12-20 18:00 UTC to 2026-12-21 09:00 UTC.` The mail and calendar sections appear only when a caller passes the source results; no command fetches them yet.

`node ops/cli.mjs assistant` long-polls the same bot and answers as a chatbot with Gemini (needs `GEMINI_API_KEY`): it remembers the last turns, in memory only, and talks about other things too, but what it says about a run is held to the night's report: a reply with a number, name or commit that is not in the report is refused, never sent (`/help` and `/report` send fixed text). Only the configured private chat is answered (sender and chat id must both match); `runs/assistant/journal.jsonl` holds ids, topic and status, never message text. The send is plain text with no `parse_mode`; control and bidirectional-override characters are stripped.

**What is and is not proven.** The report went through the bot (message ids 8-16 for the older long form, 19 for the briefing). Phone messages reached the listener and were answered: inbound 17 to outbound 18, 20 to 21, 22 to 23, 24 to 25 (topic `summary`, the briefing), 26 to 27, and 28 to 29 (topic `model`, answered by `gemini-3-flash-preview` after two retired models fell through). The journal stores ids and topics, never text, so what was asked and what was replied is not recorded; in particular it cannot be shown that the sentence typed for the briefing was literally "tell me in simple words". The bot token is part of Telegram's request URL (`/bot<token>/sendMessage`), so it is visible to anything on the machine that records full URLs. It lives only in `.env.local`.

The assistant answers from the last overnight window (it starts at 18:00 local time). When that window holds no runs it falls back to the most recent completed session, or failing that the latest attested run, and every reply says so on its first line, naming the session or run and its times; a silent fallback would misdescribe what it read.

Known weak spot, not fixed: if Telegram rejects a reply every time (for example the original message was deleted), the listener stops advancing on that message until `runs/assistant/offset.json` is raised by hand.

## What has actually been run

- **Six unattended hours** (session `night-20261219-r4`, 2026-12-19 20:21 to 02:21 IST): 18 cycles, no clock gap above the threshold, 72 heartbeats, 0 failed cycles, 18 attestations. All 18 were real builds on a single candidate (`docs/api.md`, three drifted references) and all 18 were rejected `static-analysis [unavailable]`. Logs: `evidence/night-20261219-r4/` (18 of 18 cycle logs match the manifest hashes on branch `nightshift/manifest-night-20261219-r4`). **Thin by design of the failure:** one candidate was retried 18 times, the same rejection each time, so the night shows endurance and honest rejection, not breadth.
- Builds ran on a different model than configured in part of that night: 8 of 18 on `claude-sonnet-5-5` and 10 on `claude-haiku-5-5`. Cause not established (intermittent; one flag-based sample was Sonnet). Recorded in HANDOFF.md.
- **Kill and resume, for real** (`node ops/demo/kill-resume.mjs`): a real CLI run killed with `taskkill /T /F` while Tirion has uncommitted edits; the resume skipped the four finished steps and reran build as attempt 2. `package.json` kept the same sha256 and mtime across ~270 polls. Evidence: `runs/demo/`. A step killed mid-run reruns from its start.
- Compressed scheduled runs with a kill and restart (`runs/compressed-1`, `runs/compressed-2`).
- A docs-drift candidate that also added an unrequested section: scope passed it, the chore check never ran because analysis was unavailable (limitation 7).
- The attestation chain verifies: 33 entries, and anyone can check it from a fresh clone of this repository. Until 2026-12-20 the committed log held 9 entries while the operator's working copy held 33; the 24 later entries, including the six-hour night's 18, were committed after a scan for paths, names, emails and tokens found nothing.

## Numbers, with sources

| Claim | Number | Source |
|---|---|---|
| Main-branch gate | OK, 0 bugs, 0 vulnerabilities, 0 code smells | Sonar public API, main, analysed 2026-12-20 01:03 UTC at `dc8ac033a` |
| Coverage | 91.6% (12,910 lines to cover, 797 uncovered) | same analysis |
| Overnight run | 18 cycles, 0 accepted, 18 rejected | `evidence/night-20261219-r4/` (cycle logs), `runs/attestations.jsonl` (33 entries, committed) |
| Rules vs model | 9/20 vs 20/20 | `runs/model-eval/2026-12-18T13-13-06-109Z.json`, with the caveats above |

The figures move with every merge; the live Sonar dashboard is the one to check. Coverage covers the app and the harness (`ops/`); the Python voice code in `voice/` is **outside** Sonar's analysis and has its own unit tests. It was not added to make a number look bigger. One test is skipped by a platform condition (Windows vs POSIX file modes), and a different test is skipped on each platform, so no skip hides a failure.

## Limitations (read this before you trust anything above)

1. **The loop has never accepted a real change.** Every recorded decision is a reject. The propose step, which opens a pull request so SonarQube can analyse a candidate and a real accept could happen, is built and merged behind the `--propose` flag but has never been run against GitHub. Unavailability is proven; a quality rejection and an accept by the loop's own gate are not.
2. **One candidate repeated for the whole night.** The retry rule re-queued the same candidate after each retryable infrastructure rejection (limit 24), so 18 cycles tried one candidate 18 times. Diversifying after one or two attempts is a recorded fix, not built.
3. **The build step shares the operator's Tirion configuration, so credential isolation is not achieved.** The test environment is stripped, but the builder is not isolated from the credential store; it could in principle read `.env.local` by absolute path.
4. **Writes outside the worktree are invisible to the scope check**, as are files git ignores. The connection baseline and home anchor detect naive edits, not a hostile writer.
5. **When analysis is unavailable the chore check is skipped, so scope is the only guard on what a diff contains.** A cycle added an unrequested section that scope passed and the chore check never saw.
6. **The configured build model is not always the one used** (8 Sonnet, 10 Haiku in one night). A check that the reported model equals the configured one is not built.
7. **Dependency-watch never produced a change the gate could judge**, and the flaky-hunter has not run on a real flaky repository.
8. **Telegram:** the listener's stuck-offset weak spot above; the journal (`runs/assistant/journal.jsonl`) stores ids and topics only, so the words of a question and of its reply are not recorded.
9. The tree-kill test does not tell the old implementation from the new one; the fix rests on code reading and the real `taskkill` runs. The flaky-hunter's no-weakening check counts the words `assert` and `expect`, which a determined cheat could pad.
10. Run records and notes written before 21 December 2026 may contain absolute paths from the operator's machine, including the Windows user folder, and the repository handle. No credentials, tokens, keys, email addresses or phone numbers are included.

## Voice (parked, outside Sonar)

A Python sidecar in `voice/` can speak the briefing and answer questions; it is ears and mouth only, and the text comes from the run record. The hotkey is the default trigger; the clap and wake-word triggers are **off by default** and were never confirmed against a real room (one real-room measurement never fired; measurements and the parked state are in HANDOFF.md). The Node-to-Python seam passed 4 of 4 synthetic end-to-end runs (`node scripts/voice-e2e.mjs`); no human confirmed hearing the output. This is not "works reliably". The Telegram assistant is the supported question path.

## Operational finding: a stale shell environment changed which provider an agent used

A long-lived terminal tab kept an environment from before `ANTHROPIC_API_KEY` was removed. In that tab `claude auth status` reported `authMethod: api_key`, Tirion failed intermittently with "isn't signed in", and Omega appeared to have no provider; a fresh tab reported `claude.ai` and both worked. The same effect reappeared this week: the Bash tool's environment read `api_key` while the terminal tabs read signed out and later `claude.ai`. The provider an agent runs on is a property of the shell, not the repository, and can change without any error. So every Tirion and Omega call is run from the operator's terminal and its provider and model line is quoted (a rule in `CLAUDE.md`), and the model advisor refuses to call Claude while the key variable is set. A check that Tirion is on the plan is not built.

## Roadmap

Next, in order: run the propose step for real (it is built and merged behind `--propose` but never run against GitHub: open a pull request per candidate, read Sonar's real verdict, close it, attest the PR number); retry diversification; assert that the model used equals the model configured; run the chore checks independently of static analysis. Not planned: network isolation on Windows.

## Per-file authorship

Tirion wrote every shipped source file under `ops/`, `src/`, `voice/`, `scripts/` and `test/`; the operator's assistant wrote prompts (`ops/prompts/`), config, docs and workflow YAML and ran the gate. Early trust-story modules used Opus 5.5 (see `ops/reviews/opus-review.md` for the review that found two defects tests missed); from 2026-12-18 policy is Sonnet 5.5 at medium effort for everything, with a read-only Opus review only for changes to the gate, attestation or scope check. Each merged change records its Tirion model line in the commit message.

## Running the tests

```
npm test                        # the app
npm --prefix ops test           # the harness and chores
```

CI (`.github/workflows/sonar.yml`) runs both with coverage and the SonarQube analysis on every pull request and on main. Tirion's sandbox cannot run the full suite (it refuses temp-folder links), so CI is the clean full-suite verdict. See [DEMO.md](DEMO.md) for the three-minute walkthrough and [HANDOFF.md](HANDOFF.md) for current status. MIT licensed.
