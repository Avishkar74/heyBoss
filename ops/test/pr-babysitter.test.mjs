// The pull request babysitter. No network: GitHub's answers are given, and "origin" is a bare repository on disk.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPrBabysitterChore, refusal } from "../chores/pr-babysitter/index.mjs";
import { diagnose } from "../chores/pr-babysitter/diagnose.mjs";
import { readAccess } from "../chores/pr-babysitter/github.mjs";
import { runChore } from "../harness/loop.mjs";
import { readChain } from "../harness/attest.mjs";
import { run as realRun } from "../harness/util.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { buildMorningReport, renderPlainText } from "../report/morning.mjs";
import { makeConfig, fakeBuilder, fakeAgents, sonarPassed, sonarMissing } from "./helpers.mjs";

const ME = { login: "me", fullName: "me/app", defaultBranch: "main", token: ["tok", "x".repeat(24)].join("-") };
const temps = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-pr-"));
  temps.push(dir);
  return dir;
};
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })));

// A job log as GitHub sends it: a time on every line, colours, and node's closing list of failed tests.
const logOf = (...lines) => lines.map((line) => `2026-12-22T07:28:30.5176575Z ${line}`).join("\n");
const FAILED_TEST_LOG = logOf(
  "##[group]Run npm test",
  "\u001b[31m\u2716 sum adds (1.2ms)\u001b[39m",
  "\u2716 failing tests:",
  "",
  "test at test/sum.test.js:5:1",
  "\u2716 sum adds (1.2ms)",
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
  "  -1 !== 3",
  "##[error]Process completed with exit code 1.",
);
const STEPS = [{ name: "Set up job", conclusion: "success" }, { name: "App tests", conclusion: "failure" }];

const RIGHT = "exports.sum = (a, b) => a + b;\n";
const WRONG = "exports.sum = (a, b) => a - b;\n";
const TEST = 'const test = require("node:test");\nconst assert = require("node:assert/strict");\nconst { sum } = require("../src/sum.js");\n\ntest("sum adds", () => assert.equal(sum(1, 2), 3));\n';

// A clone with a bare origin, whose branch feature/sum breaks src/sum.js.
async function project({ branchCode = WRONG, extra = {} } = {}) {
  const dir = tmp();
  const repo = path.join(dir, "repo");
  const origin = path.join(dir, "origin.git");
  const g = async (...args) => {
    const r = await realRun("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = (files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
  };
  write({ "src/sum.js": RIGHT, "test/sum.test.js": TEST, ".gitignore": ".nightshift/\n" });
  await g("init", "-q", "-b", "main");
  await g("config", "core.autocrlf", "false");
  await g("add", "-A");
  await g("commit", "-q", "-m", "init");
  await realRun("git", ["init", "-q", "--bare", origin], { cwd: dir });
  await g("remote", "add", "origin", origin);
  await g("switch", "-q", "-c", "feature/sum");
  write({ "src/sum.js": branchCode, ...extra });
  await g("add", "-A");
  await g("commit", "-q", "--allow-empty", "-m", "rewrite sum");
  const sha = await g("rev-parse", "HEAD");
  await g("switch", "-q", "main");
  await g("push", "-q", "origin", "main", "feature/sum");
  await g("branch", "-q", "-D", "feature/sum");
  // Only the address is pretended: every other command is the real git.
  const run = async (cmd, args, options) =>
    cmd === "git" && args.join(" ") === "remote get-url origin" ? { code: 0, stdout: "https://github.com/me/app.git\n", stderr: "" } : realRun(cmd, args, options);
  const remoteHead = () => g("ls-remote", "origin", "refs/heads/feature/sum").then((line) => line.split("\t")[0]);
  return { repo, origin, sha, run, g, remoteHead };
}

const pullOf = (sha, over = {}) => ({ number: 12, user: { login: "me" }, head: { ref: "feature/sum", sha, repo: { full_name: "me/app" } }, ...over });
const CHECK = { id: 900, name: "App tests", status: "completed", conclusion: "failure", app: { slug: "github-actions" } };

function github({ pulls, checks = [CHECK], log = FAILED_TEST_LOG, steps = STEPS, files = [{ filename: "src/sum.js", status: "modified" }], refuse = {} }) {
  const asked = [];
  const fetch = async (url, init) => {
    const target = url.replace("https://api.github.com/repos/me/app/", "").replace(/\?.*/, "");
    asked.push(target);
    assert.equal(init.method ?? "GET", "GET", "the babysitter only reads GitHub");
    const answer = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => body });
    for (const [part, status] of Object.entries(refuse)) if (target.endsWith(part)) return { ok: false, status };
    if (target === "pulls") return answer(pulls);
    if (target.endsWith("/check-runs")) return answer({ check_runs: checks });
    if (target.endsWith("/files")) return answer(files);
    if (target.endsWith("/logs")) return answer(log);
    return answer({ steps });
  };
  return { fetch, asked };
}

async function detect(answers, p) {
  const notes = [];
  const gh = github(answers);
  const chore = createPrBabysitterChore({ access: () => ME, fetch: gh.fetch });
  const found = await chore.detect({ repo: p.repo, env: strippedEnv(), run: p.run, note: (text) => notes.push(text) });
  return { found, notes, asked: gh.asked, chore };
}

test("a pull request it is not authorised for is refused by name, and nothing of it is read", async () => {
  const p = await project();
  const other = (over) => pullOf(p.sha, over);
  const pulls = [
    other({ number: 3, head: { ref: "feature/sum", sha: p.sha, repo: { full_name: "stranger/app" } } }),
    other({ number: 4, user: { login: "dependabot[bot]" } }),
    other({ number: 5, head: { ref: "main", sha: p.sha, repo: { full_name: "me/app" } } }),
    other({ number: 6, head: { ref: "feature/sum", sha: p.sha, repo: null } }),
    other({ number: 7, head: { ref: "--force", sha: p.sha, repo: { full_name: "me/app" } } }),
  ];
  const { found, notes, asked } = await detect({ pulls }, p);
  assert.deepEqual(found, []);
  assert.deepEqual(asked, ["pulls"], "no check, log or file of a refused pull request is asked for");
  assert.deepEqual(notes, [
    "refused to touch pull request #3: its branch is in stranger/app, not in me/app",
    "refused to touch pull request #4: it was opened by dependabot[bot], not by me",
    "refused to touch pull request #5: its branch is main, the default branch",
    "refused to touch pull request #6: its branch is in a repository that is gone, not in me/app",
    "refused to touch pull request #7: its branch name or commit is not one that can be used safely",
  ]);
  assert.equal(refusal(other({ head: { ref: "feature/sum", sha: p.sha, repo: { full_name: "ME/App" } } }), ME), null);
});

test("one candidate per failing check, with the job's log as evidence and only the pull request's code to edit", async () => {
  const p = await project();
  const checks = [CHECK, { ...CHECK, id: 800 }, { ...CHECK, id: 901, name: "Lint", conclusion: "success" }, { ...CHECK, id: 902, name: "Slow", status: "in_progress", conclusion: null }, { ...CHECK, id: 903, name: "More tests" }];
  const files = ["src/sum.js", "test/sum.test.js", ".github/workflows/ci.yml", "ops/x.mjs", "package.json"].map((filename) => ({ filename, status: "modified" }));
  const { found, notes, chore, asked } = await detect({ pulls: [pullOf(p.sha)], checks, files }, p);
  assert.deepEqual(notes, []);
  assert.deepEqual(found.map((c) => c.title), ['Repair the failed check "App tests" of pull request #12', 'Repair the failed check "More tests" of pull request #12']);
  assert.ok(asked.includes("actions/jobs/900/logs") && !asked.includes("actions/jobs/800/logs"), "the newest run of a check is read");
  assert.match(found[0].detail, /^the code is wrong, not the workflow: step "App tests" failed on 1 test\(s\) in test\/sum\.test\.js$/);
  assert.deepEqual(chore.allowedPaths(found[0]), ["src/sum.js"]);
  assert.equal(chore.baseRef(found[0]), p.sha);
  const prompt = chore.prompt(found[0]);
  assert.match(prompt, /- sum adds\n/);
  assert.match(prompt, /-1 !== 3/);
  assert.match(prompt, /Edit only: src\/sum\.js\./);
});

test("what it cannot work out is held with the reason, and says which of the two repairs it would be", async () => {
  const p = await project();
  const held = async (answers) => {
    const { found } = await detect({ pulls: [pullOf(p.sha)], ...answers }, p);
    assert.equal(found.length, 1);
    assert.equal(found[0].data, undefined);
    return found[0].hold.replace('pull request #12 was left alone, check "App tests": ', "");
  };
  assert.equal(await held({ refuse: { "/logs": 403 } }), "the token cannot read the log of this job (GitHub answered HTTP 403), so why it failed is not known");
  assert.match(await held({ refuse: { "/logs": 502 } }), /^the log of this job could not be read \(GitHub answered HTTP 502\)/);
  assert.match(await held({ checks: [{ ...CHECK, app: { slug: "sonarqubecloud" } }] }), /^it was reported by sonarqubecloud, which has no job log to read/);
  assert.equal(
    await held({ steps: [{ name: "Set up job", conclusion: "failure" }], log: logOf("##[error]Unable to resolve action `actions/checkout@v99`, unable to find version `v99`") }),
    'step "Set up job" failed because the workflow itself is broken: Unable to resolve action `actions/checkout@v99`, unable to find version `v99`. The repair is in .github/, which no run may change',
  );
  assert.equal(
    await held({ log: logOf("EOF reached while reading", "##[error]Process completed with exit code 1.") }),
    'could not work out why: step "App tests" failed and its log names no failing test; it ends with: Process completed with exit code 1.',
  );
  assert.match(await held({ log: FAILED_TEST_LOG.replace("test/sum.test.js", "ops/test/x.test.mjs") }), /^the code is wrong, not the workflow .*, but the repair is in files no run may change$/);
  assert.match(await held({ files: [{ filename: "test/sum.test.js", status: "modified" }] }), /changes no code file a run may edit/);
  assert.match(await held({ files: Array.from({ length: 7 }, (_, i) => ({ filename: `src/f${i}.js`, status: "added" })) }), /changes 7 code files, too many/);
  assert.match(await held({ refuse: { "/files": 500 } }), /files of the pull request could not be read/);
  assert.match(await held({ pulls: [pullOf("a".repeat(40))] }), /its commit could not be fetched/);
});

test("without a connection, in another repository, or when GitHub refuses, it says so and does nothing", async () => {
  const p = await project();
  const notes = [];
  const ctx = { repo: p.repo, env: strippedEnv(), run: p.run, note: (text) => notes.push(text) };
  assert.deepEqual(await createPrBabysitterChore({ access: () => null }).detect(ctx), []);
  assert.deepEqual(await createPrBabysitterChore({ access: () => ({ ...ME, fullName: "me/other" }) }).detect(ctx), []);
  assert.deepEqual((await detect({ pulls: [], refuse: { pulls: 401 } }, p)).notes, ["no pull request was looked at: the open ones could not be read (GitHub refused the stored token, HTTP 401: run `node ops/cli.mjs connect github --reauth`)"]);
  assert.deepEqual((await detect({ pulls: [pullOf(p.sha)], refuse: { "/check-runs": 500 } }, p)).notes, ["pull request #12 was left alone: its checks could not be read (GitHub answered HTTP 500)"]);
  const down = createPrBabysitterChore({ access: () => ME, fetch: async () => { throw new Error(ME.token); } });
  await down.detect(ctx);
  assert.deepEqual(notes, [
    "no pull request was looked at: GitHub is not connected on this machine",
    "no pull request was looked at: the repository here is me/app, the connected one is me/other",
    "no pull request was looked at: the open ones could not be read (GitHub could not be reached)",
  ]);
  const home = tmp();
  assert.equal(readAccess({ home, env: {} }), null);
  fs.mkdirSync(path.join(home, ".nightshift"));
  fs.writeFileSync(path.join(home, ".nightshift", "connection.json"), JSON.stringify({ github: { login: "me", repo: { fullName: "me/app", defaultBranch: "main" } } }));
  assert.equal(readAccess({ home, env: {} }), null, "no token");
  assert.deepEqual(readAccess({ home, env: { NIGHTSHIFT_GITHUB_TOKEN: ME.token } }), ME);
});

async function cycle(p, { write, sonar = sonarPassed, answers = {}, agents = fakeAgents(), run = p.run }) {
  const runsDir = tmp();
  const attestFile = path.join(runsDir, "attestations.jsonl");
  const builder = fakeBuilder(write);
  const record = await runChore({
    chore: createPrBabysitterChore({ access: () => ME, fetch: github({ pulls: [pullOf(p.sha)], ...answers }).fetch }),
    repo: p.repo, config: makeConfig(), runId: "pr-1", attestFile, run,
    deps: { agents, builder, sonar, env: strippedEnv() },
  });
  const text = renderPlainText(buildMorningReport({ runsDir, attestationsFile: attestFile }));
  return { record, builder, text, entry: readChain(attestFile).at(-1) };
}

test("a green gate pushes the repair to the pull request's own branch, on top of its commit, and the report says it", async () => {
  const p = await project();
  const { record, text, entry } = await cycle(p, { write: { "src/sum.js": RIGHT } });
  assert.equal(record.decision, "accept", record.reason);
  assert.equal(entry.commit, record.commit, "what was pushed is what was attested");
  assert.equal(await p.remoteHead(), record.commit);
  await p.g("fetch", "-q", "origin", "feature/sum");
  assert.equal(await p.g("rev-parse", "FETCH_HEAD^"), p.sha, "one commit on top of the pull request's own, nothing rewritten");
  assert.equal(await p.g("rev-parse", "origin/main"), await p.g("rev-parse", "main"));
  assert.match(text, /pushed the repair of pull request #12 to its branch feature\/sum at /);
});

test("a red gate pushes nothing: no analysis, a repair that does not repair, a touched test, a weakened file", async () => {
  const cases = [
    [{ write: { "src/sum.js": RIGHT }, sonar: sonarMissing }, /static-analysis \[unavailable\]/],
    [{ write: { "src/sum.js": "exports.sum = () => 0;\n" } }, /still fails with the repair/],
    [{ write: { "src/sum.js": RIGHT, "test/sum.test.js": 'require("node:test")("sum adds", () => {});\n' } }, /scope \[failed\] protected paths touched: test\/sum\.test\.js/],
    [{ write: { "src/sum.js": `${RIGHT}// assert.ok(true)\n` } }, /assertions commented out: 0 -> 1/],
    [{ write: { "src/sum.js": RIGHT }, agents: fakeAgents({ approve: false }) }, /review rejected/],
  ];
  for (const [options, reason] of cases) {
    const p = await project();
    const { record } = await cycle(p, options);
    assert.equal(record.decision, "reject");
    assert.match(record.reason, reason);
    assert.equal(await p.remoteHead(), p.sha);
  }
});

test("a failure that does not happen here is not understood, so its repair is refused", async () => {
  const p = await project({ branchCode: `${RIGHT}\n` });
  const { record } = await cycle(p, { write: { "src/sum.js": RIGHT } });
  assert.match(record.reason, /passes here without the repair, so the failure was not reproduced/);
  assert.equal(await p.remoteHead(), p.sha);
});

test("a branch that moved on is never forced", async () => {
  const p = await project();
  // Someone pushes to the branch while the gate is running.
  const agents = fakeAgents();
  const review = agents.reviewer;
  agents.reviewer = async (input) => {
    await p.g("fetch", "-q", "origin", "feature/sum");
    const theirs = await p.g("commit-tree", "FETCH_HEAD^{tree}", "-p", "FETCH_HEAD", "-m", "theirs");
    await p.g("push", "-q", "origin", `${theirs}:refs/heads/feature/sum`);
    p.theirs = theirs;
    return review(input);
  };
  const { record, text } = await cycle(p, { write: { "src/sum.js": RIGHT }, agents });
  assert.equal(record.decision, "accept");
  assert.equal(record.published.ok, false);
  assert.equal(await p.remoteHead(), p.theirs);
  assert.match(text, /could not be pushed to feature\/sum: git refused it.*Nothing was forced/);
});

test("a held check is never built or offered to triage, and its reason reaches the report", async () => {
  const p = await project();
  let offered;
  const agents = fakeAgents();
  const triage = agents.triage;
  agents.triage = async (input) => {
    offered = input.candidates;
    return triage(input);
  };
  const { record, builder, text } = await cycle(p, { write: { "src/sum.js": RIGHT }, agents, answers: { refuse: { "/logs": 403 } } });
  assert.deepEqual(offered, []);
  assert.equal(record.decision, "all-skipped");
  assert.equal(record.reason, "every candidate was held back");
  assert.equal(builder.calls.length, 0);
  assert.equal(await p.remoteHead(), p.sha);
  assert.match(record.skipped[0].reason, /the token cannot read the log/);
  assert.match(text, /Needs you: pull request #12 was left alone, check "App tests": the token cannot read the log of this job/);
});

test("the evidence is read from a real job's shape: times, colours, Windows paths and several files", () => {
  const log = logOf("\u2716 failing tests:", "test at test\\a.test.js:1:1", "\u2716 one (3ms)", "test at test/b.test.js:9:3", "\u2716 two", "test at --eval.js:1:1", "##[error]x");
  const found = diagnose({ steps: STEPS, log });
  assert.deepEqual([found.kind, found.files, found.tests], ["code", ["test/a.test.js", "test/b.test.js"], ["one", "two"]]);
  assert.equal(diagnose({ steps: undefined, log: undefined }).why, "no step failed and its log names no failing test");
});
