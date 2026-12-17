import fs from "node:fs";
import path from "node:path";
import { run as defaultRun, tail } from "./util.mjs";

/**
 * SonarQube analysis through the official scanner container, waiting for the quality gate.
 * The token comes from the orchestrator's own environment and is passed only to the scanner,
 * never to install, test or builder steps. Every failure to obtain a verdict is "unavailable".
 */
export function createSonar({ url, token, projectKey, image = "sonarsource/sonar-scanner-cli", run = defaultRun, baseEnv = process.env } = {}) {
  return {
    async analyze({ wt }) {
      const sonarUrl = url ?? baseEnv.SONAR_HOST_URL;
      const sonarToken = token ?? baseEnv.SONAR_TOKEN;
      if (!sonarUrl || !sonarToken) return { status: "unavailable", detail: "SONAR_HOST_URL and SONAR_TOKEN are not set" };
      const key = projectKey ?? baseEnv.SONAR_PROJECT_KEY ?? "heyboss";
      const dockerUrl = sonarUrl.replace("localhost", "host.docker.internal").replace("127.0.0.1", "host.docker.internal");
      const branch = path.basename(wt.path);
      const result = await run("docker", [
        "run", "--rm",
        "-e", "SONAR_TOKEN",
        "-e", `SONAR_HOST_URL=${dockerUrl}`,
        "-v", `${wt.path}:/usr/src`,
        image,
        `-Dsonar.projectKey=${key}`,
        "-Dsonar.sources=src",
        `-Dsonar.projectVersion=${branch}`,
        "-Dsonar.qualitygate.wait=true",
        "-Dsonar.qualitygate.timeout=300",
        "-Dsonar.scm.disabled=true"
      ], { env: { ...baseEnv, SONAR_TOKEN: sonarToken }, timeoutMs: 600_000 });
      const out = result.stdout + result.stderr;
      if (result.code === 0 && /QUALITY GATE STATUS: PASSED/i.test(out)) return { status: "passed", detail: "quality gate passed" };
      if (/QUALITY GATE STATUS: FAILED/i.test(out)) return { status: "failed", detail: tail(out, 8) };
      return { status: "unavailable", detail: `no verdict (exit ${result.code}): ${tail(out, 6)}` };
    }
  };
}

/** For environments without SonarQube. Always "unavailable", so the gate stays red: it never waives itself. */
export function createMissingSonar(reason = "static analysis is not configured") {
  return { async analyze() { return { status: "unavailable", detail: reason }; } };
}

export function sonarProjectFile(dir) {
  return fs.existsSync(path.join(dir, "sonar-project.properties"));
}
