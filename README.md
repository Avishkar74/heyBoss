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

They are **deterministic rules, not model-driven reasoning agents.** Omega 1.4.2 has no model route that works with a Claude subscription for subagent calls here: delegating to Tirion through `omega subagent run --command tirion` failed three times because Omega scrubs the subagent environment (`could not resolve a durable tirion home`). We reverted that attempt and say so rather than calling the agents reasoning agents.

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

## Limitations (read this before you trust anything above)

These are the weaknesses a sceptical reader would find. We list them first.

1. **Coverage is 87.0 percent by SonarQube Cloud's count, as of commit 7613db6 (the current main).** The main-branch gate passes at that commit with 87.0% coverage over 3,470 lines to cover (438 uncovered), 0 bugs, 0 vulnerabilities and 0 code smells. Earlier on the same day it read 86.5% at commit 20bbe66, before the morning-report code merged; the figure moves with every merge and the current one is the one to check. It covers the app and the harness (`ops/agents`, `ops/chores`, `ops/harness`, `ops/demo`, `ops/cli.mjs`) but, at this commit, not yet the morning-report code in `ops/report`, which merged after the scope was set and is tested (the suite counts it) but not measured by Sonar until the scope is widened. We do not round the figure up. `ops/demo/kill-resume.mjs` is a manual demo run against real Tirion and is not tested end to end. **One test is skipped on every platform, by a platform condition, and it is not the same test everywhere:** the harness suite reports 354 tests, 353 passing, 0 failing, 1 skipped. On the Linux CI runner the skipped test is "on win32 the profile directories point at a fresh temp profile" (`ops/test/env-posix.test.mjs`), which only applies on Windows. On a Windows machine the skipped test is "the store file is created with mode 0o600" (`ops/test/sources.test.mjs`), which only applies where POSIX file modes exist. Each condition is true on the platform it is written for, so each test runs where it can mean something, and neither skip hides a failure. No test is skipped to get a green result.
2. **What the gate has and has not shown.** SonarQube Cloud's quality gate, run by CI, rejected our own code twice (the first analysis of `ops/` on pull request 2, and then main itself with 2 bugs, 4 vulnerabilities and 4 code smells); every finding was fixed in the code, with no suppressions and no change to the gate, and the gate then passed. That is a quality rejection and a pass by Sonar's gate on this repository. The harness's own loop is different: it has never *accepted* a real change. Every decision it has recorded is a reject, either because the build failed or because the static-analysis stage was unavailable (a branch cannot be analysed on the free plan; only pull requests and main are). Its accept path is exercised by unit tests with a fake analyser, not shown on a real change, and the harness does not yet open the pull request that would let a real accept happen. Unavailability is proven; a quality rejection by the loop's gate and an accept by the loop's gate are not.
3. **The build step shares the operator's Tirion configuration, so credential isolation is not achieved.** The build step runs with the same Tirion configuration as the operator, which includes stored credentials. The test environment is stripped (secrets removed, a fresh empty home and profile directory, `--ignore-scripts`), but the builder itself is not isolated from the credential store. This is a documented limitation, not a claim of isolation. The `.env.local` file is gitignored and never in a worktree, but the builder could in principle read it by absolute path.
4. **Writes outside the worktree are invisible to the scope check.** The gate's scope stage looks at what changed in the git worktree. A builder that writes a file elsewhere on the machine, or a file git ignores, is not seen by it.
5. **The tree-kill test does not tell the old implementation from the new one.** `ops/test/util-treekill.test.mjs` passes on the earlier implementation that killed only the direct child, so it does not prove the fix. The fix rests on reading the code and on the real `taskkill` kills in the kill-and-resume demo.
6. **Dependency-watch never produced a change the gate could judge.** Its first runs ended in `build-failed`, and in the compressed runs Omega's memory skipped every candidate. Its accept path was never shown on a real change. The docs-drift chore reached the build step once with a real Tirion commit; the gate rejected it because static analysis was unavailable. The flaky-test hunter is unit-tested and has not been run on a real flaky repository through the real gate with its narrow exemption on.

Smaller edges:

- **Six hours unattended has not been run.** It can only be claimed after six real hours pass. Today it is "designed, compressed run demonstrated". The log will live in `runs/` with GitHub-side push times.
- A step killed mid-run reruns from its start, so only *completed* steps are skipped and steps must be safe to run twice. The gate checkpoints as one step.
- The flaky-test hunter's no-weakening check counts the words `assert` and `expect`, which a determined cheat could pad. Its stable-runs and same-test-names checks carry the weight.
- Omega agents are deterministic governed processes with persistent memory, not reasoning agents (see above).
- Omega's sandbox cannot enforce network "none" on Windows.

## Running it

```
npm test                        # the app
npm --prefix ops test           # the harness and chores
node ops/cli.mjs run docs-drift
node ops/demo/kill-resume.mjs   # the real kill-and-resume demo
```

See [DEMO.md](DEMO.md) for the three-minute walkthrough and [HANDOFF.md](HANDOFF.md) for current status. MIT licensed.
