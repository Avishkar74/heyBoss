import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDependencyChore, pickTarget, bumpType, compareVersions } from "../chores/dependency-watch/index.mjs";
import { runChore } from "../harness/loop.mjs";
import { run } from "../harness/util.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { gitOk, makeRepo, makeConfig, fakeBuilder, fakeAgents, sonarPassed, tmpFile } from "./helpers.mjs";

const NOW = "2026-12-17T00:00:00.000Z";
const now = () => NOW;
const ago = (days) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
// OSV is never asked by these tests: every chore here is given its answers.
const noAdvisories = async () => [];
const TIMES = { "7.5.4": ago(400), "7.6.0": ago(300), "7.8.5": ago(100), "7.8.6": ago(45), "7.9.0": ago(2), "8.0.0-beta.1": ago(60) };

const pkg = (v) => JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" }, dependencies: { semver: v } }, null, 2) + "\n";
const lock = (v, extra = {}) => JSON.stringify({
  name: "app", lockfileVersion: 3,
  packages: { "": { dependencies: { semver: v } }, "node_modules/semver": { version: v, resolved: `https://registry.npmjs.org/semver/-/semver-${v}.tgz`, integrity: "sha512-abc", ...extra } }
}, null, 2) + "\n";

test("pickTarget: newest stable release that is at least 7 days old", () => {
  assert.equal(pickTarget({ current: "7.5.4", times: TIMES, now: Date.parse(NOW), minAgeDays: 7 }), "7.8.6");
  assert.equal(pickTarget({ current: "7.8.6", times: TIMES, now: Date.parse(NOW), minAgeDays: 7 }), null);
  assert.equal(pickTarget({ current: "7.5.4", times: TIMES, now: Date.parse(NOW), minAgeDays: 1 }), "7.9.0");
  assert.equal(pickTarget({ current: "7.5.4", times: { "7.9.0": ago(2) }, now: Date.parse(NOW), minAgeDays: 7 }), null);
});

test("version helpers", () => {
  assert.equal(compareVersions("7.10.0", "7.9.0") > 0, true);
  assert.equal(bumpType("1.2.3", "1.2.4"), "patch");
  assert.equal(bumpType("1.2.3", "2.0.0"), "major");
});

test("detect proposes only exact pins that have an eligible newer release", async () => {
  const repo = await makeRepo({ "package.json": JSON.stringify({ dependencies: { semver: "7.5.4", ranged: "^1.0.0", current: "7.8.6" } }) });
  const chore = createDependencyChore({ fetchTimes: async (name) => (name === "semver" || name === "current" ? TIMES : {}), fetchAdvisories: noAdvisories });
  const found = await chore.detect({ repo, env: {}, now, run });
  assert.deepEqual(found.map((c) => c.id), ["semver@7.5.4->7.8.6"]);
  assert.equal(found[0].key, "semver@7.8.6");
  assert.equal(found[0].data.type, "minor");
});

test("the prompt is short, edits the manifest only and runs no commands", () => {
  const p = createDependencyChore().prompt({ data: { name: "semver", to: "7.8.6" } });
  assert.match(p, /Edit package\.json only/);
  assert.match(p, /Run no commands/);
  assert.ok(p.length < 250);
});

test("finalize regenerates the lockfile with scripts off, and reports a failure", async () => {
  const chore = createDependencyChore();
  let seen;
  const good = await chore.finalize({ wt: { path: "/w" }, env: {}, run: async (c, a) => { seen = [c, ...a]; return { code: 0, stdout: "", stderr: "" }; } });
  assert.equal(good.ok, true);
  assert.deepEqual(seen.slice(0, 3), ["npm", "install", "--package-lock-only"]);
  assert.ok(seen.includes("--ignore-scripts"));
  const bad = await chore.finalize({ wt: { path: "/w" }, env: {}, run: async () => ({ code: 1, stdout: "", stderr: "ETARGET no matching version" }) });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /ETARGET/);
});

async function checkWith({ pkgAfter = pkg("7.8.6"), lockAfter = lock("7.8.6"), times = TIMES } = {}) {
  const repo = await makeRepo({ "package.json": pkg("7.5.4"), "package-lock.json": lock("7.5.4") });
  const baseCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(repo, "package.json"), pkgAfter);
  fs.writeFileSync(path.join(repo, "package-lock.json"), lockAfter);
  const chore = createDependencyChore({ fetchTimes: async () => times, fetchAdvisories: noAdvisories });
  const candidate = { data: { name: "semver", from: "7.5.4", to: "7.8.6" } };
  const results = await chore.check({ wt: { path: repo, baseCommit }, env: strippedEnv(), run, candidate, now });
  return Object.fromEntries(results.map((r) => [r.name, r.ok]));
}

test("a clean bump passes every dependency check", async () => {
  const r = await checkWith();
  assert.ok(Object.values(r).every(Boolean), JSON.stringify(r));
});

test("changing anything else in the manifest fails", async () => {
  const r = await checkWith({ pkgAfter: pkg("7.8.6").replace('"1.0.0"', '"1.0.1"') });
  assert.equal(r["manifest-only-target-changed"], false);
});

test("a lockfile entry without integrity fails", async () => {
  const bad = JSON.parse(lock("7.8.6"));
  delete bad.packages["node_modules/semver"].integrity;
  assert.equal((await checkWith({ lockAfter: JSON.stringify(bad) }))["lockfile-resolves-target"], false);
});

test("a package that gains an install script fails", async () => {
  assert.equal((await checkWith({ lockAfter: lock("7.8.6", { hasInstallScript: true }) }))["no-new-install-scripts"], false);
});

test("a tarball from outside the public registry fails", async () => {
  assert.equal((await checkWith({ lockAfter: lock("7.8.6", { resolved: "https://evil.example/semver.tgz" }) }))["only-public-registry"], false);
});

test("a release younger than seven days fails, whatever the candidate claimed", async () => {
  assert.equal((await checkWith({ times: { ...TIMES, "7.8.6": ago(2) } }))["release-age"], false);
});

test("end to end through the loop: a good bump is accepted", async () => {
  const repo = await makeRepo({ "package.json": pkg("7.5.4"), "package-lock.json": lock("7.5.4") });
  const chore = createDependencyChore({ fetchTimes: async () => TIMES, fetchAdvisories: noAdvisories });
  const r = await runChore({
    chore, repo, config: makeConfig(), runId: "dep1", attestFile: tmpFile(), now,
    deps: { agents: fakeAgents(), builder: fakeBuilder({ "package.json": pkg("7.8.6"), "package-lock.json": lock("7.8.6") }), sonar: sonarPassed, env: strippedEnv() }
  });
  assert.equal(r.decision, "accept", r.reason);
});

test("end to end through the loop: a bump that adds an install script is rejected and discarded", async () => {
  const repo = await makeRepo({ "package.json": pkg("7.5.4"), "package-lock.json": lock("7.5.4") });
  const chore = createDependencyChore({ fetchTimes: async () => TIMES, fetchAdvisories: noAdvisories });
  const r = await runChore({
    chore, repo, config: makeConfig(), runId: "dep2", attestFile: tmpFile(), now,
    deps: { agents: fakeAgents(), builder: fakeBuilder({ "package.json": pkg("7.8.6"), "package-lock.json": lock("7.8.6", { hasInstallScript: true }) }), sonar: sonarPassed, env: strippedEnv() }
  });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /no-new-install-scripts/);
  assert.equal(await gitOk(repo, ["branch", "--list", "nightshift/*"]), "");
});
