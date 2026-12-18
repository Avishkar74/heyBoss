import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorktree, changedFiles, commitAll, discard, keepBranch } from "../harness/worktree.mjs";
import { gitOk } from "./helpers.mjs";

async function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wt-repo-"));
  const g = (...a) => gitOk(repo, a);
  await g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  await g("add", "-A");
  await g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return repo;
}

test("changes in the worktree are listed and never touch the main checkout", async () => {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "r1" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "two\n");
  fs.writeFileSync(path.join(wt.path, "b.txt"), "new\n");
  const files = await changedFiles(wt);
  assert.deepEqual(files.map((f) => `${f.status}:${f.path}`).sort(), ["A:b.txt", "M:a.txt"]);
  assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n");
  await discard(repo, wt);
});

test("a failing git call reports its exit code and whether it timed out", async () => {
  const missing = path.join(os.tmpdir(), `wt-missing-${process.pid}-${Date.now()}`);
  await assert.rejects(changedFiles({ path: missing, baseCommit: "HEAD" }), /^Error: git add -A failed: .*\(exit -1, timedOut false\)$/s);
});

test("discard removes the checkout and the branch cleanly", async () => {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "r2" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "x\n");
  await commitAll(wt, "change");
  await discard(repo, wt);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(await gitOk(repo, ["branch", "--list", "nightshift/*"]), "");
  assert.equal(await gitOk(repo, ["status", "--porcelain"]), "");
});

test("keepBranch removes the checkout but leaves the branch for review", async () => {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "r3" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "x\n");
  await commitAll(wt, "change");
  await keepBranch(repo, wt);
  assert.equal(fs.existsSync(wt.path), false);
  assert.match(await gitOk(repo, ["branch", "--list", "nightshift/*"]), /nightshift\/r3/);
});
