const test = require("node:test");
const assert = require("node:assert");
const { bumpKind, isCompatible } = require("../src/version-info");

test("bumpKind reports the kind of change", () => {
  assert.strictEqual(bumpKind("1.2.3", "1.2.4"), "patch");
  assert.strictEqual(bumpKind("1.2.3", "1.3.0"), "minor");
  assert.strictEqual(bumpKind("1.2.3", "2.0.0"), "major");
  assert.strictEqual(bumpKind("1.2.3", "1.2.3"), "none");
});

test("bumpKind rejects junk", () => {
  assert.throws(() => bumpKind("x", "1.0.0"));
});

test("isCompatible follows ranges", () => {
  assert.ok(isCompatible("1.4.0", "^1.2.0"));
  assert.ok(!isCompatible("2.0.0", "^1.2.0"));
});
