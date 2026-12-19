import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./util.mjs";

const GIT_TIMEOUT_MS = 60_000;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BRANCH_PREFIX = /^nightshift\//;
const isWindows = process.platform === "win32";

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// An empty directory used as core.hooksPath, so no hook (shared .git/hooks, a tracked .husky/, ...) ever runs.
let hooksDir;
function emptyHooksDir() {
  if (hooksDir && fs.existsSync(hooksDir) && fs.readdirSync(hooksDir).length === 0) return hooksDir;
  hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-nohooks-"));
  const created = hooksDir;
  process.once("exit", () => {
    try {
      fs.rmSync(created, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  return hooksDir;
}

// Every git call neutralises hooks and fsmonitor (which untrusted worktree content could configure)
// and turns off C-quoting of paths.
function hardened(args) {
  return [
    "-c", `core.hooksPath=${emptyHooksDir()}`,
    "-c", "core.fsmonitor=false",
    "-c", "core.quotePath=false",
    ...args,
  ];
}

// Runs git in cwd; throws on a non-zero exit, otherwise returns stdout (trimmed unless raw).
async function git(cwd, args, env, { raw = false } = {}) {
  const result = await run("git", hardened(args), { cwd, env, timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()} (exit ${result.code}, timedOut ${result.timedOut === true})`);
  }
  return raw ? result.stdout : result.stdout.trim();
}

// Runs git and returns the raw result, never throwing: for a resource that may already be gone, or a
// caller that words its own failures.
export async function gitQuiet(cwd, args, env, input) {
  return run("git", hardened(args), { cwd, env, input, timeoutMs: GIT_TIMEOUT_MS });
}

function worktreesRoot(repo) {
  return path.resolve(repo, ".nightshift", "wt");
}

// True when target is strictly inside root (case-insensitive on Windows).
function isInside(root, target) {
  const norm = (p) => (isWindows ? p.toLowerCase() : p);
  const rel = path.relative(norm(path.resolve(root)), norm(path.resolve(target)));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function validateRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID.test(runId) || runId.includes("..") || runId.endsWith(".lock")) {
    throw fail("invalid_run_id", `invalid runId: ${JSON.stringify(runId)}`);
  }
}

const STDERR_LIMIT = 300;

// The failure of resolving baseRef. It says how git ended, so a timeout is not mistaken for a bad ref.
export function baseRefError(baseRef, { code, timedOut, stderr }) {
  const what = timedOut ? `could not resolve baseRef ${baseRef}: git timed out` : `baseRef does not name a commit: ${baseRef}`;
  const detail = String(stderr ?? "").slice(0, STDERR_LIMIT);
  return fail("invalid_base_ref", `${what} (exit ${code}, timedOut ${timedOut === true}, stderr: ${detail})`);
}

// Creates a throwaway worktree on a new branch nightshift/<runId> at baseRef.
// Everything is validated before anything is written to disk.
export async function createWorktree({ repo, runId, baseRef = "HEAD", env }) {
  validateRunId(runId);
  const branch = `nightshift/${runId}`;
  const check = await gitQuiet(repo, ["check-ref-format", "--branch", branch], env);
  if (check.code !== 0) throw fail("invalid_run_id", `invalid branch name: ${branch}`);
  const root = worktreesRoot(repo);
  const dirPath = path.join(root, runId);
  if (!isInside(root, dirPath) || path.dirname(path.resolve(dirPath)) !== root) {
    throw fail("invalid_run_id", `worktree path escapes ${root}: ${dirPath}`);
  }
  if (typeof baseRef !== "string" || baseRef === "") {
    throw fail("invalid_base_ref", `invalid baseRef: ${JSON.stringify(baseRef)}`);
  }
  const resolved = await gitQuiet(repo, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], env);
  if (resolved.code !== 0) throw baseRefError(baseRef, resolved);
  const baseCommit = resolved.stdout.trim();
  fs.mkdirSync(root, { recursive: true });
  await git(repo, ["worktree", "add", "-b", branch, dirPath, baseCommit], env);
  return { path: dirPath, branch, baseCommit };
}

// Stages everything and lists the differences from the base commit as {status, path, mode}.
// mode is the staged index mode ("100644", "100755", "120000" symlink, "160000" gitlink, "000000" deleted).
export async function changedFiles(wt, env) {
  await git(wt.path, ["add", "-A"], env);
  const listing = await git(
    wt.path,
    ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-ext-diff", wt.baseCommit, "--"],
    env,
    { raw: true },
  );
  const fields = listing.split("\0");
  const files = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i];
    const file = fields[i + 1];
    if (!meta.startsWith(":")) throw new Error(`unexpected git diff --raw output: ${JSON.stringify(meta)}`);
    // ":<srcmode> <dstmode> <srcsha> <dstsha> <status>"
    const parts = meta.slice(1).split(" ");
    files.push({ status: parts[4], path: file, mode: parts[1] });
  }
  return files;
}

// Unified diff of staged changes against the base commit; expects changedFiles to have staged them.
export async function diffText(wt, env) {
  return git(wt.path, ["diff", "--cached", "--no-renames", "--no-ext-diff", wt.baseCommit, "--"], env);
}

// Larger than any diff that is kept, so the size reported for an oversized one is still meaningful.
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

// The diff from the base commit to `commit`: its text, its NUL separated --numstat listing, and whether
// either one filled the collection cap and so may be cut short.
export async function commitDiff(wt, commit, env, { run: exec = run, maxBytes = MAX_DIFF_BYTES } = {}) {
  const read = async (extra) => {
    const args = ["diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", ...extra, `${wt.baseCommit}..${commit}`, "--"];
    const result = await exec("git", hardened(args), { cwd: wt.path, env, timeoutMs: GIT_TIMEOUT_MS, maxBytes });
    if (result.code !== 0) {
      const error = new Error(`git diff failed: ${result.stderr.trim()} (exit ${result.code}, timedOut ${result.timedOut === true})`);
      if (result.timedOut === true) error.code = "ETIMEDOUT";
      throw error;
    }
    return result.stdout;
  };
  const text = await read([]);
  const numstat = await read(["--numstat", "-z"]);
  const truncated = [text, numstat].some((out) => Buffer.byteLength(out, "utf8") >= maxBytes);
  return { text, numstat, truncated };
}

// Stages everything, commits with the nightshift identity, and returns the new HEAD sha.
export async function commitAll(wt, message, env) {
  await git(wt.path, ["add", "-A"], env);
  await git(
    wt.path,
    ["-c", "user.name=nightshift", "-c", "user.email=nightshift@localhost", "commit", "-q", "--no-verify", "-m", message],
    env,
  );
  return git(wt.path, ["rev-parse", "HEAD"], env);
}

// Refuses anything that is not a nightshift branch with a checkout under .nightshift/wt/.
function assertOwned(repo, wt) {
  if (typeof wt?.branch !== "string" || !BRANCH_PREFIX.test(wt.branch)) {
    throw fail("refused", `refusing to touch branch ${JSON.stringify(wt?.branch)}: not a nightshift/ branch`);
  }
  if (typeof wt.path !== "string" || !isInside(worktreesRoot(repo), wt.path)) {
    throw fail("refused", `refusing to touch ${JSON.stringify(wt.path)}: outside ${worktreesRoot(repo)}`);
  }
}

// Removes the checkout directory whether or not git still knows it as a worktree.
async function removeCheckout(repo, wt, env) {
  await gitQuiet(repo, ["worktree", "remove", "--force", "--force", wt.path], env);
  try {
    fs.rmSync(wt.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // verified below
  }
  await gitQuiet(repo, ["worktree", "prune"], env);
  return !fs.existsSync(wt.path);
}

async function branchExists(repo, branch, env) {
  const listed = await gitQuiet(repo, ["branch", "--list", branch], env);
  return listed.code === 0 && listed.stdout.trim() !== "";
}

// Removes the checkout and its branch. Returns {removed, branchDeleted} as observed afterwards.
// Throws only when refusing a branch or path it does not own; never for already-gone resources.
export async function discard(repo, wt, env) {
  assertOwned(repo, wt);
  const removed = await removeCheckout(repo, wt, env);
  await gitQuiet(repo, ["branch", "-D", wt.branch], env);
  const branchDeleted = !(await branchExists(repo, wt.branch, env));
  return { removed, branchDeleted };
}

// Removes only the checkout; the branch stays for review. Returns {removed}.
// Throws only when refusing a branch or path it does not own.
export async function keepBranch(repo, wt, env) {
  assertOwned(repo, wt);
  const removed = await removeCheckout(repo, wt, env);
  return { removed };
}
