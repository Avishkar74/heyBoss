import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateProjectStatus, createSonarCloud, createMissingSonar } from "../harness/sonar.mjs";

const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const OTHER = "1234567890ab1234567890ab1234567890ab1234";
const WT = { path: "/nowhere/wt", branch: "feature/x" };

const okCond = (metricKey = "new_coverage") => ({ metricKey, status: "OK", actualValue: "90", errorThreshold: "80" });
const errCond = (metricKey = "new_bugs") => ({ metricKey, status: "ERROR", actualValue: "3", errorThreshold: "0" });

const fakeRun = (stdout = `${HEAD}\n`, code = 0) => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code, stdout, stderr: "" };
  };
  run.calls = calls;
  return run;
};

const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** A fetch that answers by URL path and records every call with its init. */
function fakeFetch({ list = { pullRequests: [] }, listStatus = 200, gate = { projectStatus: { status: "OK", conditions: [okCond()] } }, gateStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/api/project_pull_requests/list")) return jsonResponse(list, listStatus);
    if (url.includes("/api/qualitygates/project_status")) return jsonResponse(gate, gateStatus);
    throw new Error(`unexpected url ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const assertNoAuth = (calls) => {
  for (const { init } of calls) {
    const headers = init?.headers;
    if (!headers) continue;
    const entries = headers instanceof Headers ? [...headers.keys()] : Object.keys(headers);
    assert.ok(!entries.some((k) => k.toLowerCase() === "authorization"), "no Authorization header may be sent");
  }
};

// evaluateProjectStatus

test("evaluateProjectStatus: OK with OK new-code conditions passes", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [okCond(), okCond("new_bugs")] });
  assert.equal(r.status, "passed");
  assert.match(r.detail, /all 2 conditions OK/);
  assert.equal(r.conditions.length, 2);
});

test("evaluateProjectStatus: ERROR fails and names the failing conditions only", () => {
  const r = evaluateProjectStatus({ status: "ERROR", conditions: [okCond(), errCond("new_bugs"), errCond("new_vulnerabilities")] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /quality gate ERROR/);
  assert.match(r.detail, /new_bugs ERROR \(3 vs 0\)/);
  assert.match(r.detail, /new_vulnerabilities/);
  assert.doesNotMatch(r.detail, /new_coverage/);
});

test("evaluateProjectStatus: NONE status fails closed as not computed", () => {
  const r = evaluateProjectStatus({ status: "NONE", conditions: [okCond()] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /Not computed: gate status is NONE/);
});

test("evaluateProjectStatus: missing status fails closed", () => {
  const r = evaluateProjectStatus({ conditions: [okCond()] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /gate status is missing/);
});

test("evaluateProjectStatus: NO_VALUE condition ('Not computed') fails even with OK gate", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [okCond(), { metricKey: "new_coverage_x", status: "NO_VALUE" }] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /Not computed: no value for new_coverage_x/);
});

test("evaluateProjectStatus: no conditions array is handled and fails", () => {
  const r = evaluateProjectStatus({ status: "OK" });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /no conditions/);
  assert.match(r.detail, /Conditions: none/);
  assert.deepEqual(r.conditions, []);
});

test("evaluateProjectStatus: non-array conditions treated as none", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: "nope" });
  assert.equal(r.status, "failed");
  assert.deepEqual(r.conditions, []);
});

test("evaluateProjectStatus: no condition on new code fails", () => {
  const r = evaluateProjectStatus({ status: "OK", conditions: [okCond("coverage")] });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /no condition on new code/);
});

test("evaluateProjectStatus: missing projectStatus is never a pass", () => {
  for (const input of [undefined, null, "OK"]) {
    const r = evaluateProjectStatus(input);
    assert.equal(r.status, "unavailable");
    assert.match(r.detail, /no quality gate status/);
  }
});

// createSonarCloud

test("createSonarCloud: no project key -> unavailable, no fetch, no git", async () => {
  const fetchImpl = fakeFetch();
  const run = fakeRun();
  const s = createSonarCloud({ baseEnv: {}, fetchImpl, run });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /SONAR_PROJECT_KEY is not set/);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(run.calls.length, 0);
});

test("createSonarCloud: project key from env is used", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [] } });
  const s = createSonarCloud({ baseEnv: { SONAR_PROJECT_KEY: "env_key" }, fetchImpl, run: fakeRun() });
  await s.analyze({ wt: WT });
  assert.match(fetchImpl.calls[0].url, /project=env_key$/);
});

test("createSonarCloud: git rev-parse failure -> unavailable, no fetch", async () => {
  const fetchImpl = fakeFetch();
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun("", 128) });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /could not read the commit/);
  assert.equal(fetchImpl.calls.length, 0);
});

test("createSonarCloud: HTTP error on PR list -> unavailable with the status", async () => {
  const fetchImpl = fakeFetch({ listStatus: 503 });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /HTTP 503/);
  assert.equal(fetchImpl.calls.length, 1);
});

test("createSonarCloud: no PR for the branch -> unavailable, missing analysis is a failure", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "7", branch: "other", commit: { sha: HEAD } }] } });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /feature\/x/);
  assert.match(r.detail, /a missing analysis is a failure, not a pass/);
  assert.equal(fetchImpl.calls.length, 1);
});

test("createSonarCloud: missing pullRequests field -> unavailable", async () => {
  const fetchImpl = fakeFetch({ list: {} });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /missing analysis is a failure/);
});

test("createSonarCloud: several PRs -> highest key for the branch is used", async () => {
  const fetchImpl = fakeFetch({
    list: {
      pullRequests: [
        { key: "9", branch: "feature/x", commit: { sha: OTHER } },
        { key: "12", branch: "feature/x", commit: { sha: HEAD } },
        { key: "100", branch: "other", commit: { sha: OTHER } },
        { key: "10", branch: "feature/x", commit: { sha: OTHER } },
      ],
    },
  });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "passed");
  assert.equal(fetchImpl.calls.length, 2);
  assert.match(fetchImpl.calls[1].url, /&pullRequest=12$/);
});

test("createSonarCloud: PR commit != HEAD -> unavailable naming both short shas, gate not read", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "3", branch: "feature/x", commit: { sha: OTHER } }] } });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, new RegExp(OTHER.slice(0, 12)));
  assert.match(r.detail, new RegExp(HEAD.slice(0, 12)));
  assert.ok(!r.detail.includes(HEAD), "short sha only");
  assert.equal(fetchImpl.calls.length, 1);
});

test("createSonarCloud: PR without commit -> unavailable naming unknown", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "3", branch: "feature/x" }] } });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /commit unknown/);
});

test("createSonarCloud: matching sha reads gate with encoded URL and no Authorization", async () => {
  const fetchImpl = fakeFetch({
    list: { pullRequests: [{ key: "42", branch: "feature/x", commit: { sha: HEAD } }] },
    gate: { projectStatus: { status: "ERROR", conditions: [errCond()] } },
  });
  const run = fakeRun();
  const s = createSonarCloud({
    host: "https://sonar.example",
    projectKey: "org:my proj&x",
    baseEnv: { SONAR_TOKEN: "secret-token" },
    fetchImpl,
    run,
  });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "failed");
  assert.match(r.detail, /new_bugs ERROR/);

  assert.deepEqual(run.calls[0].args, ["rev-parse", "HEAD"]);
  assert.equal(run.calls[0].cmd, "git");
  assert.equal(run.calls[0].opts.cwd, WT.path);

  const enc = encodeURIComponent("org:my proj&x");
  assert.equal(fetchImpl.calls[0].url, `https://sonar.example/api/project_pull_requests/list?project=${enc}`);
  assert.equal(fetchImpl.calls[1].url, `https://sonar.example/api/qualitygates/project_status?projectKey=${enc}&pullRequest=42`);
  assertNoAuth(fetchImpl.calls);
  for (const { url, init } of fetchImpl.calls) {
    assert.ok(!url.includes("secret-token"));
    assert.ok(!JSON.stringify(init ?? {}).includes("secret-token"));
  }
});

test("createSonarCloud: passing gate passes", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "1", branch: "feature/x", commit: { sha: HEAD } }] } });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "passed");
  assertNoAuth(fetchImpl.calls);
});

test("createSonarCloud: HTTP error on gate read -> unavailable with status", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "1", branch: "feature/x", commit: { sha: HEAD } }] }, gateStatus: 404 });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /could not read the gate result: HTTP 404/);
});

test("createSonarCloud: gate response without projectStatus is not a pass", async () => {
  const fetchImpl = fakeFetch({ list: { pullRequests: [{ key: "1", branch: "feature/x", commit: { sha: HEAD } }] }, gate: {} });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.notEqual(r.status, "passed");
});

test("createSonarCloud: fetch throwing -> unavailable, not an exception", async () => {
  const fetchImpl = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /ENOTFOUND/);
});

test("createSonarCloud: invalid JSON body -> unavailable, not an exception", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); } });
  const s = createSonarCloud({ projectKey: "k", fetchImpl, run: fakeRun() });
  const r = await s.analyze({ wt: WT });
  assert.equal(r.status, "unavailable");
  assert.match(r.detail, /Unexpected token/);
});

// createMissingSonar

test("createMissingSonar: always unavailable with default or given reason", async () => {
  assert.deepEqual(await createMissingSonar().analyze(), { status: "unavailable", detail: "static analysis is not configured" });
  const s = createMissingSonar("no sonar here");
  assert.deepEqual(await s.analyze({ wt: WT }), { status: "unavailable", detail: "no sonar here" });
  assert.equal((await s.analyze()).status, "unavailable");
});
