Create the file ops/harness/worktree.mjs. Touch no other file.
Node 24 ES module. Import { run } from "./util.mjs" (already exists; it never rejects, it resolves { code, stdout, stderr }).
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/worktree.mjs

Throwaway git worktrees. Use an internal helper git(cwd, args, env) that runs `git` through run(), 60s timeout, and throws Error(`git ${args} failed: ${stderr or stdout}`) on a non-zero exit, else returns trimmed stdout.

Exports (all async, `env` optional and passed through):
- createWorktree({ repo, runId, baseRef = "HEAD", env }): resolve baseRef to a commit; create directory <repo>/.nightshift/wt/<runId> (parent dirs created) as a new git worktree on a new branch `nightshift/<runId>` at that commit. Return { path, branch, baseCommit }.
- changedFiles(wt, env): in wt.path run `git add -A` then `git diff --cached --name-status --no-renames <wt.baseCommit>`; return [{ status, path }] (status is the first tab-separated field, path the rest).
- diffText(wt, env): the output of `git diff --cached --no-renames <wt.baseCommit>` (the files are already staged by changedFiles; do not stage here).
- commitAll(wt, message, env): `git add -A`, then commit with `-c user.name=nightshift -c user.email=nightshift@localhost commit -q -m <message>`; return the new HEAD sha.
- discard(repo, wt, env): remove the worktree (`git worktree remove --force`), delete its branch (`git branch -D`), then `git worktree prune`. These must not throw if something is already gone (use run() and ignore the exit codes).
- keepBranch(repo, wt, env): remove only the checkout (force) and prune; the branch stays. Must not throw.
