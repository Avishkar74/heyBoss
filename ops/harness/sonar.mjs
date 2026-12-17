import fs from "node:fs";
import path from "node:path";
import { run as defaultRun, tail } from "./util.mjs";

const DEFAULT_HOST = "https://sonarcloud.io";

/**
 * Turn SonarQube Cloud's quality-gate answer into a verdict. Only an explicit OK with real,
 * computed new-code conditions is a pass. "Not computed" (status NONE, no conditions, a
 * condition without a value, or a gate with no new-code condition at all) is a failure with
 * the reason spelled out, never a pass. A dashboard that looks green is not evidence.
 */
export function evaluateProjectStatus(projectStatus) {
  if (!projectStatus || typeof projectStatus !== "object") return { status: "unavailable", detail: "no quality gate status in the response" };
  const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  const summary = conditions.map((c) => `${c.metricKey} ${c.status}${c.actualValue !== undefined ? ` (${c.actualValue} vs ${c.errorThreshold})` : ""}`).join("; ");
  const reasons = [];
  if (projectStatus.status !== "OK" && projectStatus.status !== "ERROR") reasons.push(`Not computed: gate status is ${projectStatus.status ?? "missing"}`);
  if (conditions.length === 0) reasons.push("Not computed: the gate has no conditions, so nothing was evaluated");
  const unvalued = conditions.filter((c) => c.status === "NO_VALUE");
  if (unvalued.length) reasons.push(`Not computed: no value for ${unvalued.map((c) => c.metricKey).join(", ")} (for example no coverage report was provided)`);
  if (conditions.length && !conditions.some((c) => /^new_/.test(c.metricKey))) reasons.push("the gate has no condition on new code, so it is not enforcing anything about this change");
  if (reasons.length) return { status: "failed", detail: `${reasons.join(". ")}. Conditions: ${summary || "none"}`, conditions };
  const failed = conditions.filter((c) => c.status !== "OK");
  if (projectStatus.status === "OK" && failed.length === 0) return { status: "passed", detail: `all ${conditions.length} conditions OK: ${summary}`, conditions };
  return { status: "failed", detail: `quality gate ERROR: ${failed.map((c) => `${c.metricKey} ${c.status} (${c.actualValue} vs ${c.errorThreshold})`).join("; ")}`, conditions };
}

/**
 * SonarQube Cloud analysis of the worktree: run the scanner, wait for THAT analysis to be processed,
 * then read the real condition results for it from the API. The token stays in this orchestrator
 * process; install, test and build steps never see it.
 */
export function createSonarCloud({
  host = DEFAULT_HOST, organization, projectKey, token, baseEnv = process.env, image = "sonarsource/sonar-scanner-cli",
  coverage, stepEnv, run = defaultRun, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000, waitMs = 300_000
} = {}) {
  const key = projectKey ?? baseEnv.SONAR_PROJECT_KEY;
  const org = organization ?? baseEnv.SONAR_ORGANIZATION;
  const auth = () => token ?? baseEnv.SONAR_TOKEN;

  async function api(pathAndQuery) {
    const res = await fetchImpl(`${host}${pathAndQuery}`, { headers: { Authorization: `Bearer ${auth()}` } });
    if (!res.ok) throw new Error(`${pathAndQuery.split("?")[0]} answered ${res.status}`);
    return res.json();
  }

  return {
    async analyze({ wt }) {
      if (!auth()) return { status: "unavailable", detail: "SONAR_TOKEN is not set in the orchestrator environment" };
      if (!key || !org) return { status: "unavailable", detail: "SONAR_PROJECT_KEY and SONAR_ORGANIZATION are required for SonarQube Cloud" };

      if (coverage) {
        const cov = await run(coverage.cmd, coverage.args, { cwd: wt.path, env: stepEnv, timeoutMs: 300_000 });
        if (cov.code !== 0 || !fs.existsSync(path.join(wt.path, "lcov.info"))) return { status: "unavailable", detail: `no coverage report could be produced: ${tail(cov.stderr || cov.stdout, 4)}` };
      }

      const scan = await run("docker", [
        "run", "--rm", "-e", "SONAR_TOKEN", "-v", `${wt.path}:/usr/src`, image,
        `-Dsonar.host.url=${host}`, `-Dsonar.organization=${org}`, `-Dsonar.projectKey=${key}`,
        "-Dsonar.sources=src", "-Dsonar.scm.disabled=true", `-Dsonar.branch.name=${path.basename(wt.path)}`,
        ...(coverage ? ["-Dsonar.javascript.lcov.reportPaths=lcov.info"] : [])
      ], { env: { ...baseEnv, SONAR_TOKEN: auth() }, timeoutMs: 600_000 });
      if (scan.code !== 0) return { status: "unavailable", detail: `scanner failed (exit ${scan.code}): ${tail(scan.stdout + scan.stderr, 6)}` };

      let ceTaskId;
      try {
        ceTaskId = fs.readFileSync(path.join(wt.path, ".scannerwork", "report-task.txt"), "utf8").match(/^ceTaskId=(.+)$/m)?.[1]?.trim();
      } catch { /* handled below */ }
      if (!ceTaskId) return { status: "unavailable", detail: "the scanner produced no report-task.txt, so there is no analysis to read" };

      try {
        const deadline = Date.now() + waitMs;
        let task;
        do {
          task = (await api(`/api/ce/task?id=${encodeURIComponent(ceTaskId)}`)).task;
          if (task.status === "SUCCESS") break;
          if (task.status === "FAILED" || task.status === "CANCELED") return { status: "unavailable", detail: `analysis task ${task.status}` };
          await sleep(pollMs);
        } while (Date.now() < deadline);
        if (task.status !== "SUCCESS") return { status: "unavailable", detail: "timed out waiting for the analysis to be processed" };
        const { projectStatus } = await api(`/api/qualitygates/project_status?analysisId=${encodeURIComponent(task.analysisId)}`);
        return evaluateProjectStatus(projectStatus);
      } catch (error) {
        return { status: "unavailable", detail: `could not read the gate result: ${error.message}` };
      }
    }
  };
}

/** For environments without SonarQube Cloud. Always "unavailable", so the gate stays red: it never waives itself. */
export function createMissingSonar(reason = "static analysis is not configured") {
  return { async analyze() { return { status: "unavailable", detail: reason }; } };
}

/**
 * One-time setup (needs an admin token): a gate whose conditions are all on new code, attached to the project.
 * Run by ops/sonar-setup.mjs. Idempotent only in the sense that it fails loudly if the gate already exists.
 */
export const NEW_CODE_CONDITIONS = [
  { metric: "new_violations", op: "GT", error: "0" },
  { metric: "new_security_rating", op: "GT", error: "1" },
  { metric: "new_reliability_rating", op: "GT", error: "1" },
  { metric: "new_coverage", op: "LT", error: "80" },
  { metric: "new_duplicated_lines_density", op: "GT", error: "3" }
];

export async function defineNewCodeGate({ host = DEFAULT_HOST, token, organization, projectKey, gateName = "nightshift-new-code", fetchImpl = globalThis.fetch }) {
  const post = async (endpoint, params) => {
    const res = await fetchImpl(`${host}/api/qualitygates/${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, organization }).toString()
    });
    if (!res.ok) throw new Error(`qualitygates/${endpoint} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json().catch(() => ({}));
  };
  await post("create", { name: gateName });
  for (const c of NEW_CODE_CONDITIONS) await post("create_condition", { gateName, metric: c.metric, op: c.op, error: c.error });
  await post("select", { gateName, projectKey });
  return { gateName, conditions: NEW_CODE_CONDITIONS };
}
