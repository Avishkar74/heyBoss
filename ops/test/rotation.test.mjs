import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRotationChore } from "../chores/rotation/index.mjs";
import { chores as registry } from "../chores/index.mjs";
import { validateChore, validateCandidate } from "../harness/chore.mjs";

const ORDER = ["one", "two", "three", "four"];

function fake(name, seen) {
  return {
    name,
    async detect() {
      return [{ id: `${name}-id`, key: `${name}-key`, family: name, title: `Fix ${name}`, data: { file: `${name}.txt`, list: [1, 2] } }];
    },
    prompt: (c) => (seen.push(["prompt", c]), `prompt of ${name}`),
    allowedPaths: (c) => [c.data.file],
    async check(ctx) {
      seen.push(["check", ctx.candidate]);
      return [{ name: `${name}-check`, ok: true, detail: ctx.extra }];
    },
  };
}

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-"));
  const seen = [];
  const notes = [];
  const make = () => createRotationChore({ chores: Object.fromEntries(ORDER.map((n) => [n, fake(n, seen)])), order: ORDER });
  const detect = (chore = make()) => chore.detect({ repo, note: (t) => notes.push(t) });
  return { repo, seen, notes, make, detect };
}

test("four calls take the chores in order, the fifth starts again, and a restart keeps the place", async () => {
  const { notes, detect } = setup();
  const titles = [];
  for (let i = 0; i < 5; i += 1) titles.push((await detect())[0].title); // a new chore object each time
  assert.deepEqual(titles, ["one: Fix one", "two: Fix two", "three: Fix three", "four: Fix four", "one: Fix one"]);
  assert.equal(notes.length, 5);
  assert.equal(notes[0], "night-shift ran one this cycle; two comes next");
  assert.equal(notes[3], "night-shift ran four this cycle; one comes next");
});

test("prompt, paths and check go to the chore that made the candidate, with its own data", async () => {
  const { seen, make, detect } = setup();
  const chore = make();
  await detect(chore);
  const candidate = JSON.parse(JSON.stringify((await detect(chore))[0])); // as the run record keeps it
  assert.deepEqual(validateCandidate(candidate), []);
  assert.equal(chore.prompt(candidate), "prompt of two");
  assert.deepEqual(chore.allowedPaths(candidate), ["two.txt"]);
  assert.deepEqual(chore.unprotect(candidate), []);
  assert.equal(chore.baseRef(candidate), undefined);
  assert.deepEqual(await chore.check({ candidate, extra: "passed through" }), [{ name: "two-check", ok: true, detail: "passed through" }]);
  for (const [, given] of seen) {
    assert.equal(given.title, "Fix two");
    assert.deepEqual(given.data, { file: "two.txt", list: [1, 2] });
  }
  assert.deepEqual(await chore.finalize({ candidate }), { ok: true });
});

test("a key already accepted by any chore is held back, not built again", async () => {
  const { repo, detect } = setup();
  fs.mkdirSync(path.join(repo, "runs"));
  const line = JSON.stringify({ chore: "one", decision: "accept", candidate: { key: "one-key" } });
  fs.writeFileSync(path.join(repo, "runs", "attestations.jsonl"), `${line}\n`);
  assert.equal((await detect())[0].hold, "already accepted in an earlier run, awaiting review");
  assert.equal((await detect())[0].hold, undefined);
});

test("the registry offers night-shift beside the four chores", () => {
  const chore = registry["night-shift"]();
  assert.deepEqual(validateChore(chore), []);
  assert.equal(chore.name, "night-shift");
  assert.equal(Object.keys(registry).length, 5);
});
