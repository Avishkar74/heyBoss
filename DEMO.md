# Three-minute demo: shot by shot

One continuous take, no cuts that hide time. Everything on screen is produced by the real code: nothing is mocked, replayed or pre-recorded. Terminal font large, clock visible, repo root in PowerShell, `tirion` signed in on the Claude plan (`claude auth status` shows `claude.ai` in this same tab). Phone on screen or screen-mirrored for the Telegram shot.

Before recording (not on camera): `git status` clean, `node ops/cli.mjs doctor` all `[ok]` for Tirion, Omega, Sonar and Telegram, `npm --prefix ops test` green (CI is the clean verdict), and `node ops/demo/kill-resume.mjs` run once with its output kept: if the scripted version fails, the take will fail too.

## What is provable today (say only these)

Three lines, exactly as proven tonight:
- **Inbound pipe: proven, real ids.** Phone messages reached the listener and were answered. Journal `runs/assistant/journal.jsonl`: inbound 17 to outbound 18, 20 to 21, 22 to 23, 24 to 25, 26 to 27; the briefing itself went out as message id 19. Of those five, the listener routed one to help, one to the summary (the briefing) and three to the unknown fallback; the journal stores ids and topics, never what he typed.
- **A message from his phone reached the briefing: ids 24 to 25, topic summary.** What cannot be proven is that the sentence he typed was literally "tell me in simple words", because no text is recorded.
- **The model path: proven against real Gemini, four cases, none discarded.** The model chosen from the API list answered a question the report does not cover, a number that is not in the report, another repo, and "how did the night go" ("Nothing was kept. There were 18 rejected attempts at one candidate."), each grounded in the report. On the phone: inbound 28 to outbound 29, topic `model`, answered by `gemini-3-flash-preview` after two retired models fell through; the reply text is not recorded.

**A phone message reaching the briefing is proven (ids 24 to 25, topic summary), and so is a phone message answered by the model path (ids 28 to 29).** Not proven: that the sentence he typed was literally "tell me in simple words", and the words of any reply: no text is recorded.

Also true: the six-hour run happened (18 cycles, no clock gap, 18 attestations, chain verified, logs in `evidence/night-20261219-r4/`); every change it proposed was rejected, for one stated reason; it has **never accepted a real change**; kill and resume works, shown by file facts; main passes Sonar's gate (Sonar public API).

Do **not** claim: that the loop accepts changes, six hours with variety (it was one candidate 18 times), network isolation, credential isolation, or that voice works.

## 0:00 - 0:20 What it is (voice over the README title)
Say: "Nightshift runs maintenance chores overnight. Tirion writes the change. Omega agents triage, review and report, with memory across runs. A gate no agent can influence decides, and every decision is written to a hash-chained attestation. It has never accepted a change yet, and I will show you why."
Show: the first screen of `README.md` (the logo, the summary and the status box).

## 0:20 - 1:20 Tirion building, agents working, and the plug pulled
```powershell
node ops/cli.mjs run docs-drift
```
Not rehearsed, and not what `VIDEO-SCRIPT.md` shoots: the close-the-window take below has never been done on this machine; the terminal prints nothing until a run ends (progress is in `runs/<runId>/log.ndjson`); and any real run appends attestation 34, which changes the numbers elsewhere. The video uses the scripted kill-and-resume as the proof and says so.
1. Narrate the log: detect finds drifted references in `docs/api.md`; triage (an Omega agent, judgement from Sonnet 5.5, rules as fallback) picks the candidate; a throwaway worktree; setup; then `step_start build` and Tirion editing. Show `git -C <worktree> status --short` going non-empty, and quote the Tirion completion line when it appears.
2. When the log shows `step_start build`, **close the terminal window with the mouse** (the real close button, not Ctrl-C). Show the window gone.
3. Open a new terminal. Show `runs/<runId>/state.json`: `build` still `running`, earlier steps `done`. Run `node ops/cli.mjs resume`.
4. On camera: `process stopped (was in step build)` and `picked up again from step 5 of 13` (these two are in the run's `night-shift.log`, not on the terminal; not seen on a live take), then in `log.ndjson`: `step_skipped` for detect, triage, worktree and setup, then `step_start` for `build` with `"attempts":2`.
5. Say what it does not prove: the build starts again from the beginning, the half-finished edit is not salvaged; it is the finished steps that are not redone.
Fallback if the live take fails: `node ops/demo/kill-resume.mjs` does the same with a hash check (`KILL-AND-RESUME VERIFIED`, `NO-REDO CHECK: PASSED`). Say it is the scripted version.

## 1:20 - 2:00 The gate, and the sentence that explains "not computed"
Show the decision line from the run: `reject (gate red: static-analysis [unavailable])`, and the stages: scope passed, setup passed, tests passed.
Say exactly (approved wording): "Sonar's free plan can only analyse main and pull requests, not a branch. This run had no scoped token, so the gate recorded 'not computed' and rejected the change instead of waving it through. With the token, the same cycle opens a pull request and gets a real verdict." Then add, in your own words before the shot ends: the step that opens that pull request is built and merged behind a flag but has never been run against GitHub, so "with the token" describes what comes next, not what ran.
Then show main's gate, read from Sonar's public API (OK, 0 bugs, 0 vulnerabilities, 0 code smells, coverage about 91%) and a merged pull request whose Sonar and CI checks passed at the exact head commit.

## 2:00 - 2:25 The attestation chain
```powershell
node ops/cli.mjs report
```
Point at `Chain verified: 33 entries, 18 attested runs checked, 18 matching, 0 unreadable` (the committed log has the same 33 entries; anyone can verify it from a clone). Say: each entry holds the commit, the gate result, the decision and the hash of the previous entry. Open `runs/attestations.jsonl` last two lines. (If time is short use `Get-Content runs/attestations.jsonl -Tail 2`.)

## 2:25 - 2:55 The night, and asking about it from a phone
Show the briefing from the real night (`node ops/cli.mjs report --since 2026-12-19T14:51:00Z`): "Nothing was kept: 18 attempts at one candidate ... all rejected." Say it plainly: eighteen identical rejections of one candidate is a flaw in the retry rule, written down in HANDOFF.md, not a feature.
Then the phone: with `node ops/cli.mjs assistant` running, send the bot "tell me in simple words" and show the reply (the briefing) and the journal line. Fallback questions if no change was kept, which is the usual case: `why was it rejected?`, `did the chain verify?`, `what needs a human?`, `what went wrong?`.

## 2:55 - 3:00 Honest close
Say: "Six real unattended hours, a chain that verifies, a gate that said no eighteen times. Not yet: an accepted change. The next build is the pull request step that lets Sonar judge a candidate."
