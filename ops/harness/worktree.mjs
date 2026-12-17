import fs from "node:fs";
import path from "node:path";
import { run } from "./util.mjs";

const GIT_TIMEOUT_MS = 60_000;

// Runs git in cwd; throws on a non-zero exit, otherwise returns trimmed stdout.
async function git(cwd, args, env) {
  const result = await run("git", args, { cwd, env, timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout.trim();
}

// Runs git and ignores the outcome; used where the resource may already be gone.
async function gitQuiet(cwd, args, env) {
  await run("git", args, { cwd, env, timeoutMs: GIT_TIMEOUT_MS });
}

// Creates a throwaway worktree on a new branch nightshift/<runId> at baseRef.
export async function createWorktree({ repo, runId, baseRef = "HEAD", env }) {
  const baseCommit = await git(repo, ["rev-parse", baseRef], env);
  const dirPath = path.join(repo, ".nightshift", "wt", runId);
  const branch = `nightshift/${runId}`;
  fs.mkdirSync(path.dirname(dirPath), { recursive: true });
  await git(repo, ["worktree", "add", "-b", branch, dirPath, baseCommit], env);
  return { path: dirPath, branch, baseCommit };
}

// Stages everything and lists the differences from the base commit as {status, path}.
export async function changedFiles(wt, env) {
  await git(wt.path, ["add", "-A"], env);
  const listing = await git(
    wt.path,
    ["diff", "--cached", "--name-status", "--no-renames", wt.baseCommit],
    env,
  );
  return listing
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split("\t");
      return { status, path: rest.join("\t") };
    });
}

// Unified diff of staged changes against the base commit; expects changedFiles to have staged them.
export async function diffText(wt, env) {
  return git(wt.path, ["diff", "--cached", "--no-renames", wt.baseCommit], env);
}

// Stages everything, commits with the nightshift identity, and returns the new HEAD sha.
export async function commitAll(wt, message, env) {
  await git(wt.path, ["add", "-A"], env);
  await git(
    wt.path,
    ["-c", "user.name=nightshift", "-c", "user.email=nightshift@localhost", "commit", "-q", "-m", message],
    env,
  );
  return git(wt.path, ["rev-parse", "HEAD"], env);
}

// Removes the checkout and its branch. Never throws if either is already gone.
export async function discard(repo, wt, env) {
  await gitQuiet(repo, ["worktree", "remove", "--force", wt.path], env);
  await gitQuiet(repo, ["branch", "-D", wt.branch], env);
  await gitQuiet(repo, ["worktree", "prune"], env);
}

// Removes only the checkout; the branch stays for review. Never throws.
export async function keepBranch(repo, wt, env) {
  await gitQuiet(repo, ["worktree", "remove", "--force", wt.path], env);
  await gitQuiet(repo, ["worktree", "prune"], env);
}
