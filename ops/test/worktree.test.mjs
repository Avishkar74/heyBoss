import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";
import { createWorktree, changedFiles, commitAll, discard, keepBranch } from "../harness/worktree.mjs";

async function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wt-repo-"));
  const g = (...a) => run("git", a, { cwd: repo });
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

test("discard removes the checkout and the branch cleanly", async () => {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "r2" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "x\n");
  await commitAll(wt, "change");
  await discard(repo, wt);
  assert.equal(fs.existsSync(wt.path), false);
  const branches = await run("git", ["branch", "--list", "nightshift/*"], { cwd: repo });
  assert.equal(branches.stdout.trim(), "");
  const status = await run("git", ["status", "--porcelain"], { cwd: repo });
  assert.equal(status.stdout.trim(), "");
});

test("keepBranch removes the checkout but leaves the branch for review", async () => {
  const repo = await makeRepo();
  const wt = await createWorktree({ repo, runId: "r3" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "x\n");
  await commitAll(wt, "change");
  await keepBranch(repo, wt);
  assert.equal(fs.existsSync(wt.path), false);
  const branches = await run("git", ["branch", "--list", "nightshift/*"], { cwd: repo });
  assert.match(branches.stdout, /nightshift\/r3/);
});
