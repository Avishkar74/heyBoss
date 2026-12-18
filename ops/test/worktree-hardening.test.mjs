import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";
import { createWorktree, changedFiles, commitAll, discard } from "../harness/worktree.mjs";

async function makeRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wt-hard-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const g = (...a) => run("git", a, { cwd: repo });
  await g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  await g("add", "-A");
  await g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return { repo, g };
}

test("a traversal runId is rejected and no directory is created", async (t) => {
  const { repo } = await makeRepo(t);
  for (const runId of ["../../x", "..", "a..b", "x/../../y", "-x", "x.lock", "", "a b"]) {
    await assert.rejects(createWorktree({ repo, runId }), { code: "invalid_run_id" }, runId);
  }
  assert.equal(fs.existsSync(path.join(repo, ".nightshift")), false);
  assert.equal(fs.existsSync(path.resolve(repo, "..", "x")), false);
});

test("a bad base ref is rejected before anything is created", async (t) => {
  const { repo } = await makeRepo(t);
  for (const baseRef of ["no-such-ref", "--output=evil", "HEAD~5"]) {
    await assert.rejects(createWorktree({ repo, runId: "b1", baseRef }), { code: "invalid_base_ref" }, baseRef);
  }
  assert.equal(fs.existsSync(path.join(repo, ".nightshift")), false);
  assert.equal(fs.existsSync(path.join(repo, "evil")), false);
  const branches = await run("git", ["branch", "--list", "nightshift/*"], { cwd: repo });
  assert.equal(branches.stdout.trim(), "");
});

test("a pre-commit hook does not run on commitAll", async (t) => {
  const { repo, g } = await makeRepo(t);
  const marker = path.join(repo, "hook-ran").replace(/\\/g, "/");
  const hooks = path.join(repo, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of ["pre-commit", "commit-msg", "post-commit", "post-checkout"]) {
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  }
  // Control: a plain git commit runs the hook. Some sandboxes block hook execution; then the control is only
  // reported, and the commitAll assertions below still hold.
  const control = await g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
  if (fs.existsSync(marker)) {
    assert.notEqual(control.code, 0, "the control commit should be blocked by the hook");
    fs.rmSync(marker);
  } else {
    t.diagnostic("control: hooks do not execute in this environment; the no-hook check is weaker here");
  }

  const wt = await createWorktree({ repo, runId: "h1" });
  fs.writeFileSync(path.join(wt.path, "a.txt"), "two\n");
  const sha = await commitAll(wt, "change");
  assert.match(sha, /^[0-9a-f]{40,64}$/);
  assert.equal(fs.existsSync(marker), false, "no hook may run");
  await discard(repo, wt);
});

test("a symlink is reported with mode 120000", async (t) => {
  const { repo } = await makeRepo(t);
  const wt = await createWorktree({ repo, runId: "s1" });
  const link = path.join(wt.path, "link");
  let viaFs = true;
  try {
    fs.symlinkSync("a.txt", link);
  } catch {
    viaFs = false;
  }
  if (!viaFs) {
    // No symlink privilege (Windows): stage a symlink blob directly, as a checkout with core.symlinks=false would.
    fs.writeFileSync(link, "a.txt");
    const g = (...a) => run("git", a, { cwd: wt.path });
    const blob = (await g("hash-object", "-w", "link")).stdout.trim();
    await g("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    await g("config", "core.symlinks", "false");
  }
  const files = await changedFiles(wt);
  const entry = files.find((f) => f.path === "link");
  assert.deepEqual(entry, { status: "A", path: "link", mode: "120000" });
  assert.equal(files.find((f) => f.path === "a.txt"), undefined);
  await discard(repo, wt);
});

test("paths with spaces and non-ASCII are returned unquoted", async (t) => {
  const { repo } = await makeRepo(t);
  const wt = await createWorktree({ repo, runId: "u1" });
  const dir = "dir with space";
  const name = "été ü\u00e9.txt";
  fs.mkdirSync(path.join(wt.path, dir));
  fs.writeFileSync(path.join(wt.path, dir, name), "x\n");
  fs.rmSync(path.join(wt.path, "a.txt"));
  const files = await changedFiles(wt);
  const sorted = files.map((f) => `${f.status}|${f.mode}|${f.path.normalize("NFC")}`).sort();
  assert.deepEqual(sorted, ["A|100644|" + `${dir}/${name}`.normalize("NFC"), "D|000000|a.txt"]);
  await discard(repo, wt);
});

test("discard removes a leftover directory that is not a registered worktree", async (t) => {
  const { repo } = await makeRepo(t);
  const leftover = path.join(repo, ".nightshift", "wt", "l1");
  fs.mkdirSync(path.join(leftover, "sub"), { recursive: true });
  fs.writeFileSync(path.join(leftover, "sub", "f.txt"), "junk\n");
  const result = await discard(repo, { path: leftover, branch: "nightshift/l1" });
  assert.deepEqual(result, { removed: true, branchDeleted: true });
  assert.equal(fs.existsSync(leftover), false);
  const wt = await createWorktree({ repo, runId: "l1" });
  assert.ok(fs.existsSync(wt.path));
  assert.deepEqual(await discard(repo, wt), { removed: true, branchDeleted: true });
  assert.deepEqual(await discard(repo, wt), { removed: true, branchDeleted: true }, "already gone is not an error");
});

test("discard refuses branch main and paths outside .nightshift/wt", async (t) => {
  const { repo } = await makeRepo(t);
  const inside = path.join(repo, ".nightshift", "wt", "m1");
  await assert.rejects(discard(repo, { path: inside, branch: "main" }), { code: "refused" });
  await assert.rejects(discard(repo, { path: repo, branch: "nightshift/m1" }), { code: "refused" });
  await assert.rejects(
    discard(repo, { path: path.join(repo, ".nightshift", "wt", "..", "..", "src"), branch: "nightshift/m1" }),
    { code: "refused" },
  );
  const branches = await run("git", ["branch", "--list", "main"], { cwd: repo });
  assert.match(branches.stdout, /main/);
  assert.ok(fs.existsSync(path.join(repo, "a.txt")));
});
