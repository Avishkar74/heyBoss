import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDocsDriftChore, scanDoc, exportedNames } from "../chores/docs-drift/index.mjs";
import { runChore } from "../harness/loop.mjs";
import { run } from "../harness/util.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { makeRepo, makeConfig, fakeBuilder, fakeAgents, sonarPassed, tmpFile } from "./helpers.mjs";

const files = (doc) => ({
  "package.json": JSON.stringify({ scripts: { test: "x" } }),
  "src/a.js": "function one() {}\nfunction two() {}\nmodule.exports = { one, two };\n",
  "docs/api.md": doc
});
const DRIFTED = "# Title\n\nRun `npm test` and `npm run lint`. See `src/gone.js`.\n\n### `one(x)`\n\n### `removed(y)`\n";
const FIXED = "# Title\n\nRun `npm test`. See `src/a.js`.\n\n### `one(x)`\n\n### `two(y)`\n";

test("exportedNames reads both export styles", () => {
  assert.deepEqual([...exportedNames("module.exports = { a, b: c };\nexports.d = 1;")].sort(), ["a", "b", "d"]);
});

test("scanDoc finds each kind of drift", async () => {
  const repo = await makeRepo(files(DRIFTED));
  const found = scanDoc(repo, "docs/api.md").map((i) => `${i.type}:${i.ref}`);
  assert.deepEqual(found, ["function:removed", "path:src/gone.js", "script:lint", "undocumented:two"]);
});

test("a doc that matches the code has no drift", async () => {
  const repo = await makeRepo(files(FIXED));
  assert.deepEqual(scanDoc(repo, "docs/api.md"), []);
});

test("detect proposes one candidate per drifted file and none for clean ones", async () => {
  const repo = await makeRepo({ ...files(DRIFTED), "docs/clean.md": "# Clean\n\nNothing to see.\n" });
  const found = await createDocsDriftChore().detect({ repo });
  assert.equal(found.length, 1);
  assert.equal(found[0].data.file, "docs/api.md");
  assert.equal(found[0].priority, 4);
});

test("only the doc file may change, and the prompt lists every stale reference", async () => {
  const chore = createDocsDriftChore();
  const c = { data: { file: "docs/api.md", items: [{ detail: "one" }, { detail: "two" }] } };
  assert.deepEqual(chore.allowedPaths(c), ["docs/api.md"]);
  assert.match(chore.prompt(c), /Edit only docs\/api\.md[\s\S]*- one\n- two/);
});

const go = async (builder, repo) => runChore({
  chore: createDocsDriftChore(), repo, config: makeConfig(), runId: "d1", attestFile: tmpFile(), now: () => "2026-12-17T00:00:00Z",
  deps: { agents: fakeAgents(), builder, sonar: sonarPassed, env: strippedEnv() }
});

test("through the same loop: a correct fix is accepted", async () => {
  const repo = await makeRepo(files(DRIFTED));
  const r = await go(fakeBuilder({ "docs/api.md": FIXED }), repo);
  assert.equal(r.decision, "accept", r.reason);
});

test("through the same loop: a fix that leaves drift is rejected and discarded", async () => {
  const repo = await makeRepo(files(DRIFTED));
  const r = await go(fakeBuilder({ "docs/api.md": DRIFTED.replace("`src/gone.js`", "`src/a.js`") }), repo);
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /chore:no-drift-left/);
  assert.equal((await run("git", ["branch", "--list", "nightshift/*"], { cwd: repo })).stdout.trim(), "");
});

test("through the same loop: deleting the doc to make the drift vanish is rejected", async () => {
  const repo = await makeRepo(files(DRIFTED));
  const r = await go(fakeBuilder({ "docs/api.md": "# Title\n" }), repo);
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /not-gutted/);
});

test("through the same loop: editing code instead of the doc is a scope failure", async () => {
  const repo = await makeRepo(files(DRIFTED));
  const r = await go(fakeBuilder({ "docs/api.md": FIXED, "src/a.js": "module.exports = {};\n" }), repo);
  assert.equal(r.decision, "reject");
  assert.match(r.gate.stages[0].detail, /outside the allowed paths: src\/a\.js/);
});
