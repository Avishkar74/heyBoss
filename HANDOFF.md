# Handoff

Branch `nightshift/harness`. All 91 harness tests and the 3 app tests pass (`npm --prefix ops test`, `npm test`).

## Where I stopped
- Harness, Omega agents, dependency-watch and docs-drift are built and tested. README is current.
- One real run done: dependency-watch, Tirion edit succeeded, **rejected** because `SONAR_TOKEN` was not set (attestation #2, commit 887efb7).

## Next, in order
1. In the terminal where the Claude plan is configured, set `$env:SONAR_TOKEN`, `$env:SONAR_ORGANIZATION` (and `$env:SONAR_PROJECT_KEY` if the key is not `heyBoss`). I could not read the GitHub repo secret; it exists only inside Actions.
2. `node ops/sonar-setup.mjs` once (needs an admin token) to define the new-code gate, then `node ops/cli.mjs dependency-watch`. Expect either an accept, or a rejection that names the real condition (for example `new_coverage` NO_VALUE). Both are valid demo outcomes.
3. `node ops/cli.mjs docs-drift` for the second chore (run it from the same shell).
4. Update "What has actually been run" in README with the real results. Commit `runs/attestations.jsonl`.

## Things to know
- Run Tirion/Omega-dependent commands from the user's own terminal tab. The Claude desktop Bash tool sees a different Tirion config (7B Ollama fallback) and a redirected AppData.
- `ops/envcheck.ps1` prints variable names only. The terminal had no TIRION/OMEGA/ANTHROPIC variables; the plan is the Tirion profile `claude-plan`.
- runs/omega (Omega memory) is local state, not committed. I reset it once before the last run.
- A pulled `sonarqube:community` Docker image is left over (not running, not used). `docker rmi sonarqube:community` if you want the space.
