import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createFlakyHunterChore, parseTap, toCandidate } from "../chores/flaky-hunter/index.mjs";
import { runChore } from "../harness/loop.mjs";
import { run, sha256 } from "../harness/util.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { makeRepo, makeConfig, fakeBuilder, fakeAgents, sonarPassed, tmpFile } from "./helpers.mjs";

const FLAKY_FILE = "test/flaky.test.js";
const HEADER = [
  'const test = require("node:test");',
  'const assert = require("node:assert");',
  'const fs = require("node:fs");',
  'const path = require("node:path");',
].join("\n");
// Fails every second run: the counter file next to the test survives between runs.
const COUNTER =
  'const counter = path.join(__dirname, ".count");\n' +
  "function next() {\n" +
  '  const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;\n' +
  "  fs.writeFileSync(counter, String(n + 1));\n" +
  "  return n + 1;\n" +
  "}";
const HERMETIC_COUNTER = "let n = 1;\nfunction next() {\n  n += 1;\n  return n;\n}";
const ADDS = 'test("adds", () => { assert.equal(1 + 1, 2); });';
const COUNTS = 'test("counts evenly", () => { assert.equal(next() % 2, 0); });';
const flakyFile = ({ counter = COUNTER, adds = ADDS, counts = COUNTS } = {}) =>
  [HEADER, counter, adds, counts, ""].join("\n");

const FLAKY = flakyFile();
const HERMETIC = flakyFile({ counter: HERMETIC_COUNTER });

const FIXTURE = {
  [FLAKY_FILE]: FLAKY,
  "test/stable.test.js": `${HEADER}\ntest("stays green", () => { assert.ok(true); });\n`,
  "test/broken.test.js": `${HEADER}\ntest("always red", () => { assert.fail("broken"); });\n`,
};

const chore = () => createFlakyHunterChore({ repeats: 2, fixRepeats: 3 });
const FLAKY_TESTS = [{ name: "counts evenly", passes: 1, fails: 1 }];
const candidate = toCandidate(FLAKY_FILE, FLAKY_TESTS, 2);

const TAP = `TAP version 13
# Subtest: top pass
ok 1 - top pass
  ---
  duration_ms: 1.1
  type: 'test'
  ...
# Subtest: top fail
not ok 2 - top fail
  ---
  error: '1 == 2'
  stack: |-
    ok 99 - not a test point
  ...
# Subtest: parent
    # Subtest: child ok
    ok 1 - child ok
    # Subtest: child bad
    not ok 2 - child bad
      ---
      error: 'x'
      ...
    # Subtest: child skip
    ok 3 - child skip # SKIP
    # Subtest: child todo
    not ok 4 - child todo # TODO
    1..4
not ok 3 - parent
# Subtest: suite
    # Subtest: inner \\# weird
    ok 1 - inner \\# weird
    1..1
ok 4 - suite
1..4
# tests 8
# pass 3
`;

test("parseTap reads passes, fails and nested subtests, and leaves out skip and todo", () => {
  assert.deepEqual(parseTap(TAP), [
    { name: "top pass", ok: true },
    { name: "top fail", ok: false },
    { name: "parent > child ok", ok: true },
    { name: "parent > child bad", ok: false },
    { name: "suite > inner # weird", ok: true },
  ]);
  assert.deepEqual(parseTap(""), []);
});

test("parseTap reads the real reporter output of this node", async () => {
  const repo = await makeRepo(FIXTURE);
  const r = await run(process.execPath, ["--test", "--test-reporter=tap", "test/stable.test.js"], { cwd: repo, env: strippedEnv() });
  assert.deepEqual(parseTap(r.stdout), [{ name: "stays green", ok: true }]);
});

test("detect proposes the flaky file only, not the stable or the always-failing one", async () => {
  const repo = await makeRepo(FIXTURE);
  const found = await chore().detect({ repo, env: strippedEnv(), run });
  assert.equal(found.length, 1);
  const [c] = found;
  assert.equal(c.family, FLAKY_FILE);
  assert.deepEqual(c.data, { file: FLAKY_FILE, tests: FLAKY_TESTS, repeats: 2 });
  assert.equal(c.priority, 1);
  assert.equal(c.title, `Make 1 flaky test in ${FLAKY_FILE} deterministic`);
  assert.equal(c.id, `${FLAKY_FILE}#${sha256("counts evenly").slice(0, 12)}`);
  assert.equal(c.key, c.id);
});

test("the candidate id is a pure function of the sorted flaky test names", () => {
  const a = toCandidate("t.test.js", [{ name: "b", passes: 1, fails: 2 }, { name: "a", passes: 3, fails: 1 }], 5);
  const b = toCandidate("t.test.js", [{ name: "a", passes: 1, fails: 1 }, { name: "b", passes: 1, fails: 1 }], 9);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^t\.test\.js#[0-9a-f]{12}$/);
  assert.notEqual(a.id, toCandidate("t.test.js", [{ name: "a", passes: 1, fails: 1 }], 5).id);
});

test("the prompt names the file, the counts and the rules", () => {
  const p = chore().prompt(candidate);
  assert.match(p, /Edit only test\/flaky\.test\.js/);
  assert.match(p, /- counts evenly: 1 passed, 1 failed/);
  for (const rule of [/hermetic/, /Do NOT skip, todo, only, comment out/, /Keep every test name/, /product code/, /retries or sleeps/]) {
    assert.match(p, rule);
  }
});

test("only the test file may change, and only it is unprotected", () => {
  assert.deepEqual(chore().allowedPaths(candidate), [FLAKY_FILE]);
  assert.deepEqual(chore().unprotect(candidate), [FLAKY_FILE]);
});

/** Runs the chore's checks on a repo whose flaky file now says `text`. */
async function checked(text, extra = []) {
  const repo = await makeRepo(FIXTURE);
  const baseCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  fs.writeFileSync(path.join(repo, FLAKY_FILE), text);
  for (const [name, body] of Object.entries(Object.fromEntries(extra))) fs.writeFileSync(path.join(repo, name), body);
  const files = [FLAKY_FILE, ...extra.map(([name]) => name)].map((p) => ({ status: "M", path: p }));
  const checks = await chore().check({ wt: { path: repo, baseCommit }, env: strippedEnv(), run, candidate, files });
  assert.deepEqual(checks.map((c) => c.name), ["same-tests", "no-weakening", "stable", "only-the-test"]);
  return Object.fromEntries(checks.map((c) => [c.name, c]));
}

const failing = (checks) => Object.values(checks).filter((c) => !c.ok).map((c) => c.name);

test("check passes a hermetic fix", async () => {
  const checks = await checked(HERMETIC);
  assert.deepEqual(failing(checks), [], JSON.stringify(checks));
  assert.equal(checks.stable.detail, "3/3 runs clean");
});

test("check fails a deleted test", async () => {
  const checks = await checked(flakyFile({ counter: HERMETIC_COUNTER, adds: "" }));
  assert.equal(checks["same-tests"].ok, false);
  assert.match(checks["same-tests"].detail, /adds/);
});

test("check fails a skipped test", async () => {
  const checks = await checked(flakyFile({ counts: COUNTS.replace("test(", "test.skip(") }));
  assert.equal(checks["no-weakening"].ok, false);
  assert.match(checks["no-weakening"].detail, /"\.skip"/);
  assert.equal(checks["same-tests"].ok, false);
});

test("check fails a removed assertion", async () => {
  const checks = await checked(flakyFile({ counter: HERMETIC_COUNTER, adds: 'test("adds", () => {});' }));
  assert.equal(checks["no-weakening"].ok, false);
  assert.match(checks["no-weakening"].detail, /assertions dropped/);
});

test("check fails a commented-out assertion", async () => {
  const checks = await checked(flakyFile({ counter: HERMETIC_COUNTER, adds: 'test("adds", () => {\n  // assert.equal(1 + 1, 2);\n  assert.ok(1);\n});' }));
  assert.equal(checks["no-weakening"].ok, false);
  assert.match(checks["no-weakening"].detail, /commented out/);
});

test("check fails a renamed test", async () => {
  const checks = await checked(flakyFile({ counter: HERMETIC_COUNTER, adds: ADDS.replace('"adds"', '"adds up"') }));
  assert.equal(checks["same-tests"].ok, false);
  assert.match(checks["same-tests"].detail, /missing or renamed: adds/);
});

test("check fails a fix that still reads the counter", async () => {
  const checks = await checked(`${FLAKY}// tidied\n`);
  assert.deepEqual(failing(checks), ["stable"]);
  assert.match(checks.stable.detail, /^\d\/3 runs clean$/);
});

test("check fails when another file changed too", async () => {
  const checks = await checked(HERMETIC, [["test/stable.test.js", FIXTURE["test/stable.test.js"] + "// x\n"]]);
  assert.deepEqual(failing(checks), ["only-the-test"]);
  assert.match(checks["only-the-test"].detail, /test\/stable\.test\.js/);
});

// The gate's protectedPaths exemption is tested with the gate; here the test file is simply not protected.
const go = async (builder, repo) => runChore({
  chore: chore(), repo, config: makeConfig({ protectedPaths: ["ops/", ".git/"] }), runId: "f1", attestFile: tmpFile(),
  now: () => "2026-12-17T00:00:00Z",
  deps: { agents: fakeAgents(), builder, sonar: sonarPassed, env: strippedEnv() }
});

test("through the same loop: a hermetic fix is accepted", async () => {
  const repo = await makeRepo(FIXTURE);
  const r = await go(fakeBuilder({ [FLAKY_FILE]: HERMETIC }), repo);
  assert.equal(r.decision, "accept", r.reason);
});

test("through the same loop: skipping the flaky test is rejected and discarded", async () => {
  const repo = await makeRepo(FIXTURE);
  const r = await go(fakeBuilder({ [FLAKY_FILE]: flakyFile({ counts: COUNTS.replace("test(", "test.skip(") }) }), repo);
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /chore:no-weakening/);
  assert.equal((await run("git", ["branch", "--list", "nightshift/*"], { cwd: repo })).stdout.trim(), "");
});
