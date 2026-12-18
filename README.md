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

## What is not built or not proven (honest edges)

- **The accept path has not been demonstrated.** Accepting needs a SonarQube Cloud analysis of the exact commit, and on the free plan that analysis exists only for pull requests and for main (pushes to other branches upload and are ignored). The loop's rejections so far read "unavailable" for that reason: its worktree branches are never analysed. A real accept needs the harness to open a pull request for the change, which it does not yet do.
- **The gate's role is proven on unavailability, and on the passing early stages, not on a quality rejection.** Neither chore currently produces a change that Sonar or the tests would genuinely reject, and we did not stage one. Do not read the reject decisions as the gate catching bad code.
- **A cycle that reaches the build step has run once with a real change** (docs-drift). Dependency-watch cycles in the compressed run were all skipped by Omega's memory; that shows memory working, not a build.
- **Six hours unattended has not been run.** It can only be claimed after six real hours pass; today it is "designed, compressed run demonstrated". The log will live in `runs/` with GitHub-side push times.
- A step killed mid-run reruns from its start, so only *completed* steps are skipped; steps must be safe to run twice. The gate checkpoints as one step.
- **What the Sonar gate measures.** SonarQube Cloud analyses the app (`src`) and the harness (`ops/agents`, `ops/chores`, `ops/harness`, `ops/demo`, `ops/cli.mjs`), with coverage from both suites. On main at commit 20bbe66 the gate passes: coverage 86.5% over 3,265 lines to cover (435 uncovered), 0 bugs, 0 vulnerabilities, 0 code smells. That figure is real and includes the harness; it is not 100% and we do not round it. Getting there was not free: the first analysis of `ops/` turned the gate red (2 bugs, 4 vulnerabilities, 4 code smells in code we had written), and each finding was fixed in the code, with no suppression comments and no change to the gate. Two things the number does not cover: `ops/demo/kill-resume.mjs` is a manual demo script run against real Tirion, not unit-tested end to end, and the harness suite relies on a Windows-first design that runs on the Linux CI runner only because two portability bugs (npm path resolution, empty-profile environment) were fixed after the first Linux run failed.
- Build-step credential isolation: see the Limitation above.
- Omega agents are deterministic, not reasoning agents (above).

## Running it

```
npm test                        # the app
npm --prefix ops test           # the harness and chores
node ops/cli.mjs run docs-drift
node ops/demo/kill-resume.mjs   # the real kill-and-resume demo
```

See [DEMO.md](DEMO.md) for the three-minute walkthrough and [HANDOFF.md](HANDOFF.md) for current status. MIT licensed.
