# Nightshift: chores that fix themselves, and a gate that doesn't believe them

Nightshift is a small harness that runs routine maintenance chores overnight. A chore finds something worth
fixing, a coding agent proposes the change, and a gate the agents cannot influence decides whether it is kept.
Every decision, accept or reject, leaves a hash-chained attestation.

Two chores ship on the same harness: **dependency-watch** and **docs-drift**. Adding the second did not change
a single file under `ops/harness/` or `ops/agents/` (see commit `8f34ace`, and a test that fails if chore
vocabulary leaks into the core).

## Layout

```
/                    the app (src/, test/, docs/, package.json): what the chores maintain
ops/harness/         the loop and its parts. Knows nothing about any chore
ops/agents/          the three Omega agents (triage, reviewer, reporter)
ops/chores/          one folder per chore, plus index.mjs listing them
ops/test/            tests for the harness and the chores (one file per unit)
ops/nightshift.config.json   commands, protected paths, Tirion model, reviewer limits
runs/attestations.jsonl      the hash chain (committed)
runs/omega/                  Omega's durable state: memory log, artifacts, process table (not committed)
runs/<run id>/report.md      one report per run
```

The harness is a separate package (`ops/package.json`, its own `node_modules`) from the app. A chore that
bumps an app dependency edits the app's `package.json` and lockfile only; it cannot reach the code that judges it,
and the gate rejects any change under `ops/`, `test/`, `runs/` or `.github/` outright.

## The loop

```
detect -> triage -> propose -> build -> verify -> decide -> attest
chore     Omega     chore      Tirion   gate      loop      loop
```

1. **detect** (chore): returns candidates `{id, key, family, title, priority, data}`.
2. **triage** (Omega agent): reads its memory of earlier runs, drops proposals that already failed, ranks the rest.
3. **propose** (chore): turns the chosen candidate into a short instruction.
4. **build** (Tirion): runs in a throwaway `git worktree` on its own branch, with a stripped environment. At most two attempts; two failures end the step.
5. **verify** (gate): scope check, the app's existing test suite, SonarQube Cloud's quality-gate conditions on new code, then the chore's own checks. Any result other than `passed` is red. An analyser that cannot give a verdict is `unavailable`, which is also red.
6. **decide** (loop): red gate means reject, and the reviewer is not asked. Green gate means the Omega reviewer must also approve. It can only add a rejection. Anything that throws is a rejection.
7. **attest** (loop): appends `{commit, gate digest and stages, decision, reviewer evidence id, prev hash}` to the chain, after verifying the whole chain. A broken chain stops the harness before any work starts. Then the work is disposed of: rejected means worktree and branch deleted; accepted means the branch is kept for a human to merge. **The loop never touches the base branch.**

A chore supplies four things and nothing else: `detect`, `prompt`, `allowedPaths`, `check` (its own definition of a good change). The contract is documented at the top of `ops/harness/chore.mjs`.

## What Omega does here

Triage, reviewer and reporter are Omega agent processes (`@future-agi/omega-sdk`) on one durable harness. Concretely:

- Every invocation is a governed process in Omega's process table, with a wall-clock budget and a log.
- Each role owns a stable memory scope in Omega's event log on disk. It survives the process and the run.
  The reporter writes the outcome of tonight's run; tomorrow's triage reads it and will not propose the same rejected change again, and ranks a package family below others after repeated rejections. Tested across a harness restart (`ops/test/agents.test.mjs`).
- The reviewer stores its evidence (diff, files, gate digest) as an Omega artifact and the attestation cites the artifact id.

What Omega is **not** doing: no language model is called inside the three agents. No model credentials exist in this environment and a 7B local model is not something I would let veto a gate. Their decisions are deterministic rules over Omega's memory. They are agents in Omega's sense (governed processes with persistent memory), not LLM agents. If you want LLM triage, the seam is `startOmega()` in `ops/agents/omega-agents.mjs`.

Omega's local sandbox fsyncs a directory on creation, which Windows refuses (`EPERM`). `ops/agents/win-fsync-shim.mjs` swallows exactly that error on win32. The effect is weaker durability of directory entries for Omega's sandbox workspaces on this machine; the memory log and artifacts are unaffected.

## Trust model

The agents propose; the gate decides. The reviewer is a second opinion that can only reject.

| Control | Where | Tested |
| --- | --- | --- |
| Minimum release age of 7 days | detector picks only releases at least 7 days old; the gate re-fetches the publish time and re-checks | `dependency-watch.test.mjs` |
| `--ignore-scripts` on every install | install command, `npm_config_ignore_scripts=true` in the stripped env, and the Tirion prompt | `env.test.mjs` |
| No new install scripts | gate fails if any lockfile entry gains `hasInstallScript` | `dependency-watch.test.mjs` |
| Only the public registry | gate fails if a changed lockfile entry resolves anywhere else | `dependency-watch.test.mjs` |
| Secrets stripped | install, tests and Tirion run with an allow-list environment; names that look like credentials are dropped even if allowed. npm is pointed at empty user/global config so a `~/.npmrc` token is not read through npm | `env.test.mjs`, `builder.test.mjs` |
| SonarQube Cloud token | read only by the orchestrator, passed to the scanner container by name (never on a command line), never to install/test/build | `sonar.test.mjs` |
| "Not computed" is red | gate status NONE, no conditions, a `NO_VALUE` condition (e.g. no coverage), or no condition on new code all fail with the reason recorded. Only an explicit OK over computed new-code conditions passes | `sonar.test.mjs` |
| Existing suite never edited | `test/`, `ops/`, `runs/`, `.github/` are protected paths; any touch fails the scope stage | `loop.test.mjs` |
| Change confined to the chore's files | `allowedPaths` per candidate | `loop.test.mjs`, `docs-drift.test.mjs` |
| Fail closed | unavailable analyser, empty change, thrown error are all rejections | `loop.test.mjs` |
| Red gate is discarded cleanly | worktree and branch removed, main checkout untouched | `loop.test.mjs`, `worktree.test.mjs` |
| Tamper-evident decisions | each attestation hashes the one before; chain verified before every append and at start | `attest.test.mjs` |

## What has actually been run

- **Dependency chore, real, reject path.** Run `20261217175128`: detector found `semver 7.5.4 -> 7.8.6` (7.9.0 exists but is 2 days old, so it is not considered); Omega triage picked it; Tirion (`claude-plan` profile, haiku) edited `package.json`; the lockfile was regenerated with scripts off; scope, install and the existing test suite passed; the static-analysis stage returned `unavailable` because `SONAR_TOKEN` was not in the orchestrator's environment; **rejected, worktree and branch deleted, attestation #2 names the discarded commit `887efb7`** and the reason. The base branch was never touched.
- **Accept path: not yet demonstrated against the real gate.** It needs `SONAR_TOKEN`, `SONAR_ORGANIZATION` and a project key in the shell that starts the CLI. The accept path is covered end to end in tests with a stand-in analyser, not against SonarQube Cloud.
- **Docs-drift: tested through the same loop, not yet run for real** (tests: accept, reject, gutted doc, code edited instead of doc).
- **The SonarQube Cloud adapter has not been exercised against the live API.** Its parsing and failure handling are unit-tested with fake responses. `ops/sonar-setup.mjs`, which defines a gate with new-code conditions through the API, has not been run. Until it has, and until a real analysis returns real conditions, **the gate must be treated as not enforcing conditions**; the harness will fail closed rather than pass in that state.
- Free-tier SonarQube Cloud may not support `sonar.branch.name` analysis of non-main branches; if so, the scanner fails and the stage is `unavailable` (red).

## What is not guaranteed (read this)

- **Tirion cannot run `npm install` unattended** (its shell sandbox denies network, and a workspace file may only tighten that policy). So Tirion edits `package.json` and the harness regenerates the lockfile (`npm install --package-lock-only --ignore-scripts`) in the chore's `finalize` step. The lockfile is therefore harness-produced, then judged by the same gate (integrity present, registry-only, no new install scripts, release age re-checked).
- **Isolation between the build step and the credential store is not achieved in this environment.** The build step
  runs with the same Tirion configuration as the operator, which includes stored credentials. This is a documented
  limitation, not a claim of isolation. The stripped environment below reduces what leaks through process variables;
  it does not separate the build step from the credential store.
- **The build step can still read files your user account can read.** The environment is stripped and npm is
  pointed at empty config, but Tirion runs as you, on Windows, with no network or filesystem confinement
  (`omega doctor` reports the same: no network confinement mechanism on Windows). A hostile install script or a
  misbehaving agent could read `%USERPROFILE%\.omega\connect.json`, Tirion's own stored keys, or `.env`. I could not
  establish "no credential file readable by the build step" here, so it is **not claimed**. To get that guarantee, run
  the build and test steps in a container or as a separate OS user with none of those files; `sandbox: "container"` in
  Omega is the natural place, untried here.
- **The attestation chain is tamper-evident, not tamper-proof.** Anyone who can write `runs/attestations.jsonl` can
  rewrite the whole chain consistently. Entries are not signed. To anchor it, commit the head hash somewhere you do
  not control (the file is committed on this branch, which helps only if the history is protected).
- **The gate is only as strong as its checks.** Tests passing and SonarQube passing do not prove a dependency is safe.
- **The reviewer is shallow**: size limits, repeated-diff and credential-looking-line checks only.
- Dependency detection handles exact pins only; ranged dependencies move on their own. No monorepos, no peer-dependency reasoning, no major-version migration help.
- Docs-drift detects three kinds of drift (missing npm scripts, missing `src/`/`test/` paths, documented functions that are not exported, plus undocumented exports). It does not understand prose.
- A failed or empty build is a rejection, not a retry loop: two Tirion failures end the step.

## Running it

```powershell
npm ci --ignore-scripts && npm test                    # the app
npm --prefix ops ci --ignore-scripts && npm --prefix ops test   # the harness and chores
node ops/cli.mjs dependency-watch                      # or: docs-drift
```

SonarQube Cloud: set `SONAR_TOKEN`, `SONAR_ORGANIZATION` (and `SONAR_PROJECT_KEY` if not `heyBoss`) in the shell that starts the CLI; run `node ops/sonar-setup.mjs` once to define the new-code gate. Docker is used only to run the official scanner image. Without the token the analyser is
`unavailable` and every change is rejected; the harness never waives its own gate.

Tirion needs a provider. The config selects the `claude-plan` profile from Tirion's own settings (so it must be run from a shell where that profile exists; the Claude desktop app's Bash tool sees a different Tirion config). The builder sets
`TIRION_BUILD_PROVIDER_PROFILE` and `TIRION_BUILD_BASE_MODEL` per call.

## Not built

Tech-debt night crew, flaky-test hunter, scheduling (run it from cron or Task Scheduler), opening pull requests
(accepted work waits on a `nightshift/<run>` branch), LLM-backed agents, signing the attestation chain,
container sandboxing of the build step, any chore beyond the two above.
