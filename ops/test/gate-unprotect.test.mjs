import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runGate } from "../harness/gate.mjs";
import { createWorktree } from "../harness/worktree.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { makeRepo, makeConfig } from "./helpers.mjs";

const env = strippedEnv();
const NOW = () => "2026-01-01T00:00:00.000Z";
const goodConditions = [{ metricKey: "new_coverage", status: "OK", actualValue: "90", errorThreshold: "80" }];
const FILE = "test/x.test.js";
const BASE_FILES = {
  "a.txt": "one\n",
  "test/x.test.js": "flaky\n",
  "test/y.test.js": "stable\n",
  "test/z.test.js": "other\n",
  "test/w.test.js": "other\n",
};

// protectedPaths from makeConfig include "test/"; install and test are fakes that never spawn.
// neverExemptPaths is the operator's list of extra never-exemptable file names.
const baseConfig = makeConfig({ install: { cmd: "install", args: [] }, test: { cmd: "test", args: [] } });
const config = { ...baseConfig, neverExemptPaths: ["package.json", "package-lock.json"] };
const { neverExemptPaths: _omitted, ...configWithoutNever } = config;

const cleanup = (repo) => {
  try {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // best effort on a temp dir
  }
};

// Runs the gate on a real worktree: `write` files are written, `remove` files deleted, before the gate stages them.
async function gate({ write = { [FILE]: "fixed\n" }, remove = [], allowed = [FILE], unprotect, runImpl, name = "flaky-hunter", cfg = config } = {}) {
  const repo = await makeRepo(BASE_FILES);
  const wt = await createWorktree({ repo, runId: "gate-unprotect", env });
  for (const [file, text] of Object.entries(write)) {
    fs.mkdirSync(path.dirname(path.join(wt.path, file)), { recursive: true });
    fs.writeFileSync(path.join(wt.path, file), text);
  }
  for (const file of remove) fs.rmSync(path.join(wt.path, file));

  const calls = { run: [], analyze: 0, check: 0, unprotect: [] };
  const run = async (cmd, args, opts) => {
    calls.run.push({ cmd, args, opts });
    return runImpl ? runImpl(cmd, args, opts) : { code: 0, stdout: "ok", stderr: "" };
  };
  const sonar = {
    analyze: async () => {
      calls.analyze += 1;
      return { status: "passed", detail: "fake gate", conditions: goodConditions };
    },
  };
  const chore = {
    name,
    allowedPaths: () => allowed,
    check: async () => {
      calls.check += 1;
      return [{ name: "done", ok: true, detail: "fine" }];
    },
  };
  if (unprotect !== undefined) chore.unprotect = unprotect;
  try {
    const result = await runGate({ wt, config: cfg, chore, candidate: { id: "c1" }, env, sonar, run, now: NOW });
    return { result, calls, scope: result.stages.find((s) => s.name === "scope"), byName: (n) => result.stages.find((s) => s.name === n) };
  } finally {
    cleanup(repo);
  }
}

const assertScopeFails = (r, pattern) => {
  assert.equal(r.result.pass, false);
  assert.equal(r.scope.status, "failed", r.scope.detail);
  if (pattern) assert.match(r.scope.detail, pattern);
  for (const n of ["setup", "tests", "static-analysis", "chore-checks"]) {
    assert.equal(r.byName(n).status, "skipped", `${n} should be skipped`);
  }
  assert.equal(r.calls.run.length, 0);
  assert.equal(r.calls.analyze, 0);
  assert.equal(r.calls.check, 0);
};

const EXEMPT_TEXT = /exempted by chore flaky-hunter \(test fix, exact file, tracked at base\): test\/x\.test\.js/;

test("unprotect: an exact, allowed, tracked file passes scope and every later stage runs", async () => {
  const r = await gate({ unprotect: () => [FILE] });
  assert.equal(r.scope.status, "passed", r.scope.detail);
  assert.equal(r.result.pass, true, JSON.stringify(r.result.stages));
  assert.deepEqual(r.result.stages.map((s) => s.name), ["scope", "setup", "tests", "static-analysis", "chore:done"]);
  assert.equal(r.calls.run.length, 2);
  assert.equal(r.calls.analyze, 1);
  assert.equal(r.calls.check, 1);
});

test("unprotect: the scope detail and returned fields name the exemption", async () => {
  const r = await gate({ unprotect: () => [FILE] });
  assert.match(r.scope.detail, EXEMPT_TEXT);
  assert.match(r.scope.detail, /M test\/x\.test\.js/);
  assert.deepEqual(r.scope.exempted, [FILE]);
  assert.equal(r.scope.exemptions.length, 1);
  assert.match(r.scope.exemptions[0], EXEMPT_TEXT);
});

test("unprotect: the same file without unprotect fails as protected", async () => {
  const r = await gate();
  assertScopeFails(r, /protected paths touched: test\/x\.test\.js/);
  assert.doesNotMatch(r.scope.detail, /exempted/);
});

test("unprotect: a directory prefix entry is ignored", async () => {
  assertScopeFails(await gate({ allowed: ["test/"], unprotect: () => ["test/"] }), /protected paths touched: test\/x\.test\.js/);
  assertScopeFails(await gate({ allowed: [FILE, "test/"], unprotect: () => ["test/"] }), /protected paths touched/);
});

test("unprotect: globs and empty strings are ignored", async () => {
  assertScopeFails(await gate({ allowed: [FILE, "test/*.js"], unprotect: () => ["test/*.js"] }), /protected paths touched/);
  assertScopeFails(await gate({ allowed: [FILE, ""], unprotect: () => [""] }), /protected paths touched/);
});

test("unprotect: an entry not exactly in allowedPaths is ignored", async () => {
  // allowedPaths covers the file only through a prefix, which does not count.
  assertScopeFails(await gate({ allowed: ["test/"], unprotect: () => [FILE] }), /protected paths touched: test\/x\.test\.js/);
  // allowedPaths names a different exact file.
  assertScopeFails(await gate({ allowed: ["test/y.test.js"], unprotect: () => [FILE] }), /protected paths touched/);
});

test("unprotect: each never-exemptable path fails scope with a reason naming it", async () => {
  const never = [
    ".git/config",
    ".github/workflows/ci.yml",
    "ops/harness/gate.mjs",
    "runs/run.json",
    ".nightshift/state.json",
    "nightshift.config.json",
    "sonar-project.properties",
    "package.json",
    "package-lock.json",
    ".GitHub\\workflows\\x.yml",
    "OPS/",
  ];
  for (const entry of never) {
    const r = await gate({ allowed: [FILE, entry], unprotect: () => [FILE, entry] });
    assertScopeFails(r);
    assert.match(r.scope.detail, /never-exemptable/, entry);
    assert.ok(r.scope.detail.includes(entry), `reason should name ${entry}: ${r.scope.detail}`);
  }
});

test("unprotect: a config without neverExemptPaths disables the exemption", async () => {
  assert.equal("neverExemptPaths" in configWithoutNever, false);
  const r = await gate({ unprotect: () => [FILE], cfg: configWithoutNever });
  assertScopeFails(r, /protected paths touched: test\/x\.test\.js/);
  assert.match(r.scope.detail, /exemptions disabled: config\.neverExemptPaths missing/);
  assert.doesNotMatch(r.scope.detail, /exempted by/);
  assert.deepEqual(r.scope.exempted, []);
});

test("unprotect: a non-array neverExemptPaths disables the exemption", async () => {
  for (const value of ["package.json", null, { a: 1 }, 3]) {
    const r = await gate({ unprotect: () => [FILE], cfg: { ...config, neverExemptPaths: value } });
    assertScopeFails(r, /protected paths touched: test\/x\.test\.js/);
    assert.match(r.scope.detail, /exemptions disabled/, String(value));
    assert.deepEqual(r.scope.exempted, []);
  }
});

test("unprotect: a file named in neverExemptPaths becomes never-exemptable, in any directory", async () => {
  const cfg = { ...config, neverExemptPaths: [...config.neverExemptPaths, "x.test.js"] };
  const r = await gate({ unprotect: () => [FILE], cfg });
  assertScopeFails(r, /never-exemptable/);
  assert.ok(r.scope.detail.includes(FILE), r.scope.detail);

  // Without that extra name the same exemption passes.
  const ok = await gate({ unprotect: () => [FILE] });
  assert.equal(ok.scope.status, "passed", ok.scope.detail);
});

test("unprotect: four entries fail scope", async () => {
  const four = ["test/x.test.js", "test/y.test.js", "test/z.test.js", "test/w.test.js"];
  const r = await gate({ allowed: four, unprotect: () => four });
  assertScopeFails(r, /at most 3/);
});

test("unprotect: throwing means no exemption, recorded as a note", async () => {
  const r = await gate({ unprotect: () => { throw new Error("chore bug"); } });
  assertScopeFails(r, /protected paths touched: test\/x\.test\.js/);
  assert.match(r.scope.detail, /note: chore unprotect threw, no exemption: chore bug/);
});

test("unprotect: returning a string or not being a function means no exemption", async () => {
  assertScopeFails(await gate({ unprotect: () => FILE }), /protected paths touched/);
  assertScopeFails(await gate({ unprotect: () => null }), /protected paths touched/);
  assertScopeFails(await gate({ unprotect: [FILE] }), /protected paths touched/);
  const r = await gate({ unprotect: () => FILE });
  assert.doesNotMatch(r.scope.detail, /note:/);
});

test("unprotect: a second changed file outside the exemption still fails", async () => {
  const protectedSecond = await gate({
    write: { [FILE]: "fixed\n", "test/y.test.js": "changed\n" },
    allowed: [FILE, "test/y.test.js"],
    unprotect: () => [FILE],
  });
  assertScopeFails(protectedSecond, /protected paths touched: test\/y\.test\.js/);
  assert.doesNotMatch(protectedSecond.scope.detail, /protected paths touched: test\/x/);

  const outsideSecond = await gate({ write: { [FILE]: "fixed\n", "a.txt": "two\n" }, unprotect: () => [FILE] });
  assertScopeFails(outsideSecond, /outside the allowed paths: a\.txt/);
});

test("unprotect: case and backslash variants behave as the exact match", async () => {
  const r = await gate({ allowed: ["Test/X.test.js"], unprotect: () => ["TEST\\X.TEST.JS"] });
  assert.equal(r.scope.status, "passed", r.scope.detail);
  assert.equal(r.result.pass, true);
  assert.deepEqual(r.scope.exempted, [FILE]);

  const wrong = await gate({ allowed: ["Test/X.test.js"], unprotect: () => ["TEST\\X.TEST.JSX"] });
  assertScopeFails(wrong, /protected paths touched/);
});

test("unprotect: a new or deleted file is never exempt", async () => {
  const added = await gate({ write: { "test/new.test.js": "new\n" }, allowed: ["test/new.test.js"], unprotect: () => ["test/new.test.js"] });
  assertScopeFails(added, /protected paths touched: test\/new\.test\.js/);

  const deleted = await gate({ write: {}, remove: [FILE], unprotect: () => [FILE] });
  assertScopeFails(deleted, /protected paths touched: test\/x\.test\.js/);
});

test("unprotect: a failing test stage still rejects an exempted change", async () => {
  const r = await gate({
    unprotect: () => [FILE],
    runImpl: (cmd) => ({ code: cmd === "test" ? 1 : 0, stdout: "1 failing", stderr: "" }),
  });
  assert.equal(r.scope.status, "passed", r.scope.detail);
  assert.equal(r.byName("setup").status, "passed");
  assert.equal(r.byName("tests").status, "failed");
  assert.equal(r.result.pass, false);
  assert.equal(r.byName("static-analysis").status, "skipped");
  assert.equal(r.byName("chore-checks").status, "skipped");
  assert.equal(r.calls.analyze, 0);
  assert.equal(r.calls.check, 0);
});
