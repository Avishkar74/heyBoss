# Three-minute demo: shot list and exact commands

One continuous take, no cuts that hide time. Everything on screen is produced by the real code: nothing is mocked, replayed or pre-recorded. Terminal font large; start at the repo root in PowerShell. Needs `tirion` signed in and network access.

Before recording (not on camera): `git status` clean, `Remove-Item -Recurse -Force .nightshift/demo -ErrorAction SilentlyContinue`, and `npm --prefix ops test` green.

## 0:00 - 0:20 What it is (voice over the README title)
Say: "Nightshift runs maintenance chores overnight. Tirion writes the change. Omega agents triage, review and report, with memory across runs. An independent gate, not the agent, decides, and every decision is written to a hash-chained attestation."
Show: the first screen of `README.md`, the trust-model diagram section.

## 0:20 - 1:50 Kill and resume, for real
```powershell
node ops/demo/kill-resume.mjs
```
Narrate what scrolls past:
1. A throwaway git repo is created and `ops/cli.mjs run dependency-watch` starts. Omega's triage agent picks `semver 7.5.4 -> 7.8.x`; Tirion starts editing in a worktree (agents working, Tirion building).
2. The script waits until `git status --porcelain` in the worktree is non-empty (Tirion has started editing), then prints the file hashes and kills the whole process tree (`taskkill /T /F`). Point at the `KILLING` line and the hash table.
3. It reads the state left on disk: `detect triage worktree setup` done, `build running`.
4. It runs `resume`. The table of the run's own log shows `step_skipped` for the four finished steps and `step_start build attempt 2`.
5. The closing lines: `KILL-AND-RESUME VERIFIED` and `NO-REDO CHECK: PASSED` (package.json has the same sha256 at the kill and in the final commit, its mtime never changed over ~270 polls; only package-lock.json was rewritten, by the harness).
6. The decision line is `reject (gate red: tests [failed] ...)`: the throwaway repo's own tests fail after the bump, and that is what the gate reports. Read the line on screen rather than the script; on the real repo the same chain ends `static-analysis [unavailable]`, and say plainly that a missing analysis is a failure, never a pass.

### Shot: the plug test, on camera (this shot is not optional and is not voice-over)
The scripted run above is the repeatable proof. The video also needs the same thing done by hand, in one unbroken take, so nobody has to take our word for it:
1. Terminal visible, clock visible. Start a real run: `node ops/cli.mjs run docs-drift` (the same command as the schedule uses for one cycle). Wait until the log shows `step_start build` and Tirion is editing (`git -C <worktree> status --short` is non-empty).
2. Close the terminal window with the mouse (the real close button, not Ctrl-C). Show the window gone.
3. Open a new terminal. Show `runs/<runId>/state.json` with `build` still `running` and the earlier steps `done`.
4. Run `node ops/cli.mjs resume`. On camera: `step_skipped` for detect, triage, worktree and setup, `step_start build attempt 2`, then the decision and the attestation hash.
5. Say what it does not prove: the builder starts that step again from the beginning (the half-finished edit is not salvaged), and it is the finished steps that are not redone.
Before recording, run `node ops/demo/kill-resume.mjs` once and keep the output: if the scripted version fails, the take will fail too.

## 1:50 - 2:20 The attestation chain
```powershell
node -e "import('file:///D:/hackathon/heyBoss/ops/harness/attest.mjs').then(m=>console.log(JSON.stringify(m.verifyChain('runs/attestations.jsonl'))))"
Get-Content runs/attestations.jsonl -Tail 2
```
Say: each entry holds the commit, the gate result, the decision, and the hash of the previous entry; `ok:true` with the length is the verified chain.

## 2:20 - 2:50 Unattended schedule and outside timestamps
```powershell
node ops/cli.mjs schedule docs-drift --hours 0.04 --every 70s --publish origin --session demo-sched
```
Say: each cycle is its own checkpointed step and its log is committed and pushed to GitHub. Then, in a second terminal:
```powershell
gh api "repos/Avishkar74/heyBoss/activity?per_page=5&ref=refs/heads/nightshift/harness" --jq '.[]|[.timestamp,.after[0:7]]|@tsv'
```
Say: "These are GitHub's own push times, not our clock."  (Do not cut the schedule short; a 2.5 minute schedule fits only if you speed this segment with a visible on-screen clock. If you cannot show it live, show `runs/compressed-1/log.ndjson` and say it was recorded earlier.)

## 2:50 - 3:00 Honest close
Show the README "What is not built" section. Say: "The six-hour run is designed and rehearsed in compressed form; the main-branch SonarQube gate needs analysis enabled by the owner."
