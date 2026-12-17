import fs from "node:fs";
import path from "node:path";
import { run } from "./util.mjs";

async function git(cwd, args, env) {
  const r = await run("git", args, { cwd, env, timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

/** A throwaway checkout on its own branch. Nothing the builder does can touch the main checkout. */
export async function createWorktree({ repo, runId, baseRef = "HEAD", env }) {
  const baseCommit = await git(repo, ["rev-parse", baseRef], env);
  const dir = path.join(repo, ".nightshift", "wt", runId);
  const branch = `nightshift/${runId}`;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo, ["worktree", "add", "-b", branch, dir, baseCommit], env);
  return { path: dir, branch, baseCommit };
}

/** Stage everything and list what differs from the base commit as {status, path}. */
export async function changedFiles(wt, env) {
  await git(wt.path, ["add", "-A"], env);
  const out = await git(wt.path, ["diff", "--cached", "--name-status", "--no-renames", wt.baseCommit], env);
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [status, ...rest] = line.split("\t");
    return { status, path: rest.join("\t") };
  });
}

export async function diffText(wt, env) {
  return git(wt.path, ["diff", "--cached", "--no-renames", wt.baseCommit], env);
}

export async function commitAll(wt, message, env) {
  await git(wt.path, ["add", "-A"], env);
  await git(wt.path, ["-c", "user.name=nightshift", "-c", "user.email=nightshift@localhost", "commit", "-q", "-m", message], env);
  return git(wt.path, ["rev-parse", "HEAD"], env);
}

/** Remove the checkout and its branch. The commit object stays in the object store until gc. */
export async function discard(repo, wt, env) {
  await run("git", ["worktree", "remove", "--force", wt.path], { cwd: repo, env, timeoutMs: 60_000 });
  await run("git", ["branch", "-D", wt.branch], { cwd: repo, env, timeoutMs: 60_000 });
  await run("git", ["worktree", "prune"], { cwd: repo, env, timeoutMs: 60_000 });
}

/** Remove only the checkout; the branch stays so a human can open a pull request from it. */
export async function keepBranch(repo, wt, env) {
  await run("git", ["worktree", "remove", "--force", wt.path], { cwd: repo, env, timeoutMs: 60_000 });
  await run("git", ["worktree", "prune"], { cwd: repo, env, timeoutMs: 60_000 });
}
