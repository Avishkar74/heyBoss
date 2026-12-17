# Handoff (read this first; assume no other context)

Project: Nightshift harness for the Nightshift hackathon, deadline 23 Dec 11:59pm IST. Branch `nightshift/harness`. Never push to main, no releases, no other folders. Do not touch the user's other Docker containers or his shell profile/config outside the repo.
Idea: a chore-agnostic loop (detect, triage, propose, build, verify, decide, attest) with chores as plugins. Chore 1 = dependency-watch, chore 2 = docs-drift. Omega agents (triage, reviewer, reporter) with persistent memory; Tirion makes every code change; a gate the agents cannot influence decides. See README.md for design, trust model and limitations (README is STALE: it predates the authorship rule and the regeneration).

## Authorship rule (from the user; overrides earlier work; confirmed "all code means all code")
Every source file that ships must be produced by **Tirion**, including tests and chore modules. The assistant writes prompts, reviews output, runs tests and the gate, and may write only config, package.json, README, HANDOFF. Where Tirion's output is wrong, fix the PROMPT and re-run; never patch by hand. Do not re-run a call that already produced correct code. Already regenerated files do not need redoing.

## Repo structure RIGHT NOW (branch nightshift/harness, HEAD is the commit that contains this file)
```
/                    app fixtures (assistant-written, still to be regenerated via Tirion): package.json (semver pinned 7.5.4 on purpose), src/version-info.js, test/version-info.test.js, docs/api.md (deliberate drift; this is content the assistant wrote, flag it)
ops/package.json, ops/package-lock.json   harness package (omega deps), config, assistant-written
ops/nightshift.config.json   install/test commands, protectedPaths, coverage cmd, sonar projectKey, tirion {provider "claude-plan", attempts 2, timeoutMs}; NO model pinned
ops/prompts/01..14-*.md      one Tirion prompt per unit; the spec; ships with the repo. 07 (sonar) and 14 (cli) must be revised, see Sonar findings
ops/harness/    9 files, ALL Tirion-produced and committed: util env attest worktree chore gate sonar builder loop (.mjs)
ops/test/       assistant-written oracle tests (91) + helpers.mjs; kept ONLY as the acceptance oracle; to be replaced by Tirion-written tests
runs/attestations.jsonl   hash chain, 3 entries, committed, verified. runs/omega = Omega memory (untracked, local)
.spec/          UNTRACKED + gitignored: the assistant-written implementation and tests, the behavioural reference each prompt names. Not shipped. Also in git history (f03a0d0 and earlier)
```
NOT present on disk any more, but STILL IN COMMITTED HEAD: the old assistant-written `ops/agents/*`, `ops/chores/*`, `ops/cli.mjs`, `ops/sonar-setup.mjs`, `ops/envcheck.ps1`. Their deletion is staged (`git rm`) and deliberately NOT committed, so `git status` shows 8 `D ` lines. Commit those deletions only when the replacement files exist (or when you decide to). Until then the committed branch tip still contains hand-written logic in those paths; that is a known authorship gap, not something to hide.

## The exact Tirion invocation (flags, not variables)
Run from the USER'S terminal tab (the desktop app's Bash tool sees a different Tirion config and falls back to Ollama qwen2.5:7b: never run Tirion from Bash). PowerShell, cwd D:\hackathon\heyBoss. No shell variable pins; everything is a flag so nothing hides in a tab:
```
# trust-story modules (gate, attest, loop, sonar, the chore logic that decides what a good change is): model stated explicitly
tirion -C D:\hackathon\heyBoss --build-provider-profile claude-plan --build-base-model claude-opus-5-5 --mode build --prompt @ops/prompts/NN-name.md
# plumbing and prompts: Tirion chooses the model
tirion -C D:\hackathon\heyBoss --build-provider-profile claude-plan --mode build --prompt @ops/prompts/NN-name.md
```
`claude-plan` is a Tirion provider profile in the user's own config (provider claude_code). No TIRION/OMEGA/ANTHROPIC env vars exist in his terminal. Unattended Tirion has NO network (npm install denied; a workspace file cannot loosen that), so prompts must not need the network.
The assistant drives the terminal with `mcp__terminal__run_in_terminal` (literal one-liners; `;` chaining OK; no `$null`, pipes, computed values) and `read_terminal`. A tab refuses new commands while one runs. A Tirion call takes 15-40 seconds of work plus startup; read the tab for the completion line.
Proof of provider (user asked for it verbatim; all from fresh tabs):
- `claude-haiku-5-5 · 17,468 input and 5 output tokens · $0.001 · session sess_99924e8376d7ce9f` (pinned haiku via env var; the earlier work)
- `claude-opus-5-5 · 17,438 input and 5 output tokens · $0.140 · session sess_1385f1db4e781928` (env var `TIRION_BUILD_BASE_MODEL=claude-opus-5-5`)
- `claude-opus-5-5 · 17,438 input and 5 output tokens · $0.004 · session sess_0503a11f5379158e` (profile flag only, model unpinned: Tirion itself chose Opus 5.5 for a trivial prompt; the $0.140 vs $0.004 for identical tokens is unexplained)
The earlier haiku runs were pinned by the assistant (env var and config), not a default. NOT yet tested: that `--build-base-model` (the flag form above) is accepted by this Tirion version; first use should confirm, and the completion line must name the model.

## Model policy (user decision, supersedes "use Opus everywhere")
No global model pin. State a strong model explicitly (Opus 5.5) for modules carrying the trust story: gate, attestation, the loop, the Sonar adapter, and the chore logic that decides what a good change is. For plumbing and prompts Tirion chooses. After EVERY batch read the completion line, record it in the table below; if something that matters came back on a weak model and reads weak, flag it, do not ship it. Opus burns the plan faster, so keep each prompt tight.

## Which model produced which file
| file | model | note |
| --- | --- | --- |
| ops/harness/util.mjs env.mjs worktree.mjs chore.mjs builder.mjs | claude-haiku-5-5 (pinned) | plumbing; reviewed; oracle tests pass |
| ops/harness/attest.mjs gate.mjs loop.mjs | claude-haiku-5-5 (pinned) | TRUST modules produced BEFORE the policy. Read correctly on review; attest/loop oracle tests pass (reject path, fail-closed, broken chain). Recommendation: do not redo; run an Opus READ-ONLY review of these three against their prompts and report findings |
| ops/harness/sonar.mjs | claude-haiku-5-5 (pinned) | trust-relevant ("Not computed" = failure). Reads right and is tested, but its design must change (see below): regenerate on Opus then |
| everything else under ops/ | not produced yet | follow the policy |

## Sonar findings (anonymous API; project key Avishkar74_heyBoss; org key `avishkar74`; all HTTP 200, no token)
- `GET /api/qualitygates/project_status?projectKey=Avishkar74_heyBoss` -> `{"projectStatus":{"status":"NONE","conditions":[],"periods":[]}}`; same with `&branch=main`.
- `GET /api/components/show?component=Avishkar74_heyBoss` -> organization `avishkar74`, visibility public, analysisDate 2026-12-17T16:11:40Z, version "not provided". So the org key resolves from the project; do not ask the user for it.
- `GET /api/project_branches/list?project=...` -> only `main`, commit 86c24b8 ("Initial scaffold"), 0 bugs/vulnerabilities/smells.
- `GET /api/measures/component?component=...&metricKeys=new_violations,coverage,new_coverage,bugs` -> only `bugs=0`; no coverage, no new-code measures.
- `GET /api/qualitygates/get_by_project?project=...&organization=avishkar74` -> gate "Sonar way" (built-in, default).
- `GET /api/qualitygates/list?organization=avishkar74` -> Sonar way has SIX conditions, all on new code: new_security_rating, new_reliability_rating, new_maintainability_rating (GT 1), new_coverage LT 80, new_duplicated_lines_density GT 3, new_security_hotspots_reviewed LT 100. Not editable (manageConditions false).
- `GET /api/project_pull_requests/list?project=...` -> `[]`.
Meaning: (1) READS need no token. (2) The current gate is exactly the "Not computed" case (one analysis, nothing to compare against, status NONE, zero conditions evaluated, no coverage); the harness must treat that as FAILURE and does. (3) `sonar-setup`/defineNewCodeGate is NOT needed: the built-in gate already has new-code conditions, and a custom gate would need an admin token. (4) WRITING an analysis still needs SONAR_TOKEN, which is only a GitHub repo secret, so the analysis must be produced by GitHub Actions CI on a pushed branch or pull request; the harness then reads `project_status?projectKey=...&pullRequest=<n>` (or `&branch=`) anonymously. (5) OPEN USER DECISION: pushing `nightshift/harness` (or a PR) so CI can analyse it. Pushing a branch is not forbidden (main is), but the user has not approved it. Do not push until he says so. (6) Consequently prompt 07 (sonar.mjs) and prompt 14 (cli) must be revised to a READ-ONLY mode (no scanner run, no token), then sonar.mjs regenerated on Opus; the live-API behaviour has still never been exercised end to end.

## Omega findings (run from the USER'S terminal tab c2, never from Bash; Omega 1.4.2 SDK in ops/node_modules)
`omega doctor`: Node v24.16.0 OK; `shell sandbox` WARN: a local sandbox with network "none" is not enforceable on Windows (so Omega's sandbox cannot confine the build step; say so in the README); `AI connection` WARN: none connected; `chat default model` OK: `backend=claude-code · model=claude-opus-5-5` (both from C:\Users\chava\.omega\config.json); `backend vendor` WARN: backend "claude-code" isn't a vendor Connect knows.
`omega auth status`: store C:\Users\chava\.omega\connect.json, "No model providers configured yet", all 35 vendors (anthropic, openai, google, ollama, ...) not configured; "ToS acknowledged for subscription/OAuth paths: no".
Minimal call, verbatim result: `omega agents run 'Reply with exactly: provider check' --model claude-code:claude-opus-5-5 --workspace <scratchpad> --ephemeral --no-memory --no-browser --approval deny --max-model-calls 2` -> `omega-agents: Unknown model vendor 'claude-code' in 'claude-code:claude-opus-5-5'. Known: openai, anthropic, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, bedrock, cohere, ollama, sap-ai-core, vertex, vertex-anthropic, watsonx`. No provider/model/token line exists because no model was called.
`omega login --help`: the Claude-subscription path (`omega login claude --oauth`, reads no token, reuses local Claude Code) is documented as "ready for `omega chat --backend claude-code` and code-worker" ONLY, i.e. the interactive chat and code-worker, NOT `omega agents run` and NOT the SDK's `defineAgentProcess`. Using it would need the user to accept subscription terms (`--accept-subscription-terms`); the assistant must not accept terms for him and has not run any login. Other routes need an API key (none, no credits) or a local model server (ollama exists on his machine but only qwen2.5:7b, rejected as too weak).
Therefore: the Omega agents (triage, reviewer, reporter) are governed Omega agent PROCESSES with no model behind them. Omega provides: process definition and lifecycle, a record per process run, evidence artifacts (`ctx.artifacts.put`), and society-scoped memory that survives restarts (verified: `createMemoryScopeRef` + `os.memory.append` + `defineMemoryView`, scope "society", id "nightshift"). Their decisions (rank candidates, lower a family's rank after repeated rejections, never re-propose a rejected key, reject oversized or off-scope diffs) are DETERMINISTIC RULES over remembered outcomes, not model reasoning. The README must say exactly that and must not call them reasoning agents. Untested possibility: `omega subagent run --command tirion` would let an Omega-governed process delegate judgement to Tirion's model; not built, user's call.

## Omega -> Tirion delegation attempt (user decision: build `omega subagent run --command tirion`; short attempt, revert cleanly if it fails)
Design the user approved: the Omega agent PROCESS owns the memory, the process record and the DECISION and records why; only the reasoning call is delegated to Tirion's model (Claude plan, model named in the README), and Tirion supplies judgement, not the verdict. If it cannot be proven, keep the deterministic agents and say so in the README.
Facts found (from the user's terminal tab c2): `tirion --prompt -` reads the prompt from stdin, which is how `omega subagent run` passes `--task`; `--output-schema <JSON|@FILE>` forces a structured reply; `--mode ask` exists (read-only), but the provider/model flags are documented only for the Build role (`--build-provider-profile`, `--build-base-model`), so use `--mode build` with `--deny-tool` on write tools or confirm ask-mode routing first. Flags starting with `--` must be passed as `--arg=--flag` form to omega.
Attempt 1 (exact): `omega subagent run --command tirion --arg=--build-provider-profile --arg=claude-plan --arg=--build-base-model --arg=claude-opus-5-5 --arg=--mode --arg=build --arg=--ephemeral --arg=--prompt --arg=- --task 'Reply with exactly: provider check' --json` -> Omega spawned Tirion but with a stripped environment; Tirion exited with `error: configuration error: could not resolve a durable tirion home; set TIRION_HOME to an absolute path` (0 stdout bytes). No provider/model line, so NOT proven. Omega's subagent has no env-passthrough option (flags: --command --arg --task --max-depth --max-concurrent --store --cwd --json).
Attempt 2 (user granted that exact call once): `$env:TIRION_HOME = 'C:\Users\chava\AppData\Local\Tirion'; omega subagent run --command tirion ...same flags... --json` -> IDENTICAL failure: `Subagent cli_shell exited with code 1 after 2376ms`, `stderrPreview: error: configuration error: could not resolve a durable tirion home; set TIRION_HOME to an absolute path`, stdout 0 bytes, `sandboxMode: local`. Conclusion: Omega's `subagent run` launches the CLI with a fully scrubbed environment and offers no passthrough option, so a variable set in the shell never reaches Tirion. Not fixable from our side without a different mechanism (an env-setting wrapper command was NOT tried and must not be without the user's say-so). No provider/model line exists.
DECISION (per the user's rule "if it does not work, revert cleanly, keep the deterministic version, say so in the README"): REVERTED. Nothing was built; the only artifact, an untracked `.omega/` folder with subagent session logs, was deleted. The agents stay deterministic Omega processes. README must state: Omega agent processes + persistent memory + governed verify; decisions are rules; an attempt to delegate the reasoning call to Tirion via `omega subagent run` failed because the subagent env cannot carry TIRION_HOME (evidence above). Side effect to know: `$env:TIRION_HOME` is still set in the user's tab c2 (session-only; closing the tab clears it; it points at his existing Tirion dir and changes nothing for tirion runs).
Status: delegation NOT proven and ABANDONED for now. Deterministic agents are the shipped design. If it is proven: triage and reviewer call Tirion through this path with `--output-schema`, the process records the schema-valid answer plus its own decision; completion line (provider, model, tokens) must be pasted as proof, and `ops/prompts/11-omega-agents.md` rewritten to describe it (Opus stated explicitly).

## Scheduling (user): his 5-hour plan window resets at 2:30 AM tonight and again on Friday night. Size work to what fits before a reset; commit one file at a time; keep this file current so a window ending mid-task costs nothing.

## Chore contract (as designed; documented at the top of ops/harness/chore.mjs)
A chore is `{ name (kebab-case), detect(ctx)->Candidate[], prompt(candidate)->string, allowedPaths(candidate)->string[], check(ctx)->[{name,ok,detail}], finalize?(ctx)->{ok,detail?} }`.
Candidate `{ id, key, family, title, priority?, data? }`: key = identity of one proposal (a rejected key is not proposed again), family = group (repeated rejections lower its rank). Core must never mention a chore; `ops/test/core-is-chore-agnostic.test.mjs` greps `ops/harness` and `ops/agents` for chore words (dependency, semver, package.json, lockfile, outdated, doc(s), readme, markdown, drift, changelog) and needs `ops/agents` to exist.
Loop rule: red gate => reject (reviewer not asked); green gate => the Omega reviewer must also approve and can only reject; any throw => reject; rejected => worktree and branch discarded; accepted => branch kept; every decision attested in a hash chain verified before each append; Sonar "Not computed" (status NONE, no conditions, NO_VALUE, no new-code condition) is a FAILURE; an unavailable analyser fails closed.
`finalize` exists because Tirion cannot run `npm install` unattended: the dependency chore's prompt tells Tirion to edit package.json only, and `finalize` regenerates the lockfile with `npm install --package-lock-only --ignore-scripts --no-audit --no-fund`; the gate then judges the result.
README security section MUST say (user's wording, recorded in README now): the build step runs with the same Tirion configuration as the operator, which includes stored credentials, so isolation between the build step and the credential store is NOT achieved in this environment; a documented limitation, not a claim of isolation.
Security: stripped env (allow-list; drops credential-looking names; two distinct empty npmrc files; ignore-scripts; CI=1), 7-day minimum release age, scope check against protectedPaths. Not guaranteed: the build step runs as the user's OS user, so it could read files the user can read; the README must say so.

## Done (what is actually true)
- `ops/harness/*` (9 files) produced by Tirion on the plan (haiku-5-5), each reviewed by the assistant and committed one per commit; the oracle tests that cover them pass (attest/env/worktree/chore 18, loop/builder/sonar/attest 37; counts overlap).
- Prompts 01-14 written and committed.
- Before the pivot, one real dependency-watch run on the assistant-written code: semver 7.5.4 -> 7.8.6 (7.9.0 excluded by the 7-day rule), Tirion edited package.json, lockfile regenerated by `finalize`, scope/install/tests passed, static analysis `unavailable` (no SONAR_TOKEN) => REJECT and discard; attestation #2 (commit 887efb7b2bfef5170efe1c9aa624d99b4f5177f9); chain verified (length 3). That run used the old hand-written code, so it does NOT count as the end-to-end acceptance.
- Provider proofs (above); anonymous Sonar probes (above); model policy and per-file model table (above).

## NOT done (do not tick any of these until it has actually happened)
- Tirion-produced: prompts 10 (win-fsync-shim), 11 (omega-agents), 12 (dependency chore), 13 (docs-drift chore), 14 (chores/index.mjs + cli.mjs; sonar-setup is no longer needed, drop it from 14).
- Tirion-written tests replacing `ops/test/*` and `helpers.mjs` (separate call per file, from the spec, not from the module); then delete the oracle tests and `.spec`.
- Revised sonar.mjs (read-only, Opus) and revised prompts 07 and 14.
- Opus read-only review of attest, gate, loop.
- App `src/` and `test/` regenerated through Tirion (before any chore run).
- THE ACCEPTANCE: one real dependency through detect, triage, Tirion build, gate, review, attestation on Tirion-written code, with Tirion making the change; the reject path demonstrated (a "Not computed" Sonar rejection is a real one); then docs-drift through the same harness with no core change. Neither has happened on Tirion-written code.
- README rewrite (authorship statement, which model wrote what, honest results, Sonar read-only mode, Omega limits), then a final HANDOFF.
- Omega model question: ANSWERED (delegation to Tirion attempted, see its section; not proven), see "Omega findings" (no model route; decisions are deterministic rules). Open design choice for the user: route triage/reviewer reasoning through `omega subagent run --command tirion` (a CLI subagent), or leave them rule-based. Not built.

## Next three steps
1. In the user's terminal run prompt 10 (shim) then 11 (omega-agents), plumbing = Tirion's choice for 10, Opus for 11 (it holds triage and reviewer, trust-relevant). After each: read the file, run `cd ops; node --test test/agents.test.mjs test/core-is-chore-agnostic.test.mjs`, record the completion line in the model table, commit that one file.
2. Run 12 (dependency chore, Opus) and 13 (docs-drift, Opus), review, run `test/dependency-watch.test.mjs` and `test/docs-drift.test.mjs`, commit each. Revise 07 and 14, regenerate sonar.mjs (Opus) and the cli (read-only Sonar), commit; commit the staged deletions once their replacements exist; `npm --prefix ops test` must be green.
3. Ask the user the push question (CI analysis of a branch), regenerate app fixtures and tests via Tirion, do the real runs, then rewrite README and this file.

## Working notes
- Commit one Tirion file per commit, message says what changed and why; run the tests after every change; update this file whenever state changes. Never edit the existing app test suite to make a change pass.
- Tirion in the terminal printed "Vortex unavailable ... organization avishkar74" on every call: harmless.
- Leftover: a pulled docker image `sonarqube:community` (not running, not used); `docker rmi sonarqube:community` removes it if wanted.
