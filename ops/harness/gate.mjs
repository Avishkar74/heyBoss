import { changedFiles } from "./worktree.mjs";
import { pathMatches } from "./chore.mjs";
import { canonical, run as defaultRun, sha256, tail } from "./util.mjs";

const DETAIL_LIMIT = 1500;

const stage = (name, status, detail) => ({
  name,
  status,
  ok: status === "passed",
  detail: String(detail ?? "").slice(0, DETAIL_LIMIT),
});

const skippedStage = (name) => stage(name, "skipped", "an earlier stage failed");

const fileList = (entries) => entries.map((f) => f.path).join(", ");

// Decides from observed results only: the working tree, the configured commands,
// the analyser and the chore's own checks. Nothing here reads an agent's report.
export async function runGate({
  wt,
  config,
  chore,
  candidate,
  env,
  sonar,
  run = defaultRun,
  now = () => new Date().toISOString(),
}) {
  const stages = [];
  const files = await changedFiles(wt, env);

  // 1. scope
  const allowed = chore.allowedPaths(candidate);
  const protectedHits = files.filter((f) => pathMatches(f.path, config.protectedPaths));
  const outside = files.filter((f) => !pathMatches(f.path, allowed));

  if (files.length === 0) {
    stages.push(stage("scope", "failed", "the builder changed nothing"));
  } else if (protectedHits.length > 0) {
    stages.push(stage("scope", "failed", `protected paths touched: ${fileList(protectedHits)}`));
  } else if (outside.length > 0) {
    stages.push(stage("scope", "failed", `outside the allowed paths: ${fileList(outside)}`));
  } else {
    stages.push(stage("scope", "passed", files.map((f) => `${f.status} ${f.path}`).join("; ")));
  }

  const scopeOk = stages[0].status === "passed";

  // 2. setup, then the existing test run
  if (!scopeOk) {
    stages.push(skippedStage("setup"), skippedStage("tests"));
  } else {
    const setup = await run(config.install.cmd, config.install.args, {
      cwd: wt.path,
      env,
      timeoutMs: config.stepTimeoutMs,
    });
    const setupOk = setup.code === 0;
    stages.push(
      stage("setup", setupOk ? "passed" : "failed", setupOk ? "installed" : tail(setup.stderr || setup.stdout)),
    );

    if (!setupOk) {
      stages.push(skippedStage("tests"));
    } else {
      const tests = await run(config.test.cmd, config.test.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      stages.push(
        stage("tests", tests.code === 0 ? "passed" : "failed", tail(tests.stdout + tests.stderr, 12)),
      );
    }
  }

  const allPassedSoFar = () => stages.every((s) => s.status === "passed");

  // 3. static analysis; an analyser that throws or reports anything unknown is unavailable
  if (!allPassedSoFar()) {
    stages.push(skippedStage("static-analysis"));
  } else {
    let result;
    try {
      result = await sonar.analyze({ wt });
    } catch (error) {
      result = { status: "unavailable", detail: `analyser threw: ${error.message}` };
    }
    const status =
      result.status === "passed" ? "passed" : result.status === "failed" ? "failed" : "unavailable";
    stages.push(stage("static-analysis", status, result.detail));
  }

  // 4. the chore's own checks
  if (!allPassedSoFar()) {
    stages.push(skippedStage("chore-checks"));
  } else {
    let checks;
    try {
      checks = await chore.check({ wt, env, run, candidate, files, now });
    } catch (error) {
      checks = [{ name: "chore-check-threw", ok: false, detail: error.message }];
    }
    if (!Array.isArray(checks) || checks.length === 0) {
      checks = [{ name: "chore-checks", ok: false, detail: "the chore returned no checks" }];
    }
    for (const check of checks) {
      stages.push(stage(`chore:${check.name}`, check.ok ? "passed" : "failed", check.detail));
    }
  }

  const pass = allPassedSoFar();
  const digest = sha256(canonical(stages.map(({ name, status, detail }) => ({ name, status, detail }))));
  return { pass, digest, stages, files };
}
