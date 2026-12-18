This is a READ-ONLY review. Change no source or test file. The only file you may create is ops/reviews/connect-scope-review.md. Do not run tests.

Scope: read the current code for these pieces only and judge them against the questions below: in ops/cli.mjs the connect command, the connection-file reading, the origin mismatch guard, and where the connection's `protectedPaths`, `neverExemptPaths`, test command, install command and `localPath` are merged into the run configuration; in ops/connect/github.mjs the origin parsing/comparison, repository inspection, `--protect` validation and the connection-file writer. Read ops/harness/chore.mjs `pathMatches` and the scope check in ops/harness/gate.mjs to see how the merged lists are consumed. Do not review anything else.

Why: the gate's scope check decides which paths the agent may not edit. The connect command now ADDS paths detected from a user's GitHub repository to those lists. The base rule is that the merged lists may only ever grow relative to ops/nightshift.config.json; the connection must never remove or relax a protection, and must never cause a run against the wrong repository.

Answer each explicitly, CONFIRMED SAFE or DEFECT, with file:line evidence:
1. The merge is a set union: no code path in the connection handling can remove, shorten or replace an entry from ops/nightshift.config.json, including when the connection file is malformed, empty, has duplicate keys, has non-array values, or entries of the wrong type.
2. Entries from the connection file (which an attacker-controlled repository's file listing influenced) cannot be interpreted as something broader than a path: no wildcard/regex/glob injection, no absolute paths, no `..`, no empty string or "." or "/" that would match everything or nothing, and what happens with case differences and backslashes on Windows.
3. `.nightshift/connection.json` itself is protected from edits by the agent (it is read at run time and can set the test and install commands the gate executes). Show the protection or report the gap.
4. The stored test and install commands are executed without a shell and the metacharacter refusal cannot be bypassed (quotes, newlines, `$`, backticks, `%VAR%`, unicode lookalikes for `&`/`|`, leading `-` args that turn an executable into something else such as `npm --prefix`, `node -e`).
5. The origin mismatch guard: show that a different repository, a fork, an ssh alias, a `file://` or relative origin, a missing `origin`, multiple remotes, or a path that is a symlink into another repository all end in the connection defaults being IGNORED (never applied), and that nothing is applied by default when the comparison throws.
6. Precedence: explicit flags beat the connection file beats nightshift.config.json, and a broken connection file stops the run rather than silently dropping its protected paths.
7. The token never reaches a child-process argument, an environment passed to the build step, a log, an error message, an attestation or a run record on any path through connect.
8. Anything else in these pieces that lets a run weaken the scope check, execute attacker-chosen commands, or run against the wrong repository.

For each DEFECT give the smallest concrete failing input. End the file with one line: `VERDICT: SAFE TO MERGE` or `VERDICT: DO NOT MERGE UNTIL FIXED`, and list defects in order of severity.
