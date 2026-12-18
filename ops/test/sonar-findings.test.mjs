import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runGate } from "../harness/gate.mjs";
import { createWorktree } from "../harness/worktree.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { findGit, gitPath } from "../harness/util.mjs";
import { parseTap } from "../chores/flaky-hunter/index.mjs";
import { isShimInstalled, shim } from "../agents/win-fsync-shim.mjs";
import { makeRepo, makeConfig } from "./helpers.mjs";

const env = strippedEnv();
const FILE = "test/x.test.js";
const LONG = 100_000;

// Runs the gate's scope stage on a real worktree with a chore that declares `unprotect`.
async function gateWith({ unprotect, cfg }) {
  const repo = await makeRepo({ "a.txt": "one\n", [FILE]: "flaky\n" });
  try {
    const wt = await createWorktree({ repo, runId: "sonar-findings", env });
    fs.writeFileSync(path.join(wt.path, FILE), "fixed\n");
    const chore = {
      name: "flaky-hunter",
      allowedPaths: () => [FILE],
      unprotect,
      check: async () => [{ name: "done", ok: true, detail: "fine" }],
    };
    const sonar = { analyze: async () => ({ status: "passed", detail: "fake", conditions: [{ metricKey: "m", actualValue: "1" }] }) };
    const run = async () => ({ code: 0, stdout: "ok", stderr: "" });
    const result = await runGate({ wt, config: cfg, chore, candidate: { id: "c1" }, env, sonar, run });
    return result.stages.find((s) => s.name === "scope");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

const config = (neverExemptPaths) =>
  makeConfig({ install: { cmd: "install", args: [] }, test: { cmd: "test", args: [] }, neverExemptPaths });

test("gate: a never-exempt entry with a long run of trailing slashes is matched by base name, quickly", async () => {
  const entry = `deep/dir/nightshift.config.json${"/".repeat(LONG)}`;
  const started = performance.now();
  const scope = await gateWith({ unprotect: () => [entry], cfg: config(["package.json"]) });
  assert.equal(scope.status, "failed", scope.detail);
  assert.match(scope.detail, /never-exemptable paths/);
  assert.ok(performance.now() - started < 5000);
});

test("gate: an operator never-exempt path with trailing slashes still names its base file", async () => {
  const scope = await gateWith({
    unprotect: () => ["sub/secret.json"],
    cfg: config([`conf/secret.json${"/".repeat(LONG)}`]),
  });
  assert.equal(scope.status, "failed", scope.detail);
  assert.match(scope.detail, /never-exemptable paths: sub\/secret\.json/);
});

test("parseTap: escaped \\# and \\\\ in names, SKIP and TODO directives", () => {
  const tap = [
    "ok 1 - a \\# b",
    "ok 2 - c \\\\",
    "not ok 3 - d \\\\# TODO later",
    "ok 4 - e # SKIP not here",
    "ok 5 - f #skip",
    "not ok 6 - g  # some reason",
    "ok 7 - h\\ ",
    "ok 8 - bad # !",
    "ok 9 - lone \\",
  ].join("\n");
  assert.deepEqual(parseTap(tap), [
    { name: "a # b", ok: true },
    { name: "c \\", ok: true },
    { name: "g", ok: false },
  ]);
});

test("parseTap: a result without a description takes the subtest name", () => {
  assert.deepEqual(parseTap("# Subtest: only\nok 1\n# Subtest: skipped\nok 2 # SKIP\n"), [{ name: "only", ok: true }]);
});

test("parseTap: a 100000-character malformed line finishes quickly", () => {
  const lines = [
    `ok 1 - ${"\\".repeat(LONG)}`,
    `ok 1 - ${" ".repeat(LONG)}x#`,
    `ok 1 - ${"a ".repeat(LONG / 2)}# ${"\u2028".repeat(10)}`,
    `not ok 1 - ${"\\a".repeat(LONG / 2)}\\`,
  ];
  for (const line of lines) {
    const started = performance.now();
    assert.doesNotThrow(() => parseTap(line));
    assert.ok(performance.now() - started < 1000, `took too long on a ${line.length}-character line`);
  }
});

test("isShimInstalled returns a boolean that mirrors shim.installed", () => {
  assert.equal(typeof isShimInstalled(), "boolean");
  assert.equal(isShimInstalled(), shim.installed);
  if (process.platform !== "win32") assert.equal(isShimInstalled(), false);
});

test("gitPath returns an absolute existing file, or throws", () => {
  let resolved;
  try {
    resolved = gitPath();
  } catch (error) {
    assert.match(error.message, /git was not found/);
    return;
  }
  assert.ok(path.isAbsolute(resolved), resolved);
  assert.ok(fs.statSync(resolved).isFile(), resolved);
  assert.equal(gitPath(), resolved);
});

test("findGit skips relative PATH entries and returns null when nothing is found", () => {
  const seen = [];
  const exists = (file) => {
    seen.push(file);
    return file === "/usr/bin/git";
  };
  assert.equal(findGit({ env: { PATH: "bin:/opt/none:/usr/bin" }, platform: "linux", exists }), "/usr/bin/git");
  assert.deepEqual(seen, ["/opt/none/git", "/usr/bin/git"]);
  assert.equal(findGit({ env: { PATH: "relative" }, platform: "linux", exists: () => true }), null);
  assert.equal(
    findGit({ env: { Path: 'C:\\x;"C:\\Program Files\\Git\\cmd"' }, platform: "win32", exists: (f) => f.endsWith("cmd\\git.exe") }),
    "C:\\Program Files\\Git\\cmd\\git.exe",
  );
});
