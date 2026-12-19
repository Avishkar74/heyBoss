# Three-minute demo: shot by shot

One continuous take, no cuts that hide time. Everything on screen is produced by the real code: nothing is mocked, replayed or pre-recorded. Terminal font large, clock visible, repo root in PowerShell, `tirion` signed in on the Claude plan (`claude auth status` shows `claude.ai` in this same tab). Phone on screen or screen-mirrored for the Telegram shot.

Before recording (not on camera): `git status` clean, `node ops/cli.mjs doctor` all `[ok]` for Tirion, Omega, Sonar and Telegram, `npm --prefix ops test` green (CI is the clean verdict), and `node ops/demo/kill-resume.mjs` run once with its output kept: if the scripted version fails, the take will fail too.

## What is provable today (say only these)

- The six-hour run happened: 18 cycles, no clock gap, 18 attestations, chain verified. Logs are in `evidence/night-20261219-r4/`.
- Every real change it proposed was rejected, honestly, for one stated reason. It has **never accepted a real change**.
- Kill and resume works, shown by file facts, not by the script's say-so.
- Main branch passes Sonar's gate (Sonar's public API, not our claim).
- The briefing reached a phone through the bot (message id 19) and a phone message reached the listener (inbound 17, outbound 18). **That first reply was the fallback, not a correct answer. A correct phone answer was not proven until the "tell me in simple words" message tonight**; do not say the assistant "works" in the video unless its journal line (`runs/assistant/journal.jsonl`, topic not `unknown`) exists by recording time.

Do **not** claim: that the loop accepts changes, six hours with variety (it was one candidate 18 times), network isolation, credential isolation, or that voice works.

## 0:00 - 0:20 What it is (voice over the README title)
Say: "Nightshift runs maintenance chores overnight. Tirion writes the change. Omega agents triage, review and report, with memory across runs. A gate no agent can influence decides, and every decision is written to a hash-chained attestation. It has never accepted a change yet, and I will show you why."
Show: the first screen of `README.md` (the trust model).

## 0:20 - 1:20 Tirion building, agents working, and the plug pulled
```powershell
node ops/cli.mjs run docs-drift
```
1. Narrate the log: detect finds drifted references in `docs/api.md`; triage (an Omega agent, judgement from Sonnet 5.5, rules as fallback) picks the candidate; a throwaway worktree; setup; then `step_start build` and Tirion editing. Show `git -C <worktree> status --short` going non-empty, and quote the Tirion completion line when it appears.
2. When the log shows `step_start build`, **close the terminal window with the mouse** (the real close button, not Ctrl-C). Show the window gone.
3. Open a new terminal. Show `runs/<runId>/state.json`: `build` still `running`, earlier steps `done`. Run `node ops/cli.mjs resume`.
4. On camera: `process stopped (was in step build)`, `picked up again from step 5 of 13`, `step_skipped` for detect, triage, worktree and setup, then `step_start build attempt 2`.
5. Say what it does not prove: the build starts again from the beginning, the half-finished edit is not salvaged; it is the finished steps that are not redone.
Fallback if the live take fails: `node ops/demo/kill-resume.mjs` does the same with a hash check (`KILL-AND-RESUME VERIFIED`, `NO-REDO CHECK: PASSED`). Say it is the scripted version.

## 1:20 - 2:00 The gate, and the sentence that explains "not computed"
Show the decision line from the run: `reject (gate red: static-analysis [unavailable])`, and the stages: scope passed, setup passed, tests passed.
Say exactly: "SonarQube's Free plan only gives a quality gate to pull requests and the main branch, and this harness does not open the pull request yet, so Sonar has nothing to judge. A missing analysis counts as a refusal, never a pass. That is why it has never accepted a change. I would rather show you a reject than fake an accept."
Then show main's gate, read from Sonar's public API (OK, 0 bugs, 0 vulnerabilities, 0 code smells, coverage about 91%) and a merged pull request whose Sonar and CI checks passed at the exact head commit.

## 2:00 - 2:25 The attestation chain
```powershell
node ops/cli.mjs report
```
Point at `Chain verified: 33 entries, 18 attested runs checked, 18 matching, 0 unreadable`. Say: each entry holds the commit, the gate result, the decision and the hash of the previous entry. Open `runs/attestations.jsonl` last two lines. (If time is short use `Get-Content runs/attestations.jsonl -Tail 2`.)

## 2:25 - 2:55 The night, and asking about it from a phone
Show the briefing from the real night (`node ops/cli.mjs report --since 2026-12-19T14:51:00Z`): "Nothing was kept: 18 attempts at one candidate ... all rejected." Say it plainly: eighteen identical rejections of one candidate is a flaw in the retry rule, written down in HANDOFF.md, not a feature.
Then the phone: with `node ops/cli.mjs assistant` running, send the bot "tell me in simple words" and show the reply (the briefing) and the journal line. Fallback questions if no change was kept, which is the usual case: `why was it rejected?`, `did the chain verify?`, `what needs a human?`, `what went wrong?`.

## 2:55 - 3:00 Honest close
Say: "Six real unattended hours, a chain that verifies, a gate that said no eighteen times. Not yet: an accepted change. The next build is the pull request step that lets Sonar judge a candidate."
