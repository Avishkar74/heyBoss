Create the file ops/harness/sonar.mjs. Touch no other file.
Node 24 ES module. Imports: fs, path, { run as defaultRun, tail } from "./util.mjs" (exists).
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/sonar.mjs
No chore-specific words (no: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog).

SonarQube Cloud gate adapter. The rule it exists to enforce: "Not computed" is a FAILURE, never a pass.

Exports:
1. evaluateProjectStatus(projectStatus) -> { status: "passed"|"failed"|"unavailable", detail, conditions? }.
   - Not an object -> unavailable, detail "no quality gate status in the response".
   - conditions = projectStatus.conditions if an array else []. summary = conditions as "metricKey STATUS (actual vs threshold)" joined by "; ".
   - Collect reasons: status not "OK" and not "ERROR" -> "Not computed: gate status is <status or missing>"; zero conditions -> "Not computed: the gate has no conditions, so nothing was evaluated"; any condition with status "NO_VALUE" -> "Not computed: no value for <metricKeys> (for example no coverage report was provided)"; conditions exist but none has a metricKey starting "new_" -> "the gate has no condition on new code, so it is not enforcing anything about this change".
   - Any reasons -> failed, detail `${reasons.join(". ")}. Conditions: ${summary or "none"}`.
   - Else if status is "OK" and every condition status is "OK" -> passed, detail "all N conditions OK: <summary>". Else failed, detail "quality gate ERROR: " plus each non-OK condition as "metricKey STATUS (actual vs threshold)".
2. createSonarCloud({ host = "https://sonarcloud.io", organization, projectKey, token, baseEnv = process.env, image = "sonarsource/sonar-scanner-cli", coverage, stepEnv, run = defaultRun, fetchImpl = globalThis.fetch, sleep (promise timer), pollMs = 5000, waitMs = 300000 }) -> { analyze({ wt }) }.
   Key/org/token default from baseEnv SONAR_PROJECT_KEY, SONAR_ORGANIZATION, SONAR_TOKEN. api(pathAndQuery) does GET host+path with header `Authorization: Bearer <token>`, throws if !res.ok, returns res.json().
   analyze: token missing -> unavailable "SONAR_TOKEN is not set in the orchestrator environment"; key or org missing -> unavailable "SONAR_PROJECT_KEY and SONAR_ORGANIZATION are required for SonarQube Cloud".
   If `coverage` ({cmd,args}) is given: run it in wt.path with env stepEnv (300s); if it fails or wt.path/lcov.info does not exist -> unavailable "no coverage report could be produced: <tail>".
   Run the scanner: run("docker", ["run","--rm","-e","SONAR_TOKEN","-v",`${wt.path}:/usr/src`,image, `-Dsonar.host.url=${host}`, `-Dsonar.organization=${org}`, `-Dsonar.projectKey=${key}`, "-Dsonar.sources=src","-Dsonar.scm.disabled=true", `-Dsonar.branch.name=${basename of wt.path}`, plus "-Dsonar.javascript.lcov.reportPaths=lcov.info" when coverage is set], { env: { ...baseEnv, SONAR_TOKEN: token }, timeoutMs: 600000 }). The token must NOT appear in the argument list. Non-zero exit -> unavailable "scanner failed (exit N): <tail of output>".
   Read wt.path/.scannerwork/report-task.txt and take the value of the line `ceTaskId=...`; missing -> unavailable "the scanner produced no report-task.txt, so there is no analysis to read".
   Poll GET /api/ce/task?id=<id> (URL-encoded) until task.status is "SUCCESS" (FAILED/CANCELED -> unavailable "analysis task <status>"; sleep(pollMs) between polls; after waitMs -> unavailable "timed out waiting for the analysis to be processed"). Then GET /api/qualitygates/project_status?analysisId=<task.analysisId> and return evaluateProjectStatus(response.projectStatus). Any thrown error while reading -> unavailable "could not read the gate result: <message>".
3. createMissingSonar(reason = "static analysis is not configured") -> { async analyze() } always returning { status: "unavailable", detail: reason }.
4. NEW_CODE_CONDITIONS: array of { metric, op, error }: new_violations GT "0"; new_security_rating GT "1"; new_reliability_rating GT "1"; new_coverage LT "80"; new_duplicated_lines_density GT "3".
5. defineNewCodeGate({ host, token, organization, projectKey, gateName = "nightshift-new-code", fetchImpl }): POST (form-urlencoded, Bearer auth, organization included in every body) to /api/qualitygates/create {name}, then /create_condition {gateName, metric, op, error} for each NEW_CODE_CONDITIONS entry, then /select {gateName, projectKey}. Throw on any non-ok response with the endpoint and status. Return { gateName, conditions }.
