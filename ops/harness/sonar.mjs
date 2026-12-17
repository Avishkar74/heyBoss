import fs from "node:fs";
import path from "node:path";
import { run as defaultRun, tail } from "./util.mjs";

const DEFAULT_HOST = "https://sonarcloud.io";
const COVERAGE_TIMEOUT_MS = 300_000;
const SCANNER_TIMEOUT_MS = 600_000;

const unavailable = (detail) => ({ status: "unavailable", detail });

const describeCondition = (condition) =>
  `${condition.metricKey} ${condition.status} (${condition.actualValue} vs ${condition.errorThreshold})`;

// A gate that was never computed must not pass: every "not computed" shape is a failure with its reason spelled out.
export function evaluateProjectStatus(projectStatus) {
  if (!projectStatus || typeof projectStatus !== "object") {
    return unavailable("no quality gate status in the response");
  }

  const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  const summary = conditions.map(describeCondition).join("; ");
  const gateStatus = projectStatus.status;
  const reasons = [];

  if (gateStatus !== "OK" && gateStatus !== "ERROR") {
    reasons.push(`Not computed: gate status is ${gateStatus ?? "missing"}`);
  }
  if (conditions.length === 0) {
    reasons.push("Not computed: the gate has no conditions, so nothing was evaluated");
  }
  const noValue = conditions.filter((c) => c.status === "NO_VALUE").map((c) => c.metricKey);
  if (noValue.length > 0) {
    reasons.push(`Not computed: no value for ${noValue.join(", ")} (for example no coverage report was provided)`);
  }
  if (conditions.length > 0 && !conditions.some((c) => String(c.metricKey).startsWith("new_"))) {
    reasons.push("the gate has no condition on new code, so it is not enforcing anything about this change");
  }
  if (reasons.length > 0) {
    return {
      status: "failed",
      detail: `${reasons.join(". ")}. Conditions: ${summary || "none"}`,
      conditions,
    };
  }

  const notOk = conditions.filter((c) => c.status !== "OK");
  if (gateStatus === "OK" && notOk.length === 0) {
    return { status: "passed", detail: `all ${conditions.length} conditions OK: ${summary}`, conditions };
  }
  return {
    status: "failed",
    detail: `quality gate ERROR: ${notOk.map(describeCondition).join("; ")}`,
    conditions,
  };
}

// Runs the scanner on the worktree, waits for that analysis, then reads its gate result. The token is only
// handed to the scanner container through the environment, never through its argument list.
export function createSonarCloud({
  host = DEFAULT_HOST,
  organization,
  projectKey,
  token,
  baseEnv = process.env,
  image = "sonarsource/sonar-scanner-cli",
  coverage,
  stepEnv,
  run = defaultRun,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs = 5000,
  waitMs = 300_000,
} = {}) {
  const key = projectKey || baseEnv.SONAR_PROJECT_KEY;
  const org = organization || baseEnv.SONAR_ORGANIZATION;
  const secret = token || baseEnv.SONAR_TOKEN;

  async function api(pathAndQuery) {
    const res = await fetchImpl(`${host}${pathAndQuery}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    if (!res.ok) throw new Error(`${pathAndQuery.split("?")[0]} answered ${res.status}`);
    return res.json();
  }

  function readCeTaskId(wtPath) {
    try {
      const text = fs.readFileSync(path.join(wtPath, ".scannerwork", "report-task.txt"), "utf8");
      const line = text.split(/\r?\n/).find((l) => l.startsWith("ceTaskId="));
      return line ? line.slice("ceTaskId=".length).trim() || undefined : undefined;
    } catch {
      return undefined;
    }
  }

  async function awaitGate(ceTaskId) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { task } = await api(`/api/ce/task?id=${encodeURIComponent(ceTaskId)}`);
      if (task.status === "SUCCESS") {
        const { projectStatus } = await api(
          `/api/qualitygates/project_status?analysisId=${encodeURIComponent(task.analysisId)}`,
        );
        return evaluateProjectStatus(projectStatus);
      }
      if (task.status === "FAILED" || task.status === "CANCELED") {
        return unavailable(`analysis task ${task.status}`);
      }
      if (Date.now() >= deadline) {
        return unavailable("timed out waiting for the analysis to be processed");
      }
      await sleep(pollMs);
    }
  }

  return {
    async analyze({ wt }) {
      if (!secret) return unavailable("SONAR_TOKEN is not set in the orchestrator environment");
      if (!key || !org) {
        return unavailable("SONAR_PROJECT_KEY and SONAR_ORGANIZATION are required for SonarQube Cloud");
      }

      if (coverage) {
        const cov = await run(coverage.cmd, coverage.args ?? [], {
          cwd: wt.path,
          env: stepEnv,
          timeoutMs: COVERAGE_TIMEOUT_MS,
        });
        if (cov.code !== 0 || !fs.existsSync(path.join(wt.path, "lcov.info"))) {
          return unavailable(`no coverage report could be produced: ${tail(`${cov.stdout}${cov.stderr}`, 4)}`);
        }
      }

      const scanArgs = [
        "run", "--rm", "-e", "SONAR_TOKEN", "-v", `${wt.path}:/usr/src`, image,
        `-Dsonar.host.url=${host}`,
        `-Dsonar.organization=${org}`,
        `-Dsonar.projectKey=${key}`,
        "-Dsonar.sources=src",
        "-Dsonar.scm.disabled=true",
        `-Dsonar.branch.name=${path.basename(wt.path)}`,
      ];
      if (coverage) scanArgs.push("-Dsonar.javascript.lcov.reportPaths=lcov.info");

      const scan = await run("docker", scanArgs, {
        env: { ...baseEnv, SONAR_TOKEN: secret },
        timeoutMs: SCANNER_TIMEOUT_MS,
      });
      if (scan.code !== 0) {
        return unavailable(`scanner failed (exit ${scan.code}): ${tail(`${scan.stdout}${scan.stderr}`)}`);
      }

      const ceTaskId = readCeTaskId(wt.path);
      if (!ceTaskId) {
        return unavailable("the scanner produced no report-task.txt, so there is no analysis to read");
      }

      try {
        return await awaitGate(ceTaskId);
      } catch (error) {
        return unavailable(`could not read the gate result: ${error.message}`);
      }
    },
  };
}

// For environments without SonarQube Cloud: always unavailable, so the gate stays red and never waives itself.
export function createMissingSonar(reason = "static analysis is not configured") {
  return {
    async analyze() {
      return unavailable(reason);
    },
  };
}

export const NEW_CODE_CONDITIONS = [
  { metric: "new_violations", op: "GT", error: "0" },
  { metric: "new_security_rating", op: "GT", error: "1" },
  { metric: "new_reliability_rating", op: "GT", error: "1" },
  { metric: "new_coverage", op: "LT", error: "80" },
  { metric: "new_duplicated_lines_density", op: "GT", error: "3" },
];

// One-time setup with an admin token: creates a gate made only of new-code conditions and selects it for the project.
export async function defineNewCodeGate({
  host = DEFAULT_HOST,
  token,
  organization,
  projectKey,
  gateName = "nightshift-new-code",
  fetchImpl = globalThis.fetch,
}) {
  async function post(endpoint, fields) {
    const res = await fetchImpl(`${host}/api/qualitygates/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ ...fields, organization }).toString(),
    });
    if (!res.ok) throw new Error(`qualitygates/${endpoint} answered ${res.status}`);
  }

  await post("create", { name: gateName });
  for (const condition of NEW_CODE_CONDITIONS) {
    await post("create_condition", {
      gateName,
      metric: condition.metric,
      op: condition.op,
      error: condition.error,
    });
  }
  await post("select", { gateName, projectKey });
  return { gateName, conditions: NEW_CODE_CONDITIONS };
}
