# Video script: three minutes, in order

For a tired person. There is no clock on this: shoot when rested, any day before the deadline. Read the line, do the click, say the words. If something fails on camera, say what failed; never cut it out. Screen recording on, clock visible in the corner, PowerShell font at 18 or larger, two terminal windows side by side (call them LEFT and RIGHT), a browser with two tabs ready, and the phone next to the keyboard with the Telegram chat open.

## Before you press record (not on camera, about five minutes)

1. LEFT terminal, repo root: `claude auth status`. It must say `authMethod: claude.ai`. If not, stop: Tirion will not build.
2. RIGHT terminal: `node ops/cli.mjs assistant`. It must print three lines: `listening for chat id ending 8763`, `model path on`, `code <sha> started <time>`. Exactly one listener must run; do not open a second.
3. Browser tab 1: `https://sonarcloud.io/project/overview?id=Avishkar74_heyBoss`. Browser tab 2: `https://github.com/Avishkar74/heyBoss/pulls?q=is%3Apr+is%3Amerged`.
4. Do NOT rehearse the live run (`node ops/cli.mjs run docs-drift`): every real run appends an attestation to `runs/attestations.jsonl` and leaves a folder under `runs/`, which cannot be undone cleanly and changes the numbers below. Its duration has not been timed on this machine.

## 0:00 to 0:20. What it is

Screen: the top of `README.md` in the browser or editor.
Say, word for word:
"Nightshift runs maintenance chores overnight. Tirion writes the change. Omega agents triage, review and report. A gate that no agent can influence decides, and every decision is written to a hash-chained record. For six hours on 19 December it accepted nothing, and I am going to show you exactly why."

## 0:20 to 0:50. Start a real run, and let it run

LEFT terminal, type and press Enter:
`node ops/cli.mjs run docs-drift`
Say:
"This is a real run. It finds out-of-date references in the docs, an Omega agent picks the candidate, and Tirion, the coding agent, edits in a throwaway copy of the repository. It takes a couple of minutes, so I will leave it running and show you the rest."
The terminal prints nothing until the run ends, so there is no `step_start build` line to point at. Progress is in the newest folder under `runs\` whose name ends in `-docs-drift` (its `log.ndjson`); that folder name has not been confirmed on a live run. Do not wait for the run to finish. When it finishes it adds one attestation. The numbers below are those of the night of 19 December; where the screen shows another number, say the number you see.

## 0:50 to 1:15. The pull-the-plug segment: NOT BUILT as a live take. Say so.

What exists: a scripted kill-and-resume, run earlier, with evidence in `runs/demo/` (the newest folder, `demo-20261219094801`, is on the operator's machine only: its state file holds local paths, so it is not committed; the committed copy of the same evidence is `demo-20261217215310`) (the build was killed with the process tree, and resume skipped the four finished steps). What is NOT done: a live take where you close the terminal window mid-run and reopen it. It has not been rehearsed, so do not do it on camera and do not imply it.
RIGHT terminal is busy with the listener, so open a third window or use the browser: open `runs/demo/` in the file list, show the newest folder's `log.ndjson`, and point at the four `step_skipped` lines and then `step_start` for `build` with `"attempts":2`.
Say, word for word:
"This is the scripted version, run earlier, not live. A real run was killed while Tirion was editing, and when resumed it did not redo the four finished steps. A step that was killed halfway starts again from its beginning. I have not done the close-the-window version on camera."

## 1:15 to 1:50. The gate, and why it said no on 19 December

Browser tab 1 (Sonar): show the quality gate says Passed on main.
Say: "Sonar says our main branch passes: no bugs, no vulnerabilities, coverage about ninety-two percent."
LEFT or a new window: `(Select-String -Path runs/attestations.jsonl -Pattern 'night-20261219-r4-c18').Line`, the last attempt of the night of 19 December. Point at `"name":"static-analysis","status":"unavailable"` and at the `pass:false`.
Say, word for word (approved wording):
"Sonar's free plan can only analyse main and pull requests, not a branch. On 19 December the run had no scoped token, so the gate recorded 'not computed' and rejected the change instead of waving it through. With the token, the same cycle opens a pull request and gets a real verdict."
Then add: "The step that opens that pull request is built, and on 22 December the token opened, commented on and closed a test pull request. That step has not yet taken a real change to a verdict. With the token describes what comes next, not what ran."

## 1:50 to 2:10. The record cannot be rewritten

Run: `node ops/cli.mjs report --since 2026-12-19T14:51:00Z --until 2026-12-19T20:52:00Z`
Point at the first line (`# 0 need a human, 18 rejected, 0 went wrong, 0 accepted, ... of 18 runs; chain verified.`) and the three integrity lines: `chain verified:` with a number of entries and a head, `attested runs checked: 18, matching: 18`, `unreadable files: 0`. The word to point at is "verified". The entries and the head are of the whole chain as it is when you run the command, not of that night: on the morning after the night of 19 December they read 33 entries, head 12e4d34fdcf5, and every later run adds to them. The 18 runs are those of the night of 19 December and stay 18. Those first 33 entries are committed, so a viewer can verify the chain from a clone.
Say: "Each decision holds the hash of the one before it, so rewriting history breaks the chain. This is the six-hour night of 19 December: eighteen attempts, all rejected."

## 2:10 to 2:50. The phone

Hold up the phone. In Telegram, send: `tell me in simple words` (a message like it reached the briefing before: journal inbound 24, outbound 25, topic summary; the words typed then were not recorded).
Wait for the reply. Gemini writes it from the report, so its words change each time. The assistant reads the last overnight window, which starts at 18:00 local time. When nothing ran in that window, the reply closes with a line that starts "Showing the most recent session", on purpose. That is the fallback to the latest completed session working, not a fault. The phone answers about the latest night, not a night picked on the page. Read its first line aloud.
RIGHT terminal is the listener. In another window run `Get-Content runs/assistant/journal.jsonl -Tail 1` and point at `"topic":"model"` with an outbound id.
Say: "The journal records ids and the topic, never what I typed. That is on purpose."
If the reply does not come within ten seconds, say so and move on to the questions below; do not wait.

Questions in the order that works when nothing was kept, as on 19 December (each is a message to the bot; show the reply, do not read it all):
1. `why was it rejected?`
2. `did the chain verify?`
3. `what needs a human?`
4. `what went wrong?`
Every question goes to the model path, for example `how did the night go?`: the reply must be short and, for the night of 19 December, say nothing was kept. The model path has already answered one real phone message (journal inbound 28, outbound 29, topic `model`, answered by `gemini-3-flash-preview` after two retired models fell through); the reply text was not recorded. If the model cannot be reached the reply says so; say that if it happens.

## 2:50 to 3:00. Close

Back to the LEFT terminal: whatever the run reached. If it finished, point at the decision line; if it did not, say "it is still running, which is the point: it is a night job."
Say, word for word:
"On 19 December: six real unattended hours, a chain that verifies, a gate that said no eighteen times. Not yet: an accepted change. The next step is to run, for real, the code that opens the pull request, so Sonar can judge a candidate."

## Do not say

That the loop has accepted a change. That the clap or voice trigger works. That the close-the-window take was shown live. That the phone reply came from the model unless the journal line shows `"topic":"model"`. Anything about credentials being isolated: the build step shares the operator's Tirion configuration.
