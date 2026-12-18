import test from "node:test";
import assert from "node:assert/strict";
import { validateChore, validateCandidate, pathMatches } from "../harness/chore.mjs";
import { fakeChore } from "./helpers.mjs";

test("a complete chore validates", () => assert.deepEqual(validateChore(fakeChore()), []));

test("missing functions and a bad name are reported", () => {
  const p = validateChore({ name: "Bad_Name" });
  assert.ok(p.length >= 5);
  assert.ok(p.some((x) => /kebab/.test(x)));
});

test("candidates need id, key, family and title", () => {
  assert.deepEqual(validateCandidate({ id: "a", key: "a", family: "f", title: "t" }), []);
  assert.equal(validateCandidate({ id: "a" }).length, 3);
  assert.equal(validateCandidate({ id: "a", key: "a", family: "f", title: "t", priority: "high" }).length, 1);
});

test("pathMatches takes exact files and directory prefixes only", () => {
  assert.equal(pathMatches("package.json", ["package.json"]), true);
  assert.equal(pathMatches("sub/package.json", ["package.json"]), false);
  assert.equal(pathMatches("test/a.js", ["test/"]), true);
  assert.equal(pathMatches("tests/a.js", ["test/"]), false);
  assert.equal(pathMatches("test\\a.js", ["test/"]), true);
});
