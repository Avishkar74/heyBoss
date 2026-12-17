import { changedFiles } from "./worktree.mjs";
import { pathMatches } from "./chore.mjs";
import { canonical, run as defaultRun, sha256, tail } from "./util.mjs";

const stage = (name, status, detail) => ({ name, status, ok: status === "passed", detail: String(detail ?? "").slice(0, 1500) });

/**
 * The gate decides. It runs against the finished worktree and nothing in it is reported by the
 * agents: scope, the existing test suite, static analysis, then the chore's own checks.
 * Anything other than "passed" counts as red; an unavailable analyser fails closed.
 */
export async function runGate({ wt, config, chore, candidate, env, sonar, run = defaultRun, now = () => new Date().toISOString() }) {
  const stages = [];
  const files = await changedFiles(wt, env);

  // 1. scope: only what the chore allows, nothing that judges the change
  const allowed = chore.allowedPaths(candidate);
  const protectedHits = files.filter((f) => pathMatches(f.path, config.protectedPaths));
  const outside = files.filter((f) => !pathMatches(f.path, allowed));
  if (files.length === 0) stages.push(stage("scope", "failed", "the builder changed nothing"));
  else if (protectedHits.length) stages.push(stage("scope", "failed", `protected paths touched: ${protectedHits.map((f) => f.path).join(", ")}`));
  else if (outside.length) stages.push(stage("scope", "failed", `outside the allowed paths: ${outside.map((f) => f.path).join(", ")}`));
  else stages.push(stage("scope", "passed", files.map((f) => `${f.status} ${f.path}`).join("; ")));

  const skipRest = stages[0].status !== "passed";
  const skipped = (name) => stage(name, "skipped", "an earlier stage failed");

  // 2. setup + existing test suite, in the stripped environment
  if (skipRest) {
    stages.push(skipped("setup"), skipped("tests"));
  } else {
    const setup = await run(config.install.cmd, config.install.args, { cwd: wt.path, env, timeoutMs: config.stepTimeoutMs });
    stages.push(stage("setup", setup.code === 0 ? "passed" : "failed", setup.code === 0 ? "installed" : tail(setup.stderr || setup.stdout)));
    if (setup.code !== 0) {
      stages.push(skipped("tests"));
    } else {
      const tests = await run(config.test.cmd, config.test.args, { cwd: wt.path, env, timeoutMs: config.stepTimeoutMs });
      stages.push(stage("tests", tests.code === 0 ? "passed" : "failed", tail(tests.stdout + tests.stderr, 12)));
    }
  }

  // 3. static analysis
  if (stages.some((s) => s.status !== "passed")) {
    stages.push(skipped("static-analysis"));
  } else {
    let result;
    try {
      result = await sonar.analyze({ wt });
    } catch (error) {
      result = { status: "unavailable", detail: `analyser threw: ${error.message}` };
    }
    stages.push(stage("static-analysis", result.status === "passed" ? "passed" : result.status === "failed" ? "failed" : "unavailable", result.detail));
  }

  // 4. the chore's own definition of a good change
  if (stages.some((s) => s.status !== "passed")) {
    stages.push(skipped("chore-checks"));
  } else {
    let checks;
    try {
      checks = await chore.check({ wt, env, run, candidate, files, now });
    } catch (error) {
      checks = [{ name: "chore-check-threw", ok: false, detail: error.message }];
    }
    if (!Array.isArray(checks) || checks.length === 0) checks = [{ name: "chore-checks", ok: false, detail: "the chore returned no checks" }];
    for (const c of checks) stages.push(stage(`chore:${c.name}`, c.ok ? "passed" : "failed", c.detail));
  }

  const pass = stages.every((s) => s.status === "passed");
  const digest = sha256(canonical(stages.map(({ name, status, detail }) => ({ name, status, detail }))));
  return { pass, digest, stages, files };
}
