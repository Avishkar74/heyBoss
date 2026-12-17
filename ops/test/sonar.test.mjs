import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSonarCloud, createMissingSonar, evaluateProjectStatus, defineNewCodeGate, NEW_CODE_CONDITIONS } from "../harness/sonar.mjs";

const ok = (metricKey, actualValue = "0", errorThreshold = "0") => ({ status: "OK", metricKey, actualValue, errorThreshold });

test("an OK gate with computed new-code conditions passes", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [ok("new_violations"), ok("new_coverage", "91", "80")] });
  assert.equal(r.status, "passed");
});

test("Not computed is a failure with the reason, never a pass", () => {
  for (const ps of [{ status: "NONE", conditions: [] }, { status: "OK", conditions: [] }, { status: "OK" }]) {
    const r = evaluateProjectStatus(ps);
    assert.equal(r.status, "failed");
    assert.match(r.detail, /Not computed/);
  }
});

test("a condition with no value (no coverage report) is Not computed", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [ok("new_violations"), { status: "NO_VALUE", metricKey: "new_coverage" }] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /no value for new_coverage/);
});

test("a gate with no condition on new code is not enforcing anything about the change", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [ok("bugs")] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /no condition on new code/);
});

test("an ERROR gate fails and names the failing condition", () => {
  const r = evaluateProjectStatus({ status: "ERROR", conditions: [ok("new_violations"), { status: "ERROR", metricKey: "new_coverage", actualValue: "10", errorThreshold: "80" }] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /new_coverage ERROR \(10 vs 80\)/);
});

test("a missing response is unavailable", () => assert.equal(evaluateProjectStatus(undefined).status, "unavailable"));

function fakeEnv({ task = { status: "SUCCESS", analysisId: "A1" }, projectStatus = { status: "OK", conditions: [ok("new_violations")] }, scanCode = 0, writeTask = true } = {}) {
  const wt = { path: fs.mkdtempSync(path.join(os.tmpdir(), "sonar-wt-")) };
  const seen = { fetched: [], docker: null };
  const run = async (cmd, args, opts) => {
    seen.docker = { cmd, args, opts };
    if (writeTask) {
      fs.mkdirSync(path.join(wt.path, ".scannerwork"), { recursive: true });
      fs.writeFileSync(path.join(wt.path, ".scannerwork", "report-task.txt"), "projectKey=x\nceTaskId=T1\n");
    }
    return { code: scanCode, stdout: "", stderr: "" };
  };
  const fetchImpl = async (url, init) => {
    seen.fetched.push({ url, auth: init.headers.Authorization });
    const body = url.includes("/api/ce/task") ? { task } : { projectStatus };
    return { ok: true, status: 200, json: async () => body };
  };
  const sonar = createSonarCloud({ token: "sekrit", organization: "org", projectKey: "heyBoss", run, fetchImpl, sleep: async () => {}, baseEnv: {} });
  return { sonar, wt, seen };
}

test("it reads the condition results of the analysis the scanner just made", async () => {
  const { sonar, wt, seen } = fakeEnv();
  const r = await sonar.analyze({ wt });
  assert.equal(r.status, "passed");
  assert.ok(seen.fetched.some((f) => f.url.includes("project_status?analysisId=A1")));
  assert.ok(seen.fetched.every((f) => f.auth === "Bearer sekrit"));
  assert.ok(!seen.docker.args.join(" ").includes("sekrit"), "token must not be on the command line");
  assert.equal(seen.docker.opts.env.SONAR_TOKEN, "sekrit");
});

test("a green-looking but empty gate comes back failed with the reason", async () => {
  const { sonar, wt } = fakeEnv({ projectStatus: { status: "OK", conditions: [] } });
  const r = await sonar.analyze({ wt });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /Not computed/);
});

test("every way of not getting a verdict is unavailable", async () => {
  assert.equal((await createSonarCloud({ baseEnv: {} }).analyze({ wt: { path: "x" } })).status, "unavailable");
  assert.equal((await createSonarCloud({ token: "t", baseEnv: {} }).analyze({ wt: { path: "x" } })).status, "unavailable");
  assert.equal((await (async () => { const e = fakeEnv({ scanCode: 1 }); return e.sonar.analyze({ wt: e.wt }); })()).status, "unavailable");
  assert.equal((await (async () => { const e = fakeEnv({ writeTask: false }); return e.sonar.analyze({ wt: e.wt }); })()).status, "unavailable");
  assert.equal((await (async () => { const e = fakeEnv({ task: { status: "FAILED" } }); return e.sonar.analyze({ wt: e.wt }); })()).status, "unavailable");
});

test("a coverage command that makes no report is unavailable", async () => {
  const wt = { path: fs.mkdtempSync(path.join(os.tmpdir(), "sonar-cov-")) };
  const s = createSonarCloud({ token: "t", organization: "o", projectKey: "p", coverage: { cmd: "x", args: [] }, run: async () => ({ code: 0, stdout: "", stderr: "" }), baseEnv: {} });
  const r = await s.analyze({ wt });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /no coverage report/);
});

test("the placeholder analyser is always unavailable", async () => {
  assert.equal((await createMissingSonar("x").analyze()).status, "unavailable");
});

test("defineNewCodeGate creates the gate, every condition is on new code, then attaches it", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, body: new URLSearchParams(init.body) }); return { ok: true, status: 200, json: async () => ({}) }; };
  await defineNewCodeGate({ token: "t", organization: "o", projectKey: "heyBoss", fetchImpl });
  const endpoints = calls.map((c) => c.url.split("/").pop());
  assert.deepEqual(endpoints, ["create", ...NEW_CODE_CONDITIONS.map(() => "create_condition"), "select"]);
  assert.ok(NEW_CODE_CONDITIONS.every((c) => c.metric.startsWith("new_")));
  assert.equal(calls.at(-1).body.get("projectKey"), "heyBoss");
});
