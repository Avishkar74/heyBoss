import { changedFiles } from "./worktree.mjs";
import { pathMatches } from "./chore.mjs";
import { canonical, run as defaultRun, sha256, tail } from "./util.mjs";

const DETAIL_LIMIT = 1500;
const LINK_MODES = new Set(["120000", "160000"]);

const stage = (name, status, detail) => ({
  name,
  status,
  ok: status === "passed",
  detail: String(detail ?? "").slice(0, DETAIL_LIMIT),
});

const skippedStage = (name) => stage(name, "skipped", "an earlier stage failed");

const reasonOf = (error) => String(error?.message ?? error);

const fileList = (entries) => entries.map((f) => f.path).join(", ");

// A path the scope check cannot trust: traversal, a quoted (C-escaped) path, or an absolute path.
const isUnsafePath = (file) => {
  if (typeof file !== "string" || file === "") return true;
  const p = file.normalize("NFC").replace(/\\/g, "/");
  return p.includes("..") || p.includes('"') || p.startsWith("/");
};

// A finite number, or a non-empty string that parses to one.
const isNumericValue = (value) => {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string" || value.trim() === "") return false;
  return Number.isFinite(Number(value));
};

// Maps whatever the analyser returned onto passed / failed / unavailable. Throws nothing it is not asked to.
function normaliseAnalysis(result) {
  if (!result || typeof result !== "object" || typeof result.status !== "string") {
    return { status: "unavailable", detail: "the analyser returned no result with a status" };
  }
  if (result.status === "failed") return { status: "failed", detail: result.detail };
  if (result.status !== "passed") {
    return { status: "unavailable", detail: `analyser status ${result.status}: ${String(result.detail ?? "")}` };
  }
  const { conditions } = result;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return { status: "unavailable", detail: "the analyser passed without any conditions, so nothing was evaluated" };
  }
  const missing = conditions.filter((c) => !c || typeof c !== "object" || !isNumericValue(c.actualValue));
  if (missing.length > 0) {
    const names = missing.map((c) => String(c?.metricKey ?? "unknown metric")).join(", ");
    return { status: "unavailable", detail: `Not computed: no numeric value for ${names}` };
  }
  return { status: "passed", detail: result.detail };
}

// Decides from observed results only: the working tree, the configured commands,
// the analyser and the chore's own checks. Nothing here reads an agent's report.
// Every stage body is guarded: an exception becomes a failed stage with its reason, and later stages are skipped.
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
  let files = [];
  const allPassedSoFar = () => stages.every((s) => s.status === "passed");

  // 1. scope
  try {
    files = await changedFiles(wt, env);
    const allowed = chore.allowedPaths(candidate);
    if (!Array.isArray(allowed)) throw new Error("the chore's allowedPaths did not return an array");
    const unsafe = files.filter((f) => isUnsafePath(f.path));
    const protectedHits = files.filter((f) => pathMatches(f.path, config.protectedPaths));
    // mode is absent for callers whose changedFiles predates it; then the check is skipped.
    const links = files.filter((f) => f.mode !== undefined && LINK_MODES.has(String(f.mode)));
    const outside = files.filter((f) => !pathMatches(f.path, allowed));

    if (files.length === 0) {
      stages.push(stage("scope", "failed", "the builder changed nothing"));
    } else if (unsafe.length > 0) {
      stages.push(stage("scope", "failed", `unsafe paths: ${fileList(unsafe)}`));
    } else if (protectedHits.length > 0) {
      stages.push(stage("scope", "failed", `protected paths touched: ${fileList(protectedHits)}`));
    } else if (links.length > 0) {
      const described = links.map((f) => `${f.path} (mode ${f.mode})`).join(", ");
      stages.push(stage("scope", "failed", `symlinks or gitlinks are not allowed: ${described}`));
    } else if (outside.length > 0) {
      stages.push(stage("scope", "failed", `outside the allowed paths: ${fileList(outside)}`));
    } else {
      stages.push(stage("scope", "passed", files.map((f) => `${f.status} ${f.path}`).join("; ")));
    }
  } catch (error) {
    stages.push(stage("scope", "failed", `scope check threw: ${reasonOf(error)}`));
  }

  // 2. setup
  if (!allPassedSoFar()) {
    stages.push(skippedStage("setup"));
  } else {
    try {
      const setup = await run(config.install.cmd, config.install.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      const setupOk = setup?.code === 0;
      stages.push(
        stage("setup", setupOk ? "passed" : "failed", setupOk ? "installed" : tail(setup?.stderr || setup?.stdout)),
      );
    } catch (error) {
      stages.push(stage("setup", "failed", `setup threw: ${reasonOf(error)}`));
    }
  }

  // 3. the existing test run
  if (!allPassedSoFar()) {
    stages.push(skippedStage("tests"));
  } else {
    try {
      const tests = await run(config.test.cmd, config.test.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      stages.push(
        stage(
          "tests",
          tests?.code === 0 ? "passed" : "failed",
          tail(`${tests?.stdout ?? ""}${tests?.stderr ?? ""}`, 12),
        ),
      );
    } catch (error) {
      stages.push(stage("tests", "failed", `tests threw: ${reasonOf(error)}`));
    }
  }

  // 4. static analysis; an analyser that throws or reports anything unknown or unproven is unavailable
  if (!allPassedSoFar()) {
    stages.push(skippedStage("static-analysis"));
  } else {
    let analysis;
    try {
      analysis = normaliseAnalysis(await sonar.analyze({ wt }));
    } catch (error) {
      analysis = { status: "unavailable", detail: `analyser threw: ${reasonOf(error)}` };
    }
    stages.push(stage("static-analysis", analysis.status, analysis.detail));
  }

  // 5. the chore's own checks; only ok === true passes
  if (!allPassedSoFar()) {
    stages.push(skippedStage("chore-checks"));
  } else {
    let checks;
    try {
      checks = await chore.check({ wt, env, run, candidate, files, now });
    } catch (error) {
      checks = [{ name: "chore-check-threw", ok: false, detail: reasonOf(error) }];
    }
    if (!Array.isArray(checks) || checks.length === 0) {
      checks = [{ name: "chore-checks", ok: false, detail: "the chore returned no checks" }];
    }
    for (const check of checks) {
      const name = String(check?.name ?? "unnamed");
      stages.push(stage(`chore:${name}`, check?.ok === true ? "passed" : "failed", check?.detail));
    }
  }

  const pass = stages.length > 0 && allPassedSoFar();
  const digest = sha256(canonical(stages.map(({ name, status, detail }) => ({ name, status, detail }))));
  return { pass, digest, stages, files };
}
