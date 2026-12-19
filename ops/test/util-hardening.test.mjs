import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { canonical, run, sha256, taskkillPath } from "../harness/util.mjs";

// Independent UTF-16 code unit comparator: compares charCodeAt one unit at a time; a prefix sorts first.
function compareCodeUnits(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

// Reference canonical(), ordering keys by UTF-16 code units; the real version must match it byte for byte.
function referenceCanonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : referenceCanonical(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareCodeUnits);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${referenceCanonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const samples = {
  ascii: { zeta: 1, alpha: 2, mid: 3, a: 4, ab: 5, "": 6 },
  mixedCase: { b: 1, B: 2, a: 3, A: 4, Zed: 5, zed: 6, _x: 7, "~": 8 },
  numericLooking: { 10: "a", 9: "b", 1: "c", "01": "d", "1.5": "e", "-1": "f", x2: "g" },
  nonAscii: { é: 1, e: 2, z: 3, ä: 4, Ω: 5, 中: 6, ß: 7, "\uFFFF": 8 },
  emoji: { "😀": 1, "\uFFFD": 2, "🙂": 3, a: 4, "👍🏽": 5, "\uE000": 6 },
  nested: {
    outer: { z: [3, { b: 1, a: 2, "😀": [{ y: 1, x: 2 }] }], a: null, É: { e: true, E: false } },
    list: [{ b: 1, a: undefined, A: 2 }, [], {}, "s", 1.5, undefined],
    10: { 2: 1, 1: 2 },
  },
  arrays: [{ b: 1, a: 2 }, [{ d: 1, c: 2 }], null, "x"],
  scalars: ["str", 0, -1, true, false, null],
};

for (const [name, value] of Object.entries(samples)) {
  test(`canonical matches the default-order reference: ${name}`, () => {
    assert.equal(canonical(value), referenceCanonical(value));
  });
}

test("canonical sorts by UTF-16 code units, not locale", () => {
  // Surrogate pairs (emoji) sort below U+E000..U+FFFF by code unit, unlike code point order.
  assert.equal(canonical({ "\uFFFD": 1, "😀": 2, B: 3, a: 4 }), '{"B":3,"a":4,"😀":2,"\uFFFD":1}');
});

test("same keys in a different insertion order hash the same", () => {
  const one = { b: 1, a: { y: [1, { q: 1, p: 2 }], x: "é" }, "😀": true, A: 0 };
  const two = { A: 0, "😀": true, a: { x: "é", y: [1, { p: 2, q: 1 }] }, b: 1 };
  assert.equal(canonical(one), canonical(two));
  assert.equal(sha256(canonical(one)), sha256(canonical(two)));
});

const suffix = "\\System32\\taskkill.exe";

function assertTaskkill(actual, expected) {
  assert.equal(actual, expected);
  assert.ok(actual.endsWith(suffix), `${actual} does not end with ${suffix}`);
  assert.ok(path.win32.isAbsolute(actual), `${actual} is not absolute`);
}

test("a child given no input reads end-of-file at once instead of waiting", async () => {
  const script = "process.stdin.on('end', () => process.stdout.write('eof')); process.stdin.resume();";
  const result = await run(process.execPath, ["-e", script], { timeoutMs: 10000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "eof");
});

test("taskkillPath uses SystemRoot", () => {
  assertTaskkill(taskkillPath({ SystemRoot: "D:\\Win", SYSTEMROOT: "E:\\Other" }), "D:\\Win\\System32\\taskkill.exe");
});

test("taskkillPath falls back to SYSTEMROOT", () => {
  assertTaskkill(taskkillPath({ SYSTEMROOT: "E:\\Other" }), "E:\\Other\\System32\\taskkill.exe");
});

test("taskkillPath falls back to C:\\Windows", () => {
  assertTaskkill(taskkillPath({}), "C:\\Windows\\System32\\taskkill.exe");
});

test("taskkillPath defaults to process.env and is absolute", () => {
  const actual = taskkillPath();
  assert.ok(actual.endsWith(suffix));
  assert.ok(path.win32.isAbsolute(actual));
});
