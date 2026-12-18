Create the file ops/harness/gate.mjs. Touch no other file.
Node 24 ES module. Imports (all exist): { changedFiles } from "./worktree.mjs"; { pathMatches } from "./chore.mjs"; { canonical, run as defaultRun, sha256, tail } from "./util.mjs".
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/gate.mjs
Never mention any specific chore in this file or its comments. Do not use the words: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog.

Export: async runGate({ wt, config, chore, candidate, env, sonar, run = defaultRun, now }) -> { pass, digest, stages, files }.
The gate decides; nothing in it comes from an agent's self-report. Each stage is { name, status, ok, detail } where status is "passed" | "failed" | "skipped" | "unavailable", ok = (status === "passed"), detail is a string cut to 1500 chars.
files = await changedFiles(wt, env).
Stages, in order:
1. "scope": files empty -> failed "the builder changed nothing". Any file matching config.protectedPaths (pathMatches) -> failed "protected paths touched: a, b". Any file NOT matching chore.allowedPaths(candidate) -> failed "outside the allowed paths: a, b". Otherwise passed with detail "M a; A b" (status + path).
2. If scope did not pass: "setup", "tests", "static-analysis" and "chore-checks" are all stages with status "skipped" and detail "an earlier stage failed".
3. "setup": run config.install.cmd/args in wt.path with env and timeout config.stepTimeoutMs. exit 0 -> passed "installed", else failed with tail(stderr||stdout). If it failed, "tests" is skipped.
4. "tests": run config.test.cmd/args the same way; passed iff exit 0; detail tail(stdout+stderr, 12).
5. "static-analysis": only if every earlier stage passed (else skipped). Call await sonar.analyze({ wt }); if it throws, treat as { status: "unavailable", detail: "analyser threw: <message>" }. Map result.status "passed"->passed, "failed"->failed, anything else -> "unavailable". Detail = result.detail.
6. chore checks: only if every earlier stage passed (else one skipped stage "chore-checks"). Call await chore.check({ wt, env, run, candidate, files, now }); if it throws use [{ name: "chore-check-threw", ok:false, detail: error.message }]. If the result is not a non-empty array use [{ name: "chore-checks", ok:false, detail: "the chore returned no checks" }]. Each check becomes a stage named `chore:${name}`, passed if check.ok else failed.
pass = every stage passed. digest = sha256(canonical(stages mapped to {name,status,detail})).
