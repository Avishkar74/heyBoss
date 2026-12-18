Replace the file ops/harness/sonar.mjs completely with a new implementation. Touch no other file.
Node 24 ES module. Imports: { run as defaultRun } from "./util.mjs" (exists; run(cmd, args, {cwd, env, timeoutMs}) never rejects, returns {code, stdout, stderr}).
Behavioural reference for the status evaluation only (read it, then write your own, do not copy): .spec/harness/sonar.mjs
No chore-specific words (no: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog).

SonarQube Cloud gate READER. It never runs a scanner and never sees a token: the project is public, so reads are anonymous, and analyses are produced elsewhere (CI). The rule it exists to enforce: "Not computed" is a FAILURE, never a pass, and a gate that does not exist for the exact commit being judged is also a failure.

Exports:
1. evaluateProjectStatus(projectStatus) -> { status: "passed"|"failed"|"unavailable", detail, conditions? }.
   - Not an object -> unavailable, detail "no quality gate status in the response".
   - conditions = projectStatus.conditions if an array else []. summary = conditions as "metricKey STATUS (actual vs threshold)" (actualValue vs errorThreshold) joined by "; ".
   - Collect reasons: status not "OK" and not "ERROR" -> "Not computed: gate status is <status or missing>"; zero conditions -> "Not computed: the gate has no conditions, so nothing was evaluated"; any condition with status "NO_VALUE" -> "Not computed: no value for <metricKeys> (for example no coverage report was provided)"; conditions exist but none has a metricKey starting "new_" -> "the gate has no condition on new code, so it is not enforcing anything about this change".
   - Any reasons -> failed, detail `${reasons.join(". ")}. Conditions: ${summary or "none"}`, with conditions.
   - Else if status is "OK" and every condition status is "OK" -> passed, detail "all N conditions OK: <summary>". Else failed, detail "quality gate ERROR: " plus each non-OK condition as "metricKey STATUS (actual vs threshold)".
2. createSonarCloud({ host = "https://sonarcloud.io", projectKey, baseEnv = process.env, fetchImpl = globalThis.fetch, run = defaultRun }) -> { analyze({ wt }) }.
   projectKey defaults to baseEnv.SONAR_PROJECT_KEY. No token, no Authorization header, no docker, no scanner anywhere.
   analyze({ wt }) (wt has .path, .branch, .baseCommit) returns { status, detail, conditions? } and NEVER throws:
   - projectKey missing -> unavailable "SONAR_PROJECT_KEY is not set, so there is no project to read".
   - commit = stdout of run("git", ["rev-parse", "HEAD"], { cwd: wt.path }); non-zero -> unavailable "could not read the commit under judgement".
   - GET host/api/project_pull_requests/list?project=<encoded key>; non-ok -> unavailable "could not read pull requests: HTTP <status>". Find the pull request whose `branch` equals wt.branch (take the highest `key` if several). None -> unavailable `no SonarQube Cloud analysis exists for ${wt.branch}: a pull request has to be opened and analysed by CI before it can be judged (the free plan does not expose branch gates); a missing analysis is a failure, not a pass`.
   - If that pull request's commit.sha is not equal to the commit -> unavailable `the analysis on ${wt.branch} is for commit ${theirs first 12}, not ${commit first 12}`.
   - GET host/api/qualitygates/project_status?projectKey=<key>&pullRequest=<encoded pull request key>; non-ok -> unavailable "could not read the gate result: HTTP <status>". Return evaluateProjectStatus(json.projectStatus).
   - Any thrown error anywhere -> unavailable `could not read the gate result: ${message}`.
3. createMissingSonar(reason = "static analysis is not configured") -> { async analyze() } always returning { status: "unavailable", detail: reason }.
Do not export anything else.
