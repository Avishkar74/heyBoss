import { run as defaultRun } from "./util.mjs";

// The leading text of the two results that may change if asked again later.
export const NO_ANALYSIS_PREFIX = "no SonarQube Cloud analysis exists for ";
export const ANOTHER_COMMIT_PREFIX = "the analysis on ";

const unavailable = (detail) => ({ status: "unavailable", detail });

const describeCondition = ({ metricKey, status, actualValue, errorThreshold }) =>
  `${metricKey} ${status} (${actualValue} vs ${errorThreshold})`;

// A finite number, or a non-empty string that parses to one.
const isNumericValue = (value) => {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string" || value.trim() === "") return false;
  return Number.isFinite(Number(value));
};

// "Not computed" is a failure with its reason spelled out, never a pass.
export function evaluateProjectStatus(projectStatus) {
  if (!projectStatus || typeof projectStatus !== "object") {
    return unavailable("no quality gate status in the response");
  }

  const gateStatus = projectStatus.status;
  const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  const summary = conditions.map(describeCondition).join("; ");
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
  const noNumber = conditions
    .filter((c) => c?.status !== "NO_VALUE" && !isNumericValue(c?.actualValue))
    .map((c) => c?.metricKey);
  if (noNumber.length > 0) {
    reasons.push(`Not computed: no numeric value for ${noNumber.join(", ")}`);
  }
  if (conditions.length > 0 && !conditions.some((c) => String(c.metricKey).startsWith("new_"))) {
    reasons.push("the gate has no condition on new code, so it is not enforcing anything about this change");
  }
  if (reasons.length > 0) {
    return { status: "failed", detail: `${reasons.join(". ")}. Conditions: ${summary || "none"}`, conditions };
  }

  const notOk = conditions.filter((c) => c.status !== "OK");
  if (gateStatus === "OK" && notOk.length === 0) {
    return { status: "passed", detail: `all ${conditions.length} conditions OK: ${summary}`, conditions };
  }
  return { status: "failed", detail: `quality gate ERROR: ${notOk.map(describeCondition).join("; ")}`, conditions };
}

// Reads the gate result that CI produced for the exact commit being judged. The project is public, so every
// read is anonymous; nothing here starts an analysis.
export function createSonarCloud({
  host = "https://sonarcloud.io",
  projectKey,
  baseEnv = process.env,
  fetchImpl = globalThis.fetch,
  run = defaultRun,
} = {}) {
  const project = projectKey || baseEnv.SONAR_PROJECT_KEY;

  async function readGate(wt) {
    const head = await run("git", ["rev-parse", "HEAD"], { cwd: wt.path });
    const commit = head.code === 0 ? head.stdout.trim() : "";
    if (!commit) return unavailable("could not read the commit under judgement");

    const encodedProject = encodeURIComponent(project);
    const listResponse = await fetchImpl(`${host}/api/project_pull_requests/list?project=${encodedProject}`);
    if (!listResponse.ok) return unavailable(`could not read pull requests: HTTP ${listResponse.status}`);

    const { pullRequests } = await listResponse.json();
    const [pullRequest] = (pullRequests ?? [])
      .filter((pr) => pr.branch === wt.branch)
      .sort((a, b) => Number(b.key) - Number(a.key));
    if (!pullRequest) {
      return unavailable(
        `${NO_ANALYSIS_PREFIX}${wt.branch}: a pull request has to be opened and analysed by CI ` +
          "before it can be judged (the free plan does not expose branch gates); " +
          "a missing analysis is a failure, not a pass",
      );
    }

    // A result for any other commit says nothing about this one.
    const analysed = pullRequest.commit?.sha;
    if (analysed !== commit) {
      const theirs = String(analysed ?? "unknown").slice(0, 12);
      return unavailable(`${ANOTHER_COMMIT_PREFIX}${wt.branch} is for commit ${theirs}, not ${commit.slice(0, 12)}`);
    }

    const gateResponse = await fetchImpl(
      `${host}/api/qualitygates/project_status?projectKey=${encodedProject}` +
        `&pullRequest=${encodeURIComponent(pullRequest.key)}`,
    );
    if (!gateResponse.ok) return unavailable(`could not read the gate result: HTTP ${gateResponse.status}`);
    const { projectStatus } = await gateResponse.json();
    return evaluateProjectStatus(projectStatus);
  }

  return {
    async analyze({ wt } = {}) {
      if (!project) return unavailable("SONAR_PROJECT_KEY is not set, so there is no project to read");
      try {
        return await readGate(wt);
      } catch (error) {
        return unavailable(`could not read the gate result: ${error?.message ?? error}`);
      }
    },
  };
}

// For setups without SonarQube Cloud: always unavailable, so the gate never waives itself.
export function createMissingSonar(reason = "static analysis is not configured") {
  return {
    async analyze() {
      return unavailable(reason);
    },
  };
}
