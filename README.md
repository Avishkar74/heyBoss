# Nightshift: chores that fix themselves, and a gate that doesn't believe them

Nightshift runs routine maintenance chores overnight. A chore finds something worth fixing, **Tirion** (the coding agent CLI) writes the change in a throwaway git worktree, **Omega** agents triage, review and report with memory that persists across runs, and a gate that no agent can influence decides whether the change is kept. Every decision, accept or reject, leaves a hash-chained attestation. A real team could leave it running because the part they would have to trust is small, deterministic and checked from outside the machine.

Two chores ship on the same harness: **dependency-watch** and **docs-drift**. The harness (`ops/harness/`) never mentions either; a test (`ops/test/core-is-chore-agnostic.test.mjs`) fails if chore vocabulary leaks into it.

## The trust model (read this first)

The agent never certifies its own work. The gate does.

1. **Tirion proposes, it does not decide.** Its output is a commit in a worktree. Nothing it says counts as evidence.
2. **The gate decides**, in order: scope (only the chore's allowed files changed, protected paths untouched) → setup (`npm ci --ignore-scripts`, secrets stripped from the environment) → the existing test suite, unmodified → static analysis from SonarQube Cloud → the chore's own checks. The first red stage stops the run and the change is discarded cleanly.
3. **SonarQube Cloud is read, never trusted from local state.** The harness reads the public quality-gate result of the pull-request analysis that CI produced for the *exact commit* under judgement. No analysis, a different commit, or "Not computed" is a failure with the reason recorded. There is no token and no local scanner in the loop. The gate is not weakened: the built-in "Sonar way" gate is untouched.
4. **The reviewer can only reject.** The Omega reviewer is consulted only on a green gate and can veto, never approve something the gate refused.
5. **Attestation.** Each decision appends `{commit, gate result, decision, previous hash}` to `runs/attestations.jsonl`, hashed with the previous entry; the verifier checks the whole chain. Rewriting history breaks it.
6. **Evidence is corroborated from outside.** Each scheduled cycle commits its log and pushes it. GitHub's own push times (`GET /repos/<repo>/activity`, server-side, not our clock) are the independent trail: for the compressed run, cycle commits stamped 21:54:03, 21:56:33 and 21:59:13 by the harness were recorded by GitHub at 21:54:07, 21:56:36 and 21:59:16. Pushes that touch only `runs/**` do not start the SonarQube job (workflow `paths-ignore`), so a log-only commit gets a server timestamp without a pointless analysis.

### Security measures

- A dependency is only considered if its release is at least **7 days old**, re-checked against the registry at gate time.
- Installs use `--ignore-scripts`; a bump that adds install scripts is rejected by a chore check.
- The test environment is an allow-list (`ops/harness/env.mjs`): secrets are stripped.
- **Limitation, stated plainly:** the build step runs with the same Tirion configuration as the operator, which includes stored credentials, so isolation between the build step and the credential store is not achieved in this environment. That is a documented limitation, not a claim of isolation.
- Omega's sandbox cannot enforce network "none" on Windows, so the agents run governed but not network-isolated here.

## What Omega does here (and does not)

Three Omega processes, started by `ops/agents/omega-agents.mjs` through the Omega SDK: **triage**, **reviewer**, **reporter**. They are governed Omega agent processes with **society-scoped memory** that persists across runs (the proof: in the compressed run, triage skipped `semver 7.5.4 -> 7.8.6` in every cycle because memory recorded that exact proposal as rejected earlier; reports are written by the reporter agent).

**Triage and the reviewer take judgement from Claude Sonnet 5.5, on the Claude plan, through Omega.** The model comes from `advisor.model` in `ops/nightshift.config.json` (Opus is refused inside a run); `ops/agents/model-advisor.mjs` runs one `omega chat --backend claude-code` turn per question and reads the provider that Omega itself reports (api `claude-code.cli`). The Omega agent keeps the decision, the memory and the record: the model is asked a narrow question (which of the candidates the rules already kept to work on first; whether a diff that already passed the gate weakens a check), its answer is validated, and the agent applies it. A model answer never overrides the gate: the reviewer is consulted only after a green gate and can only add a rejection, and triage only reorders candidates the rules kept. **The deterministic rules remain as the fallback**: if the model is unavailable, times out, answers something unusable, or `ANTHROPIC_API_KEY` is set (which would silently bill a metered key instead of the plan, see the operational finding below), the rules decide and the record says so. Every attestation entry carries who decided each stage (`triageDecidedBy`, `reviewDecidedBy`: `model`, `rules` or `model+rules`) and the model's reported provider, and the morning report prints it. `--rules-only` (or `NIGHTSHIFT_RULES_ONLY=1`) switches the model off.

**The comparison, honestly.** We ran 20 labelled cases (8 triage, 12 review; `ops/demo/model-eval-cases.json`) through the rules alone and through the model-assisted agents, on the real route: the rules were right on **9 of 20** (45%, including 6 wrong approvals of changes that remove an assertion, skip a test, delete a test file, hide an auth bypass, exclude everything from analysis or add a suppression), the model-assisted agents on **20 of 20**, with no model failures. The evidence, with every reply and the provider line, is `runs/model-eval/2026-12-18T13-13-06-109Z.json`. Read it with these limits: the cases and the gold answers were written by us (and the labelling was done with Claude's help, the same model family that answered), the set is small, each case ran once, and it was built around what the rules cannot see (they have no notion of a security fix, a weakened assertion or an unrelated change), so 9 of 20 measures a deliberate blind spot, not the rules' accuracy on ordinary work. The rules still do the work they are good at (budgets, repeated proposals, a credential pattern), which is why they stay.

## The loop

`detect → triage → worktree → setup → build → finalize → commit → gate → review → attest → dispose → report`. A chore supplies only a detector, a definition of a good change, and its own checks (`ops/chores/<name>/index.mjs`). Each stage is a checkpointed step in a resumable run record (`runs/<id>/state.json` plus an append-only fsynced `log.ndjson`).

- **dependency-watch** finds exact-pinned outdated dependencies, picks a target at least 7 days old, and checks the lockfile resolves it, only the public registry is used, no new install scripts appear, and the bump moves forward.
- **docs-drift** finds references in `docs/` that no longer match the code and fixes them; it is the chore that produces real changed lines for the gate to judge.

## Resumable, schedulable, killable

```
node ops/cli.mjs run <chore> [--run-id <id>]
node ops/cli.mjs resume [<runId>]
node ops/cli.mjs schedule <chore> --hours <n> --every <90s|30m|2h> [--publish origin] [--session <id>]
```

- **Kill and resume, demonstrated for real** (`node ops/demo/kill-resume.mjs`): a real CLI run, killed with `taskkill /T /F` while Tirion has uncommitted edits in the worktree; the resume skipped the four finished steps and reran build as attempt 2. The no-redo claim is checked by file facts: `package.json` has the same sha256 at the kill and in the final commit and its mtime did not change over ~270 polls at 50 ms (only `package-lock.json` changed, regenerated by the harness). Evidence: `runs/demo/`.
- **Scheduler**: cycles are checkpointed steps; a killed scheduler restarted with the same session skips finished cycles and never repeats one; a failed cycle is recorded and the schedule continues. Evidence: `runs/compressed-1` (three cycles, killed between cycle 2 and 3, restarted; cycle 3 ran once) and `runs/compressed-2` (a docs-drift cycle reached the build step and a real Tirion commit), each with every cycle's own folder.

## Per-file model policy

Tirion wrote every shipped source file under `ops/`; I (the operator's assistant) wrote only prompts, config, docs and workflow YAML and ran the gate and tests. No global model was pinned. Trust-story modules were produced with Opus 5.5 stated explicitly (`--build-base-model claude-opus-5-5`); plumbing was left to Tirion's own choice (it chose Opus 5.5 in every recorded case).

| Files | Model |
|---|---|
| `harness/runrecord`, `loop` (v2), `schedule`, `sonar` (v2), `agents/omega-agents`, both chores, `demo/kill-resume` (partly) | Opus 5.5 (stated or chosen, completion line recorded) |
| `cli`, `chores/index`, publish step | Opus 5.5 chosen by Tirion |
| `harness/attest`, `gate`, `worktree` (regenerated after review), `util` (tree-kill edit), `chore.pathMatches` and `sonar.evaluateProjectStatus` (targeted edits) | Opus 5.5 (stated), prompts 31-34 name the defects an Opus review found (`ops/reviews/opus-review.md`) |
| `harness/builder`, `env`, `chore` (rest), `util` (rest) | Haiku 5.5 first generation; **reviewed on Opus 5.5 and accepted as correct** (builder, env); `env` leaves `USERPROFILE`/`APPDATA` visible to test children, so credentials on disk are not hidden from them (see the limitation above) |
| `agents/win-fsync-shim` | Haiku 5.5 (Tirion's choice) |
| `ops/test/*` (older files) | hand-written oracle tests from the first pass, to be replaced; the new test files for runrecord, schedule, loop-resume, cli and sonar are Tirion-written |

## What has actually been run

- Kill-and-resume with a hash-checked no-redo verdict (`runs/demo/`).
- Compressed scheduled runs with a real kill and restart, per-cycle evidence and GitHub-side push times (`runs/compressed-*`).
- A docs-drift cycle that reached the build step, produced a real Tirion commit, and was judged by the gate: scope, setup and tests passed; static analysis was *unavailable*, so the decision was reject.
- The attestation chain verifies.

## The morning report and its delivery

`node ops/cli.mjs report` builds the report from the run record and the attestation chain only (decisions, reasons, ids, counts), so it contains no free text from outside the record. Telegram is the only delivery channel. Slack and Discord are read sources for the report, not places it is sent. The send is plain text with no `parse_mode`, so Markdown or HTML-looking text in a report shows literally and cannot create formatting or a link. Control and bidirectional-override characters are stripped first.

Delivery was proven on 2026-12-18 through the same command a real night uses: `report --test --to telegram` returned Telegram message id 3 (HTTP 200), and the full report returned message id 4. The journal in `runs/morning/deliveries.jsonl` records the ids, and the report id in the journal is the hash of the exact report the dry-run payload shows for the same record. What this does not prove: that the text arrived intact on the phone (the ids show Telegram accepted it), and nothing has yet been delivered by an unattended night run.

One property of Telegram's Bot API cannot be avoided: the bot token is part of the request URL (`/bot<token>/sendMessage`). The harness never logs, journals or reports it, and its redaction covers it, but it is in the URL and therefore visible to anything that records full request URLs on this machine, such as a proxy. The token comes only from `.env.local`, which is not committed.

## The voice layer (Python sidecar outside Sonar, Node bridge inside it)

A Python sidecar in `voice/` speaks the morning briefing and answers follow-up questions. It is ears and mouth only: the briefing text is generated from the run record (`voice/briefing.py`), never softer than the record, and answers come from the record by rules (`voice/answers.py`) or the sidecar says "I don't have that." The default trigger is the hotkey (Ctrl+Alt+J); a clap or wake-word trigger exists but is experimental and off by default (see "Voice trigger: experimental, disabled by default" below), so nothing the default path hears can start it. If the hotkey is unavailable the sidecar says so and falls back to typed commands, never to the clap.

What is checked and how: the harness (JavaScript under `ops/` and `src/`, including the Node bridge `src/voice/bridge.mjs`) is gate-checked by SonarQube Cloud. **The Python voice code in `voice/` sits outside the Sonar analysis; it is covered by its own unit tests (`python -m unittest discover -s voice/tests -t .`), not by Sonar.** It was not added to the analysis to make a number look bigger.

Reports stay clean on the way to the voice: every string in the morning report is redacted at the report boundary (`redactReport`, value-based, applied before the markdown, the `--json` file and delivery are produced), and corrupt files are reported with a fixed reason that quotes nothing from the file. Redaction also happens when run records are written, so this is defence in depth, not a single point.

Setup on Windows, safe to re-run (it says what it downloads):

```
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

End-to-end check of the Node-to-Python seam with no microphone and no speakers, run by hand and not part of `npm test` (CI has no venv, models or audio stack). The input is synthetic (clap noise bursts plus Piper speech), not a recording, and the audio output is discarded:

```
voice\.venv\Scripts\python.exe -m voice.tools.make_wake_and_ask   # once
node scripts/voice-e2e.mjs                                         # voice-e2e: PASS or FAIL <reason>
```

What the end-to-end check proves, and what it does not: `node scripts/voice-e2e.mjs` passed 4 of 4 runs on this laptop with the real Node bridge, the real sidecar, Piper and Whisper. It proves the state machine and the JSON-lines seam (trigger, briefing, question, answer, done) with input from a WAV and output discarded. It does not prove real playback timing, a real microphone or a real clap.

What is not proven yet:
- The clap-to-first-audio acceptance (under 1.5 s) was never measured: no five-round result exists, and `voice/live_test_result.json` is not committed. The audio trigger is parked, so this is a known limitation, not a pending claim.
- The clap detector was tuned on synthetic clap audio (`voice/tools/make_clap_fixtures.py`) and is not confirmed against a real room; the one real-room measurement is below and it never fired. It is not "works reliably".
- `hello.wav`, `question.wav` and `wake_and_ask.wav` are synthetic fixtures (Piper speech, generated noise), not recordings of a person.
- No human has yet confirmed hearing the output; timings only show audio was handed to the sound device.
- `piper-tts` 1.9.2 is a recorded exception to the 7-day minimum release age (HANDOFF.md). All other pins, direct and transitive, are in `voice/constraints.txt`, a freeze of the working environment.
- The sidecar's microphone fallback (hotkey, then commands only) is covered by unit tests with fakes, not by a run against a blocked microphone.

## Doctor: check every prerequisite in one pass

```
node ops/cli.mjs doctor              # everything, live
node ops/cli.mjs doctor --offline    # no network; network checks say "not checked"
node ops/cli.mjs doctor --probe      # also asks Omega one short question to prove it answers on the Claude plan
node ops/cli.mjs doctor --only slack --json
```

Each line is `[ok]`, `[FAIL]` with an exact `fix:`, `[not checked]` with how to check it, or `[off]` for an optional integration that is not configured. A line is `[ok]` only if this run saw the thing working: a configured Omega backend is *not checked* until `--probe` proves it, and the doctor never sends a message to anyone. It covers Tirion (signed in to the Claude plan, and no `ANTHROPIC_API_KEY` that would bill a metered key), Omega, SonarQube Cloud (project, workflow, analysis, the `SONAR_TOKEN` repository secret), GitHub, Telegram, Slack, Discord, Gmail and Calendar. We tested it by breaking each prerequisite on purpose; the table is in `ops/reviews/doctor-break-evidence.md`, with what could not be broken safely. Run it in the same terminal you run Tirion in: from a shell without the Tirion provider profile it correctly turns red.

## Setup wizard: connect everything, refusing anything it cannot verify

```
node ops/cli.mjs setup                          # every group, in order
node ops/cli.mjs setup --only slack --reconfigure
NIGHTSHIFT_SETUP_SLACK_TOKEN=... NIGHTSHIFT_SETUP_SLACK_CHANNEL_ID=... node ops/cli.mjs setup --only slack --reconfigure --from-env
```

Telegram, Slack, Discord and Google (Gmail and Calendar) are collected here; GitHub runs the device-flow `connect github`. The wizard asks the doctor's own checks, live, about each candidate **before** writing anything: a wrong token, a channel the bot cannot read or an offline network means nothing is saved and the line says what is wrong. Secrets are typed with echo off and written only to the git-ignored `.env.local`; channel ids go into `ops/nightshift.report.json`. After writing it checks again from disk and rolls back if that fails, and it prints "setup complete" only when a final pass saw every selected group working. It never sends a message. What it cannot do for you it says and stops: the SonarQube Cloud project and its `SONAR_TOKEN` secret, the Claude plan sign-in (`claude auth login`) and the OAuth App client id each print numbered steps. Evidence of each refusal on the real APIs, and what is only proven by tests, is in `ops/reviews/setup-break-evidence.md`.

## Voice trigger: experimental, disabled by default

**State: parked, by decision.** The double-clap and wake-word triggers are kept in the repository but are off by default. The default trigger is the hotkey (Ctrl+Alt+J), and the default path does not listen to the microphone for a trigger, so it cannot fire on speech or on any sound. To try the experimental trigger: `python -m voice.main --trigger clap --experimental-audio-trigger` (or `VOICE_EXPERIMENTAL_AUDIO_TRIGGER=1`); `python -m voice.live_test` and `--diagnose` are explicit experiments and enable it themselves. Without the opt-in, asking for clap or wakeword is refused with a stated reason and the hotkey is used.

**What was measured** (one laptop, Intel microphone array, one room, 2026-12-19; raw runs committed in `voice/live_diagnostic_claps.json`, `voice/live_diagnostic_snaps.json`, `voice/live_diagnostic_crossings.json`):
- Room noise floor 0.000194 rms (0.000179 on the last run). A real clap peaked at rms 0.0139 (peak 0.0556), a ratio of 0.70 to the fixed 0.02 floor, so the first live clap test never fired. The floor was the problem, not the microphone: the Windows input level moved when he clapped.
- Snaps: mostly 0.005 to 0.012 rms, with one hard first snap at rms 0.125 (peak 0.766).
- **Where it was parked:** the last diagnostic gave `ABOVE THRESHOLD` with **1 crossing, 0.04 s over**. That means it heard a single snap, not a broken pair. The crossing dump shows the snaps are not merged: at the probe level (20 times the room noise) the two snaps of a pair are separate runs about 0.32 s apart. The second snap of a pair (about 0.011 rms) stays under the 0.02 floor, so only one transient of the pair counts. The next step is therefore a floor derived from the measured noise and snap levels, not a lower guess.
- A synthetic test showed a low threshold would make the old detector fire on typing (6 times in 12 seconds of simulated key clicks), so the trigger ignores a burst of more than three transients (`QUIET_SECONDS` 0.7, `MAX_RUN_TRANSIENTS` 3), at a cost of about 0.7 s before the event arrives. That test uses synthetic clicks, not a real keyboard.

**Known limitation, written down:** the threshold is not re-derived from these measurements, the detector is not confirmed against a real room, no five-round latency exists, and the speech false-trigger rate at a lowered threshold is only tested on synthetic speech (numbers in HANDOFF). Next step if it is resumed: derive the floor as a stated multiple of the measured noise floor, test monotonicity in the noise floor, rerun `python -m voice.live_test --diagnose` for snaps and claps, then the five-round test.

## Register the GitHub OAuth App (once, by the operator)

`node ops/cli.mjs connect github` signs in with GitHub's device flow, which needs the client id of an OAuth App. It needs no client secret. **This is the one path nobody has exercised against real GitHub yet: every test of it uses a fake GitHub.** Register the app once:

1. On github.com, signed in as the account that will own the app: Settings, Developer settings, OAuth Apps, New OAuth App.
2. Application name: `Nightshift` (any name; users see it on the device page).
3. Homepage URL: `https://github.com/Avishkar74/heyBoss` (any URL you control).
4. Authorization callback URL: the same URL. The device flow never uses it, but the form requires one.
5. Tick **Enable Device Flow**, then Register application.
6. Copy the **Client ID** (it is not a secret). Do not generate a client secret.
7. Put `NIGHTSHIFT_GITHUB_CLIENT_ID=<the id>` in the git-ignored `.env.local`, or pass `--client-id <the id>`.
8. Run `node ops/cli.mjs connect github`. It asks for the `repo` scope (private repositories and pull requests), shows a code, and waits while you enter it at https://github.com/login/device. The token is written to `.env.local` and never printed.

If the live run fails, the printed reason is the finding: write it down here instead of retrying until it works.

## Limitations (read this before you trust anything above)

These are the weaknesses a sceptical reader would find. We list them first.

1. **Coverage is 90.2 percent by SonarQube Cloud's count, as of commit df53124 (main, analysed 2026-12-18 23:33 UTC, read from Sonar's API on 2026-12-19).** The main-branch gate passes at that commit with 90.2% coverage over 7,587 lines to cover (572 uncovered), 0 bugs, 0 vulnerabilities and 0 code smells. The figure moves with every merge (it read 86.5% at 20bbe66, 87.0% at 7613db6, 87.5% at fd475ed, 88.2% at 5f62689, 88.5% at 1623ead and 89.2% at 75b03e9) and the live number on the Sonar dashboard is the one to check, not this sentence. It covers the app and the harness (`ops/agents`, `ops/chores`, `ops/harness`, `ops/report`, `ops/connect`, `ops/demo`, `ops/cli.mjs`). It is not 100% and we do not round it up. Widening the scope to `ops/report` turned main red once (1 bug, 2 code smells in the report code); the findings were fixed in code and the gate went green again, with no suppression and no change to the gate. `ops/demo/kill-resume.mjs` is a manual demo run against real Tirion and is not tested end to end. **One test is skipped, by a platform condition, and it is not the same test everywhere:** the harness suite (`ops/test`) reports 475 tests, 474 passing, 0 failing, 1 skipped on the Windows development machine at commit 4c18921 and later (counts move with every merge: it was 404 at 1623ead). On the Linux CI runner the skipped test is "on win32 the profile directories point at a fresh temp profile" (`ops/test/env-posix.test.mjs`), which only applies on Windows. On a Windows machine the skipped test is "the store file is created with mode 0o600" (`ops/test/sources.test.mjs`), which only applies where POSIX file modes exist. Each condition is true on the platform it is written for, so no skip hides a failure and no test is skipped to get a green result. The Python voice suite (65 tests) is run by hand and is not in Sonar's scope.
2. **What the gate has and has not shown.** SonarQube Cloud's quality gate, run by CI, rejected our own code twice (the first analysis of `ops/` on pull request 2, and then main itself with 2 bugs, 4 vulnerabilities and 4 code smells); every finding was fixed in the code, with no suppressions and no change to the gate, and the gate then passed. That is a quality rejection and a pass by Sonar's gate on this repository. The harness's own loop is different: it has never *accepted* a real change. Every decision it has recorded is a reject, either because the build failed or because the static-analysis stage was unavailable (a branch cannot be analysed on the free plan; only pull requests and main are). Its accept path is exercised by unit tests with a fake analyser, not shown on a real change, and the harness does not yet open the pull request that would let a real accept happen. Unavailability is proven; a quality rejection by the loop's gate and an accept by the loop's gate are not.
3. **The build step shares the operator's Tirion configuration, so credential isolation is not achieved.** The build step runs with the same Tirion configuration as the operator, which includes stored credentials. The test environment is stripped (secrets removed, a fresh empty home and profile directory, `--ignore-scripts`), but the builder itself is not isolated from the credential store. This is a documented limitation, not a claim of isolation. The `.env.local` file is gitignored and never in a worktree, but the builder could in principle read it by absolute path.
4. **Writes outside the worktree are invisible to the scope check.** The gate's scope stage looks at what changed in the git worktree. A builder that writes a file elsewhere on the machine, or a file git ignores, is not seen by it. The same applies to the connection checks: the run baseline (`connect-baseline.json` under `runs/`) and the home anchor (`.nightshift/connect-anchor.json`) detect accidental or naive edits to the connection and config files, not a hostile writer, because a build that can write outside its worktree can rewrite those files and the matching hashes.
5. **The tree-kill test does not tell the old implementation from the new one.** `ops/test/util-treekill.test.mjs` passes on the earlier implementation that killed only the direct child, so it does not prove the fix. The fix rests on reading the code and on the real `taskkill` kills in the kill-and-resume demo.
6. **Dependency-watch never produced a change the gate could judge.** Its first runs ended in `build-failed`, and in the compressed runs Omega's memory skipped every candidate. Its accept path was never shown on a real change. The docs-drift chore reached the build step once with a real Tirion commit; the gate rejected it because static analysis was unavailable. The flaky-test hunter is unit-tested and has not been run on a real flaky repository through the real gate with its narrow exemption on.
7. **When static analysis is unavailable the chore check is skipped, so scope is the only guard on what a diff contains.** Without a propose step there is no SonarQube analysis of a candidate, so the static-analysis stage is `unavailable`, the chore's own checks are then `skipped`, and the scope check only judges which files were touched. A proving cycle (`prove-20261219`) was asked to fix three drifted references in `docs/api.md`, made them, and also added an unrequested "Voice bridge" section; scope passed it and the chore check never ran. The run was rejected anyway, because an unavailable analysis is a failure, but the gate would not have caught the addition on its own. This is the argument for the propose token, which would give the gate a real analysis to judge. Detail in HANDOFF.

Smaller edges:

- **Six hours unattended has not been run.** It can only be claimed after six real hours pass. Today it is "designed, compressed run demonstrated". The log will live in `runs/` with GitHub-side push times.
- A step killed mid-run reruns from its start, so only *completed* steps are skipped and steps must be safe to run twice. The gate checkpoints as one step.
- The flaky-test hunter's no-weakening check counts the words `assert` and `expect`, which a determined cheat could pad. Its stable-runs and same-test-names checks carry the weight.
- Omega's model judgement runs by spawning `omega chat` as a subprocess, because `omega agents run` does not accept the `claude-code` backend. It depends on the operator's local Claude login, it is slow (seconds per call), and the model turn is not saved to Omega's own memory (Omega reports `memoryWarning: not saved to project memory`); the agent records each judgement in its own memory and in the attestation instead.
- Omega's sandbox cannot enforce network "none" on Windows.

## An operational finding: a stale shell environment changed which provider an agent used

This is the kind of failure the project exists to catch, and it happened to us. A long-lived terminal tab inherited an environment from before a credential variable was removed. Everything started from that tab silently kept the old environment, and one cause produced two different symptoms:

- **Tirion's intermittent sign-in failures.** The same Tirion command failed with "isn't signed in" and "This Claude plan is unavailable" in one session and worked later. In the stale tab `claude auth status` reported `authMethod: api_key` with `apiKeySource: ANTHROPIC_API_KEY`, not the Claude plan.
- **Omega's apparent lack of a model provider.** `omega doctor` and `omega auth status` reported no connected provider and 35 unconfigured vendors, and an earlier check from a different shell concluded Omega had nothing to reason with. Omega's configuration in fact names the `claude-code` backend (`~/.omega/config.json`: `"backend": "claude-code"`, `"model": "claude-opus-5-5"`), which borrows whatever login the local `claude` CLI holds and stores no token of its own. So Omega's answer depends on the shell's Claude login, and a check run in the wrong shell gives the wrong answer.

Confirmed from a fresh shell: after the variable was removed and a new terminal tab was opened, `claude auth status` reported `authMethod: claude.ai` with a Pro subscription, and Omega's `claude-code` backend then answered a real triage decision (`providerId: claude-code:claude-opus-5-5`, `api: claude-code.cli`). Omega's own `omega doctor` and `omega auth status` read the same in the fresh tab as in the stale one ("none connected"), because that backend stores no token of its own; the difference was in which login the local `claude` CLI held.

What we take from it: the provider an agent runs on is a property of the shell environment, not of the repository, and it can change without any error. Two checks come out of this. First, every Tirion and Omega call is run from the operator's terminal and its provider and model line is quoted, so the provider is visible and not assumed (this is a rule in `CLAUDE.md`). Second, after changing credentials, open a fresh shell and confirm `claude auth status` before trusting any result from a long-running tab. We did not detect this automatically, and the harness still has no general check that the provider matches the one the operator intended. What we added afterwards is narrow: the model advisor refuses to call Claude when `ANTHROPIC_API_KEY` is set (that variable is what shadowed the plan login), the run prints which mode it is in, and each attestation records who decided. Tirion's provider is still only visible because the operator quotes the completion line; a check that Tirion is on the plan is not built.

## Running it

```
npm test                        # the app
npm --prefix ops test           # the harness and chores
node ops/cli.mjs run docs-drift
node ops/demo/kill-resume.mjs   # the real kill-and-resume demo
```

See [DEMO.md](DEMO.md) for the three-minute walkthrough and [HANDOFF.md](HANDOFF.md) for current status. MIT licensed.
