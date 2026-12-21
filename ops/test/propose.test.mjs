import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProposingSonar } from "../harness/propose.mjs";
import { createSonarCloud } from "../harness/sonar.mjs";
import { SECRET_NAMES } from "../report/notify.mjs";
import { redactText } from "../harness/redact.mjs";
import { run as realRun } from "../harness/util.mjs";
import { runCommand } from "../cli.mjs";

const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const OTHER = "1234567890ab1234567890ab1234567890ab1234";
const WT = { path: "/nowhere/wt", branch: "nightshift/run-1" };
// Built at run time, so no token-shaped text sits in the file.
const TOKEN = ["fake", "propose", "value", "9".repeat(12)].join("-");
const PR_URL = "https://github.com/acme/widgets/pull/12";

const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const cond = (status) => ({ metricKey: "new_bugs", status, actualValue: "0", errorThreshold: "0" });

/**
 * A proposing analyser over the real SonarQube Cloud reader, with fake fetch, git, wait and clock.
 * `analyses` lists what each successive poll finds: null (nothing yet) or the analysed commit.
 */
function rig({
  analyses = [null, HEAD],
  gate = "OK",
  openStatus = 201,
  closeStatus = 200,
  remoteUrl = "https://github.com/acme/widgets.git\n",
  gitResult = () => undefined,
  token = TOKEN,
  sonar,
} = {}) {
  const requests = [];
  const commands = [];
  const results = [];
  let polls = 0;
  let clock = 0;
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    if (url.includes("/api/project_pull_requests/list")) {
      const sha = analyses[Math.min(polls, analyses.length - 1)];
      polls += 1;
      return reply({ pullRequests: sha ? [{ key: "12", branch: WT.branch, commit: { sha } }] : [] });
    }
    if (url.includes("/api/qualitygates/")) return reply({ projectStatus: { status: gate, conditions: [cond(gate)] } });
    if (init.method === "POST") return reply({ number: 12, html_url: PR_URL, message: "SERVER BODY" }, openStatus);
    if (init.method === "PATCH") return reply({}, closeStatus);
    throw new Error(`unexpected url ${url}`);
  };
  const run = async (cmd, args, options) => {
    commands.push({ cmd, args, options });
    const forced = gitResult(args);
    if (forced) return { stdout: "", stderr: "", ...forced };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${HEAD}\n`, stderr: "" };
    if (args[0] === "remote") return { code: 0, stdout: remoteUrl, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const waits = [];
  const wait = async (ms) => {
    waits.push(ms);
    clock += ms;
  };
  const proposing = createProposingSonar({
    sonar: sonar ?? createSonarCloud({ projectKey: "k", fetchImpl, run }),
    repo: "/nowhere/repo",
    token,
    fetchImpl,
    run,
    wait,
    now: () => clock,
    pollMs: 20_000,
    maxWaitMs: 60_000,
  });
  const analyze = async (wt = WT) => {
    const result = await proposing.analyze({ wt });
    results.push(result);
    return result;
  };
  const github = () => requests.filter((r) => r.url.startsWith("https://api.github.com/"));
  const pushes = () => commands.filter((c) => c.args[0] === "push").map((c) => c.args);
  return { analyze, requests, commands, results, waits, github, pushes };
}

const PUSH = ["push", "--no-follow-tags", "origin", "refs/heads/nightshift/run-1:refs/heads/nightshift/run-1"];
const DELETE = ["push", "origin", "--delete", "nightshift/run-1"];

test("push, open, poll, pass, close and delete", async () => {
  const r = rig();
  const result = await r.analyze();
  assert.equal(result.status, "passed");
  assert.equal(result.conditions.length, 1);
  assert.ok(result.detail.endsWith(` | proposal: pull request #12 ${PR_URL}, closed, branch deleted`), result.detail);
  assert.deepEqual(r.pushes(), [PUSH, DELETE]);
  assert.deepEqual(result.proposal, { number: 12, url: PR_URL, closed: true, branchDeleted: true });
  assert.deepEqual(r.waits, [20_000]);

  const [open, close] = r.github();
  assert.equal(open.url, "https://api.github.com/repos/acme/widgets/pulls");
  assert.equal(open.init.method, "POST");
  assert.equal(open.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(open.init.headers.Accept, "application/vnd.github+json");
  assert.equal(open.init.headers["X-GitHub-Api-Version"], "2022-11-28");
  const body = JSON.parse(open.init.body);
  assert.deepEqual([body.title, body.head, body.base, body.draft], ["nightshift: run-1", WT.branch, "main", false]);
  assert.match(body.body, /never merged\. Run id: run-1$/);
  assert.equal(close.url, "https://api.github.com/repos/acme/widgets/pulls/12");
  assert.equal(close.init.method, "PATCH");
  assert.deepEqual(JSON.parse(close.init.body), { state: "closed" });
});

test("a failed verdict stays failed", async () => {
  const r = rig({ gate: "ERROR" });
  const result = await r.analyze();
  assert.equal(result.status, "failed");
  assert.match(result.detail, /quality gate ERROR.*#12.*closed, branch deleted/);
});

test("an analysis of another commit keeps waiting, then times out as unavailable", async () => {
  const r = rig({ analyses: [OTHER] });
  const result = await r.analyze();
  assert.equal(result.status, "unavailable");
  assert.match(result.detail, /^no analysis appeared within 1 minutes \| proposal: pull request #12/);
  assert.equal(r.waits.length, 3);
  assert.deepEqual(r.pushes(), [PUSH, DELETE]);
});

test("a refused push is unavailable, opens nothing and deletes nothing", async () => {
  const r = rig({ gitResult: (args) => (args[0] === "push" ? { code: 1, stderr: "rejected" } : undefined) });
  assert.deepEqual(await r.analyze(), { status: "unavailable", detail: "could not push the branch", proposal: null });
  assert.equal(r.requests.length, 0);
  assert.deepEqual(r.pushes(), [PUSH]);
});

test("a push that timed out is cleaned up", async () => {
  const r = rig({ gitResult: (args) => (args[1] === "--no-follow-tags" ? { code: -2, timedOut: true } : undefined) });
  assert.equal((await r.analyze()).status, "unavailable");
  assert.deepEqual(r.pushes(), [PUSH, DELETE]);
});

test("a refused pull request names the status only and deletes the branch", async () => {
  const r = rig({ openStatus: 422 });
  const result = await r.analyze();
  assert.deepEqual(result, {
    status: "unavailable",
    detail: "could not open the pull request: HTTP 422 | branch deleted",
    proposal: null,
  });
  assert.equal(r.github().length, 1);
  assert.deepEqual(r.pushes(), [PUSH, DELETE]);
});

test("a remote that is not on GitHub is refused before any push", async () => {
  for (const remoteUrl of ["https://gitlab.com/a/b.git", "https://github.com.evil.test/a/b", "../local", "https://github.com/a/.."]) {
    const r = rig({ remoteUrl });
    assert.deepEqual(await r.analyze(), { status: "unavailable", detail: "remote is not a GitHub repository", proposal: null }, remoteUrl);
    assert.deepEqual(r.pushes(), []);
    assert.equal(r.requests.length, 0);
  }
});

test("ssh and https remote forms name the same repository", async () => {
  for (const remoteUrl of ["git@github.com:acme/widgets.git", "ssh://git@github.com/acme/widgets", "https://github.com/acme/widgets/"]) {
    const r = rig({ remoteUrl });
    await r.analyze();
    assert.equal(r.github()[0].url, "https://api.github.com/repos/acme/widgets/pulls", remoteUrl);
  }
});

test("a branch outside nightshift/ is refused without touching anything", async () => {
  for (const branch of ["main", "feature/nightshift/x", "nightshift/a:refs/heads/main", undefined]) {
    const r = rig();
    const result = await r.analyze({ path: WT.path, branch });
    assert.deepEqual(result, { status: "unavailable", detail: "refusing to propose a branch outside nightshift/", proposal: null });
    assert.equal(r.commands.length, 0);
    assert.equal(r.requests.length, 0);
  }
});

test("without a token the analyser's own answer is returned and nothing is pushed or sent to GitHub", async () => {
  const expected = { status: "unavailable", detail: "no analysis exists" };
  const r = rig({ token: "", sonar: { analyze: async () => expected } });
  assert.equal(await r.analyze(), expected);
  assert.equal(r.commands.length, 0);
  assert.equal(r.requests.length, 0);
});

test("a failed close or delete keeps the verdict and says so", async () => {
  const r = rig({ closeStatus: 500, gitResult: (args) => (args[2] === "--delete" ? { code: 1 } : undefined) });
  const result = await r.analyze();
  assert.equal(result.status, "passed");
  assert.ok(result.detail.endsWith(`${PR_URL}, left open: 12, branch not deleted`), result.detail);
  assert.deepEqual(result.proposal, { number: 12, url: PR_URL, closed: false, branchDeleted: false });
});

test("a failed close alone leaves closed false", async () => {
  const result = await rig({ closeStatus: 500 }).analyze();
  assert.ok(result.detail.endsWith(`${PR_URL}, left open: 12, branch deleted`), result.detail);
  assert.deepEqual(result.proposal, { number: 12, url: PR_URL, closed: false, branchDeleted: true });
});

test("a failed branch deletion alone leaves branchDeleted false", async () => {
  const result = await rig({ gitResult: (args) => (args[2] === "--delete" ? { code: 1 } : undefined) }).analyze();
  assert.ok(result.detail.endsWith(`${PR_URL}, closed, branch not deleted`), result.detail);
  assert.deepEqual(result.proposal, { number: 12, url: PR_URL, closed: true, branchDeleted: false });
});

test("no proposal is recorded when no pull request was opened", async () => {
  assert.equal((await rig({ gitResult: (args) => (args[0] === "push" ? { code: 1 } : undefined) }).analyze()).proposal, null);
  assert.equal((await rig({ openStatus: 422 }).analyze()).proposal, null);
  assert.equal((await rig().analyze({ path: WT.path, branch: "main" })).proposal, null);
  assert.equal((await rig({ remoteUrl: "https://gitlab.com/a/b" }).analyze()).proposal, null);
});

test("cleanup runs when the poll throws", async () => {
  const r = rig({
    sonar: {
      analyze: async () => {
        throw new Error(`boom ${TOKEN}`);
      },
    },
  });
  const result = await r.analyze();
  assert.equal(result.status, "unavailable");
  assert.ok(!result.detail.includes(TOKEN));
  assert.equal(r.github().at(-1).init.method, "PATCH");
  assert.deepEqual(r.pushes(), [PUSH, DELETE]);
});

test("anything unknown is unavailable, never passed", async () => {
  for (const answer of [undefined, {}, { status: "ok" }, { status: "unavailable", detail: "HTTP 503" }]) {
    const r = rig({ sonar: { analyze: async () => answer } });
    assert.equal((await r.analyze()).status, "unavailable");
    assert.equal(r.waits.length, 0);
  }
  for (const failing of ["rev-parse", "remote", "push"]) {
    const r = rig({ gitResult: (args) => (args[0] === failing ? { code: 128 } : undefined) });
    assert.equal((await r.analyze()).status, "unavailable", failing);
  }
});

test("a long verdict is shortened so the pull request stays named", async () => {
  const r = rig({ sonar: { analyze: async () => ({ status: "failed", detail: "x".repeat(5000) }) } });
  const result = await r.analyze();
  assert.equal(result.detail.length, 1400);
  assert.ok(result.detail.endsWith("closed, branch deleted"));
});

test("no merge request is ever made", async () => {
  const scenarios = [rig(), rig({ gate: "ERROR" }), rig({ analyses: [null] }), rig({ openStatus: 422 }), rig({ closeStatus: 500 })];
  for (const r of scenarios) {
    await r.analyze();
    for (const { url } of r.requests) assert.doesNotMatch(url, /\/merges?(?:$|[/?])/);
    for (const { args } of r.commands) assert.notEqual(args[0], "merge");
  }
  const source = fs.readFileSync(fileURLToPath(new URL("../harness/propose.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /\/merges?\b/);
});

test("the token is only ever in the Authorization header", async () => {
  process.env.NIGHTSHIFT_PROPOSE_TOKEN = TOKEN;
  try {
    for (const r of [rig(), rig({ openStatus: 401 }), rig({ closeStatus: 403 })]) {
      await r.analyze();
      for (const { url, init } of r.requests) {
        const { headers: _headers, ...rest } = init;
        assert.ok(!url.includes(TOKEN) && !JSON.stringify(rest).includes(TOKEN));
      }
      for (const { args, options } of r.commands) {
        assert.ok(!JSON.stringify(args).includes(TOKEN));
        assert.ok(!JSON.stringify(options?.env ?? {}).includes(TOKEN));
      }
      assert.ok(!JSON.stringify(r.results).includes(TOKEN));
    }
  } finally {
    delete process.env.NIGHTSHIFT_PROPOSE_TOKEN;
  }
});

test("NIGHTSHIFT_PROPOSE_TOKEN is a registered secret and is redacted", () => {
  assert.ok(SECRET_NAMES.includes("NIGHTSHIFT_PROPOSE_TOKEN"));
  assert.ok(!redactText(`x ${TOKEN} y`, { env: { NIGHTSHIFT_PROPOSE_TOKEN: TOKEN } }).includes(TOKEN));
});

// The run stops at a run record that belongs to another chore, before anything is started.
function takenRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ns-propose-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(repo, "runs", "taken");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId: "taken", chore: "dependency-watch", status: "running", steps: {} }));
  return repo;
}

test("run --propose without a token prints the one line and carries on", async (t) => {
  const repo = takenRepo(t);
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  const flags = { propose: true, "rules-only": true, "run-id": "taken" };
  await assert.rejects(
    runCommand({ target: "docs-drift", flags, repo, home: repo, runsDir: path.join(repo, "runs") }, { env: {} }),
    /already belongs to dependency-watch/,
  );
  const expected = "propose: NIGHTSHIFT_PROPOSE_TOKEN is not set, candidates will not be proposed";
  assert.equal(lines.filter((line) => line === expected).length, 1);
});

test("the command line accepts --propose as a flag with no value", async (t) => {
  const repo = takenRepo(t);
  const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
  const env = { ...process.env, NIGHTSHIFT_PROPOSE_TOKEN: TOKEN, OMEGA_LAUNCH: path.join(repo, "missing.cjs") };
  const args = [cli, "run", "docs-drift", "--propose", "--rules-only", "--run-id", "taken", "--repo", repo];
  const result = await realRun(process.execPath, args, { cwd: repo, env });
  assert.match(result.stderr, /already belongs to dependency-watch/);
  assert.doesNotMatch(result.stdout + result.stderr, /unknown option|needs a value|is not set, candidates/);
  assert.ok(!(result.stdout + result.stderr).includes(TOKEN));
});
