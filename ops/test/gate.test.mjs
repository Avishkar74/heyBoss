import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runGate } from "../harness/gate.mjs";
import { pathMatches } from "../harness/chore.mjs";
import { evaluateProjectStatus } from "../harness/sonar.mjs";
import { createWorktree } from "../harness/worktree.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { run as realRun } from "../harness/util.mjs";
import { makeRepo, makeConfig } from "./helpers.mjs";

const env = strippedEnv();
const NOW = () => "2026-01-01T00:00:00.000Z";
const goodConditions = [{ metricKey: "new_coverage", status: "OK", actualValue: "90", errorThreshold: "80" }];

// A real temp repo and worktree; `write` lands in the worktree before the gate stages it.
async function setup(write = { "out.txt": "done\n" }) {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "gate-test", env });
  for (const [name, text] of Object.entries(write)) {
    fs.mkdirSync(path.dirname(path.join(wt.path, name)), { recursive: true });
    fs.writeFileSync(path.join(wt.path, name), text);
  }
  return { repo, wt };
}

const cleanup = (repo) => {
  try {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // best effort on a temp dir
  }
};

const git = async (cwd, ...args) => {
  const r = await realRun("git", args, { cwd, env });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.trim();
};

// Fakes: run never spawns, the analyser and chore record whether they were called.
function fakes({ runImpl, analyze, check, allowed = ["out.txt"] } = {}) {
  const calls = { run: [], analyze: 0, check: 0 };
  const run = async (cmd, args, opts) => {
    calls.run.push({ cmd, args, opts });
    return runImpl ? runImpl(cmd, args, opts) : { code: 0, stdout: "ok", stderr: "" };
  };
  const sonar = {
    analyze: async (ctx) => {
      calls.analyze += 1;
      return analyze ? analyze(ctx) : { status: "passed", detail: "fake gate", conditions: goodConditions };
    },
  };
  const chore = {
    name: "fake-chore",
    allowedPaths: () => allowed,
    check: async () => {
      calls.check += 1;
      return check ? check() : [{ name: "done", ok: true, detail: "fine" }];
    },
  };
  return { run, sonar, chore, calls };
}

const config = makeConfig({ install: { cmd: "install", args: [] }, test: { cmd: "test", args: [] } });

async function gate(opts = {}, write) {
  const { repo, wt } = await setup(write);
  const f = fakes(opts);
  try {
    const result = await runGate({ wt: opts.wt ?? wt, config, chore: f.chore, candidate: { id: "c1" }, env, sonar: f.sonar, run: f.run, now: NOW });
    return { result, calls: f.calls, byName: (n) => result.stages.find((s) => s.name === n) };
  } finally {
    cleanup(repo);
  }
}

const assertSkipped = (r, names) => {
  for (const n of names) assert.equal(r.byName(n).status, "skipped", `${n} should be skipped`);
};

// scope

test("a clean change passes every stage", async () => {
  const r = await gate();
  assert.equal(r.result.pass, true, JSON.stringify(r.result.stages));
  assert.deepEqual(r.result.stages.map((s) => s.name), ["scope", "setup", "tests", "static-analysis", "chore:done"]);
  assert.equal(r.result.files[0].mode, "100644");
});

test("scope: 'Test/x.js' is blocked as protected (case-insensitive)", async () => {
  const r = await gate({ allowed: ["Test/x.js"] }, { "Test/x.js": "x\n" });
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("scope").status, "failed");
  assert.match(r.byName("scope").detail, /protected paths touched: Test\/x\.js/);
  assertSkipped(r, ["setup", "tests", "static-analysis", "chore-checks"]);
  assert.equal(r.calls.run.length, 0);
});

test("scope: allowed patterns match case-insensitively and after NFC", async () => {
  const r = await gate({ allowed: ["OUT.TXT"] });
  assert.equal(r.byName("scope").status, "passed");
  const nfd = "cafe\u0301.md";
  const nfc = "caf\u00e9.md";
  assert.equal(pathMatches(nfd, [nfc]), true);
  assert.equal(pathMatches(nfc, [nfd]), true);
  assert.equal(pathMatches("DOCS\\A.md", ["docs/"]), true);
  assert.equal(pathMatches(".GitHub/workflows/x.yml", [".github/"]), true);
  assert.equal(pathMatches("tests/a.js", ["test/"]), false);
});

test("scope: a path containing '..' is rejected", async () => {
  const r = await gate({ allowed: ["a..b.txt"] }, { "a..b.txt": "x\n" });
  assert.equal(r.result.pass, false);
  assert.match(r.byName("scope").detail, /unsafe paths: a\.\.b\.txt/);
  assertSkipped(r, ["setup", "tests"]);
});

test("scope: a symlink (mode 120000) at an allowed path is blocked", async () => {
  const { repo, wt } = await setup({});
  try {
    // Stage a real symlink entry without needing symlink privileges: with core.symlinks=false git keeps mode 120000.
    await git(wt.path, "config", "core.symlinks", "false");
    fs.writeFileSync(path.join(wt.path, "out.txt"), "../ops/nightshift.config.json");
    const sha = await git(wt.path, "hash-object", "-w", "out.txt");
    await git(wt.path, "update-index", "--add", "--cacheinfo", `120000,${sha},out.txt`);
    const f = fakes();
    const result = await runGate({ wt, config, chore: f.chore, candidate: {}, env, sonar: f.sonar, run: f.run, now: NOW });
    assert.equal(result.pass, false);
    assert.equal(result.files[0].mode, "120000");
    assert.equal(result.stages[0].status, "failed");
    assert.match(result.stages[0].detail, /symlinks or gitlinks are not allowed: out\.txt \(mode 120000\)/);
    assert.equal(f.calls.run.length, 0);
    assert.equal(f.calls.analyze, 0);
  } finally {
    cleanup(repo);
  }
});

test("scope: changedFiles throwing is a failed scope stage, not an escaping throw", async () => {
  const r = await gate({ wt: { path: path.join(process.cwd(), "no-such-worktree-dir"), baseCommit: "HEAD" } });
  assert.equal(r.result.pass, false);
  assert.match(r.byName("scope").detail, /scope check threw/);
  assertSkipped(r, ["setup", "tests", "static-analysis", "chore-checks"]);
});

// stage guarding

test("a red stage stops later stages: setup throwing", async () => {
  const r = await gate({ runImpl: () => { throw new Error("spawn exploded"); } });
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("setup").status, "failed");
  assert.match(r.byName("setup").detail, /setup threw: spawn exploded/);
  assertSkipped(r, ["tests", "static-analysis", "chore-checks"]);
  assert.equal(r.calls.run.length, 1);
  assert.equal(r.calls.analyze, 0);
  assert.equal(r.calls.check, 0);
});

test("the tests run throwing a non-Error is a failed stage", async () => {
  const r = await gate({ runImpl: (cmd) => { if (cmd === "test") throw undefined; return { code: 0, stdout: "", stderr: "" }; } });
  assert.equal(r.byName("tests").status, "failed");
  assert.match(r.byName("tests").detail, /tests threw: undefined/);
  assertSkipped(r, ["static-analysis", "chore-checks"]);
});

test("failing tests skip static analysis and chore checks", async () => {
  const r = await gate({ runImpl: (cmd) => ({ code: cmd === "test" ? 1 : 0, stdout: "1 failing", stderr: "" }) });
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("tests").status, "failed");
  assertSkipped(r, ["static-analysis", "chore-checks"]);
  assert.equal(r.calls.analyze, 0);
  assert.equal(r.calls.check, 0);
});

// static analysis

const assertUnavailable = (r, pattern) => {
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("static-analysis").status, "unavailable");
  assert.match(r.byName("static-analysis").detail, pattern);
  assertSkipped(r, ["chore-checks"]);
  assert.equal(r.calls.check, 0);
};

test("analyser: a null or undefined result is unavailable with a reason", async () => {
  assertUnavailable(await gate({ analyze: () => null }), /no result with a status/);
  assertUnavailable(await gate({ analyze: () => undefined }), /no result with a status/);
});

test("analyser: a result without a string status is unavailable", async () => {
  assertUnavailable(await gate({ analyze: () => ({ status: 1 }) }), /no result with a status/);
  assertUnavailable(await gate({ analyze: () => "passed" }), /no result with a status/);
  assertUnavailable(await gate({ analyze: () => ({ status: "weird", detail: "?" }) }), /analyser status weird/);
});

test("analyser: throwing undefined, null or a string is unavailable with the reason", async () => {
  assertUnavailable(await gate({ analyze: () => { throw undefined; } }), /analyser threw: undefined/);
  assertUnavailable(await gate({ analyze: () => { throw null; } }), /analyser threw: null/);
  assertUnavailable(await gate({ analyze: () => { throw "boom"; } }), /analyser threw: boom/);
  assertUnavailable(await gate({ analyze: () => { throw new Error("net down"); } }), /analyser threw: net down/);
});

test("analyser: passed with empty or absent conditions is unavailable", async () => {
  assertUnavailable(await gate({ analyze: () => ({ status: "passed", conditions: [] }) }), /without any conditions/);
  assertUnavailable(await gate({ analyze: () => ({ status: "passed", detail: "trust me" }) }), /without any conditions/);
});

test("analyser: passed with a missing or non-numeric actualValue is unavailable", async () => {
  for (const actualValue of [undefined, "", "  ", "abc", "NaN", Infinity, null]) {
    const r = await gate({ analyze: () => ({ status: "passed", conditions: [...goodConditions, { metricKey: "new_bugs", status: "OK", actualValue }] }) });
    assertUnavailable(r, /Not computed: no numeric value for new_bugs/);
  }
  const numeric = await gate({ analyze: () => ({ status: "passed", conditions: [{ metricKey: "new_bugs", status: "OK", actualValue: 0 }] }) });
  assert.equal(numeric.result.pass, true);
});

test("analyser: failed stays failed", async () => {
  const r = await gate({ analyze: () => ({ status: "failed", detail: "quality gate ERROR" }) });
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("static-analysis").status, "failed");
  assertSkipped(r, ["chore-checks"]);
});

// proposal

test("proposal: a valid one is carried, a malformed one becomes null and changes nothing else", async () => {
  const good = { number: 7, url: "https://github.com/example/repo/pull/7", closed: true, branchDeleted: false };
  const base = await gate();
  assert.equal(base.result.proposal, null);
  const kept = await gate({ analyze: () => ({ status: "passed", detail: "fake gate", conditions: goodConditions, proposal: good }) });
  assert.deepEqual(kept.result.proposal, good);
  assert.equal(kept.result.digest, base.result.digest);
  const bad = [
    { ...good, number: "7" },
    { ...good, number: 0 },
    { ...good, url: "http://github.com/example/repo/pull/7" },
    { ...good, url: "https://github.com/example/repo/pull/7 x" },
    { ...good, closed: undefined },
    { ...good, branchDeleted: "true" },
    "nope",
  ];
  for (const proposal of bad) {
    const r = await gate({ analyze: () => ({ status: "passed", detail: "fake gate", conditions: goodConditions, proposal }) });
    assert.equal(r.result.proposal, null, JSON.stringify(proposal));
    assert.equal(r.result.pass, base.result.pass);
    assert.deepEqual(r.result.stages, base.result.stages);
    assert.equal(r.result.digest, base.result.digest);
  }
});

// chore checks

test("chore check passes only on ok === true", async () => {
  for (const ok of ["false", "true", 1, {}, undefined]) {
    const r = await gate({ check: () => [{ name: "c", ok, detail: "d" }] });
    assert.equal(r.result.pass, false, `ok=${JSON.stringify(ok)} must fail`);
    assert.equal(r.byName("chore:c").status, "failed");
  }
});

test("chore check throwing or returning nothing fails", async () => {
  const threw = await gate({ check: () => { throw undefined; } });
  assert.equal(threw.result.pass, false);
  assert.equal(threw.byName("chore:chore-check-threw").detail, "undefined");
  const empty = await gate({ check: () => [] });
  assert.equal(empty.result.pass, false);
  assert.equal(empty.byName("chore:chore-checks").status, "failed");
});

// sonar.evaluateProjectStatus

test("evaluateProjectStatus: OK condition without a numeric actualValue is Not computed", () => {
  for (const actualValue of [undefined, "", "abc"]) {
    const r = evaluateProjectStatus({ status: "OK", conditions: [{ metricKey: "new_coverage", status: "OK", actualValue, errorThreshold: "80" }] });
    assert.equal(r.status, "failed");
    assert.match(r.detail, /Not computed: no numeric value for new_coverage/);
  }
  assert.equal(evaluateProjectStatus({ status: "OK", conditions: goodConditions }).status, "passed");
});
