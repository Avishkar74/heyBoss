# Evidence and technical notes

The detail behind the [main README](../README.md): what was run, what it proves and what it does not.

- [What has actually been run](#what-has-actually-been-run)
- [Rules compared with the model](#rules-compared-with-the-model)
- [The briefing as data](#the-briefing-as-data)
- [What the Telegram log proves](#what-the-telegram-log-proves)
- [Connecting GitHub: what was proven](#connecting-github-what-was-proven)
- [Operational finding](#operational-finding-a-stale-shell-environment-changed-which-provider-an-agent-used)
- [Voice](#voice-parked-outside-sonar)
- [Per-file authorship](#per-file-authorship)

## What has actually been run

- **Six unattended hours** (session `night-20261219-r4`, 2026-12-19 20:21 to 02:21 IST): 18 cycles, no clock gap above the threshold, 72 heartbeats, 0 failed cycles, 18 attestations. All 18 were real builds on a single candidate (`docs/api.md`, three drifted references) and all 18 were rejected `static-analysis [unavailable]`. Logs: [`evidence/night-20261219-r4/`](night-20261219-r4/) (18 of 18 cycle logs match the manifest hashes on branch `nightshift/manifest-night-20261219-r4`). **Thin by design of the failure:** one candidate was retried 18 times, the same rejection each time, so the night shows endurance and honest rejection, not breadth.
- Builds ran on a different model than configured in part of that night: 8 of 18 on `claude-sonnet-5-5` and 10 on `claude-haiku-5-5`. Cause not established (intermittent; one flag-based sample was Sonnet). Recorded in HANDOFF.md.
- **Kill and resume, for real** (`node ops/demo/kill-resume.mjs`): a real CLI run killed with `taskkill /T /F` while Tirion has uncommitted edits; the resume skipped the four finished steps and reran build as attempt 2. `package.json` kept the same sha256 and mtime across ~270 polls. Evidence: `runs/demo/`. A step killed mid-run reruns from its start.
- Compressed scheduled runs with a kill and restart (`runs/compressed-1`, `runs/compressed-2`).
- A docs-drift candidate that also added an unrequested section: scope passed it, the chore check never ran because analysis was unavailable (limitation 5 in the main README).
- The attestation chain verifies: 33 entries, and anyone can check it from a fresh clone of this repository. Until 2026-12-20 the committed log held 9 entries while the operator's working copy held 33; the 24 later entries, including the six-hour night's 18, were committed after a scan for paths, names, emails and tokens found nothing.

## Rules compared with the model

**The comparison, honestly.** 20 labelled cases (8 triage, 12 review; `ops/demo/model-eval-cases.json`): the rules alone were right on **9 of 20**, the model-assisted agents on **20 of 20**, evidence in `runs/model-eval/2026-12-18T13-13-06-109Z.json`. Limits: we wrote the cases and gold answers (with Claude's help, the same family that answered), the set is small, each case ran once, and it targets what the rules cannot see, so 9 of 20 measures a deliberate blind spot, not the rules' accuracy on ordinary work. What Omega cannot do here: `omega agents run` does not accept the `claude-code` backend, so judgement is a spawned `omega chat` subprocess (slow, and not saved to Omega's own memory); the agent records each judgement itself.

## The briefing as data

The briefing is built once, as data, by `ops/report/briefing.mjs`: `{ generatedAt, window, note, verdict: { text, tone }, sections: [ { id, title, lines: [ { text, source: { kind, label, ref } } ] } ], unavailable }`. The Telegram message, the answers and the report command render from that one object, so the bot and the page cannot disagree. Every line carries the source it came from (`kind` is `run`, `attestation`, `chain`, `calendar` or `mail`; `label` is what a person reads, such as `Night report, 20 Dec` or `Chain, 33 records`; `ref` is a run id, an attestation seq, a calendar event id or a mail message id), and a line whose ref cannot be found in the record is dropped, not shown. Sections come in a fixed order: `yourDay` (calendar events with their times), `whileYouSlept` (mail count and senders), `highlights` (mail picked by a fixed word and organizer rule in the code, never by a model) and `overnight` (what the repo did, as above). A section with nothing to show, or whose source is not configured, is absent. When there is nothing at all, the briefing is one line, for example `Nothing was recorded for 2026-12-20 18:00 UTC to 2026-12-21 09:00 UTC.` The mail and calendar sections appear only when a caller passes the source results; no command fetches them yet.

## What the Telegram log proves

**What is and is not proven.** The report went through the bot (message ids 8-16 for the older long form, 19 for the briefing). Phone messages reached the listener and were answered: inbound 17 to outbound 18, 20 to 21, 22 to 23, 24 to 25 (topic `summary`, the briefing), 26 to 27, and 28 to 29 (topic `model`, answered by `gemini-3-flash-preview` after two retired models fell through). The journal stores ids and topics, never text, so what was asked and what was replied is not recorded; in particular it cannot be shown that the sentence typed for the briefing was literally "tell me in simple words". The bot token is part of Telegram's request URL (`/bot<token>/sendMessage`), so it is visible to anything on the machine that records full URLs. It lives only in `.env.local`.

The assistant answers from the last overnight window (it starts at 18:00 local time). When that window holds no runs it falls back to the most recent completed session, or failing that the latest attested run, and every reply says so on its first line, naming the session or run and its times; a silent fallback would misdescribe what it read.

Known weak spot, not fixed: if Telegram rejects a reply every time (for example the original message was deleted), the listener stops advancing on that message until `runs/assistant/offset.json` is raised by hand.

## Connecting GitHub: what was proven

`node ops/cli.mjs connect github` was run once against real GitHub on this machine on 19 December 2026: it wrote `.nightshift/connection.json` for Avishkar74/heyBoss, which only happens after GitHub accepts the token and returns the repository list. The stored token is no longer accepted (HTTP 401 on 21 December), so the flow is not proven working today, and every automated test uses a fake GitHub.

## Operational finding: a stale shell environment changed which provider an agent used

A long-lived terminal tab kept an environment from before `ANTHROPIC_API_KEY` was removed. In that tab `claude auth status` reported `authMethod: api_key`, Tirion failed intermittently with "isn't signed in", and Omega appeared to have no provider; a fresh tab reported `claude.ai` and both worked. The same effect reappeared this week: the Bash tool's environment read `api_key` while the terminal tabs read signed out and later `claude.ai`. The provider an agent runs on is a property of the shell, not the repository, and can change without any error. So every Tirion and Omega call is run from the operator's terminal and its provider and model line is quoted (a rule in `CLAUDE.md`), and the model advisor refuses to call Claude while the key variable is set. A check that Tirion is on the plan is not built.

## Voice (parked, outside Sonar)

A Python sidecar in `voice/` can speak the briefing and answer questions; it is ears and mouth only, and the text comes from the run record. The hotkey is the default trigger; the clap and wake-word triggers are **off by default** and were never confirmed against a real room (one real-room measurement never fired; measurements and the parked state are in HANDOFF.md). The Node-to-Python seam passed 4 of 4 synthetic end-to-end runs (`node scripts/voice-e2e.mjs`); no human confirmed hearing the output. This is not "works reliably". The Telegram assistant is the supported question path.

## Per-file authorship

Tirion wrote every shipped source file under `ops/`, `src/`, `voice/`, `scripts/` and `test/`; the operator's assistant wrote prompts (`ops/prompts/`), config, docs and workflow YAML and ran the gate. Early trust-story modules used Opus 5.5 (see `ops/reviews/opus-review.md` for the review that found two defects tests missed); from 2026-12-18 policy is Sonnet 5.5 at medium effort for everything, with a read-only Opus review only for changes to the gate, attestation or scope check. Each merged change records its Tirion model line in the commit message.
