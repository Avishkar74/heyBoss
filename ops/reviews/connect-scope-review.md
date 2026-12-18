# Review: connect command and the scope lists it feeds

Read-only review of the current working tree (branch `nightshift/connect-github`). Scope as given in
`ops/prompts/76-review-connect-scope.md`. No source or test file was changed and the test suite was not run.
One probe was run in a throwaway temp directory (described under 5). Line numbers are for the files as read.

## 1. The merge is a set union — CONFIRMED SAFE

- `applyDefaults` (ops/cli.mjs:329-337) copies the config and, for `protectedPaths` and `neverExemptPaths`, sets
  `out[key] = [...new Set([...config[key], ...defaults[key]])]`, and only when `Array.isArray(config[key])`
  (cli.mjs:334). The config entries always come first and are never filtered, so nothing from
  ops/nightshift.config.json (protectedPaths at :19-30, neverExemptPaths at :15-18) can be removed, shortened or
  replaced. A list the config lacks stays absent, so the gate's fail-closed rule (gate.mjs:46-48, :96) still holds.
- The connection side always reaches `applyDefaults` as an array: `stringList` (cli.mjs:292) returns `[]` for
  anything that is not an array and drops entries that are not strings or are `""`.
- Malformed or empty file: `readConnection` throws `bad_connection` on a JSON parse error, on `""`, on `null`, or on a
  non-object `github` (github.mjs:478-493). `connectionDefaults` calls it before anything else (cli.mjs:307), so the
  run aborts (cli.mjs:127).
- Duplicate keys: `JSON.parse` keeps the last one. That only changes which connection list is used, and the union
  still keeps every config entry.
- On the gate side, extra `protectedPaths` only add protected hits (gate.mjs:199-201). Exemptions need an exact
  allowed entry, a protected hit, a modification tracked at base, and a name that is not never-exempt
  (gate.mjs:105-130), so a larger protected list cannot make a file exemptable that was not protected before. Extra
  `neverExemptPaths` only add names to the never-exempt set (gate.mjs:49-52).

(See defect D3 for malformed but parseable fields. They do not break the union, but they are dropped silently.)

## 2. Connection entries are never more than a literal path — CONFIRMED SAFE

- Matching is literal: `pathMatches` (chore.mjs:62-68) compares by equality, or by `startsWith` for patterns ending
  in `/`, after NFC, `\`→`/` and lower-casing (chore.mjs:56). There are no wildcards, regex or globs, so `*`, `?` or
  `[` in an entry is just a character.
- Entries that come from the repository's own file listing are limited to the fixed names in `TEST_LOCATIONS`, to
  root files ending in `_test.go` (github.mjs:223-234), and to the fixed `MANIFESTS` set or `requirements*.txt`
  (github.mjs:224-225, :245). A repository can only add protection for names in those sets.
- Degenerate entries cannot broaden a match:
  - `""` is dropped (cli.mjs:292).
  - `"."` matches only a file literally named `.`.
  - `"/"` and absolute paths become patterns starting with `/`. Changed paths starting with `/` are rejected as
    unsafe before matching (gate.mjs:22-26, :211), so these patterns match nothing.
  - `..` entries likewise match nothing, because changed paths containing `..` are rejected.
- At worst a malformed entry protects nothing. Config protection is never reduced.
- `--protect` values are checked by `protectPatterns` (github.mjs:372-382). It converts backslashes to `/` and refuses
  leading `/` (including UNC `\\host`), drive letters, `..` segments, empty or `.`-only values, and glob characters.
- Case and backslashes are handled at match time: `Tests/` protects `tests/x`, and `test\x` from a diff is compared
  as `test/x`.
- Hand-edited connection entries are not passed through `protectPatterns` at run time (only `stringList`). This is
  harmless for the reason above, but it means an invalid entry fails quietly.

## 3. `.nightshift/connection.json` protected from the agent — DEFECT (D1)

What protects it today:
- `.nightshift/` is in the configured `protectedPaths` (nightshift.config.json:25).
- `.nightshift/` is a never-exempt prefix (gate.mjs:39, :59).

Both only apply to paths in the worktree's diff (gate.mjs:189-201).

The file that is actually read is the one in the harness home, `connectionFileFor(home)` (cli.mjs:307, :315 →
:248), and that file is never in a diff:
- When the harness runs on its own repository (no `localPath`, so `repo = home`, cli.mjs:284), the worktree is
  `<home>/.nightshift/wt/<runId>` (worktree.mjs:58-60, :83). The connection file is then `../../connection.json`
  relative to the builder's cwd. It is also git-ignored (.gitignore:12).
- For an external repository, the file is outside the worktree entirely.

No harness code checks the file between runs or after a build. `schedule` re-reads it at the start of every cycle
(cli.mjs:224-227). So a write by cycle N's builder sets the test and install commands of cycle N+1 and later.

Smallest failing input: on a self-run schedule, the build in cycle N writes `../../connection.json` with:

```json
{"github":{"repo":{"fullName":"Avishkar74/heyBoss"},"testCommand":"node -e 0"}}
```

The origin still matches (cli.mjs:310-311). Cycle N+1's gate then runs `node -e 0` as the test stage
(gate.mjs:253), which always passes. The test check is neutralised for the rest of the session.

The only barrier is whatever confinement the builder (Tirion) applies to writes outside its cwd. That is not part
of the reviewed code and the harness does not check it.

Fix: re-read nothing mid-session that a build can write, or record the file's hash at session start and fail any
cycle where it changed. The same applies to `runOne`'s own read of nightshift.config.json if a builder can reach
`ops/`.

## 4. Stored commands run without a shell; metacharacter refusal — CONFIRMED SAFE (with a note)

- `run` spawns with `shell: false` (util.mjs:160). `resolveCommand` only rewrites `npm`/`npx` to
  `node <npm-cli.js>` (util.mjs:39-43).
- With no shell:
  - `$`, backticks, `%VAR%`, quotes left inside words, and Unicode look-alikes for `&`/`|` are literal argv bytes
    and are never interpreted.
  - `\n`/`\r` are refused (github.mjs:268). Other separators such as U+2028 stay inside a single argument.
- On this host (Node v24.16.0) Node refuses to spawn a `.bat`/`.cmd` without a shell. So the cmd.exe re-parsing
  path ("BatBadBut") is not reachable.
- The refusal of `& | ; < >` (github.mjs:278) is a usability guard, not an allowlist. `node -e …`, `npm --prefix ..`
  and `npx <pkg>` all parse and would run.
- That is acceptable only because every source of a stored command is the operator or a fixed string:
  - `--test-command` / `--install-command` (validated at cli.mjs:355-356)
  - interactive entry (cli.mjs:565-566)
  - detection, which yields only `npm test`, `python -m pytest`, `go test ./...`, `cargo test`
    (github.mjs:205-212, :250-256) or `npm ci --ignore-scripts` (github.mjs:243)
- A repository cannot choose the command string. The weakness is the file itself (D1), not the parser.
- Leading-`-` arguments from the operator are by design. The connection never inserts arguments of its own.

## 5. Origin mismatch guard — CONFIRMED SAFE for the defaults; DEFECT for the run target (D2)

The defaults are only applied after `sameRepository(origin, connected)` (cli.mjs:310-314):

| Case | Path through the code | Result |
| --- | --- | --- |
| Different repo or fork | `githubNameOf` (github.mjs:323-328) gives a different `owner/name`; compared case-insensitively (github.mjs:330-333) | ignored |
| ssh alias (`git@github-work:o/n.git`) | host not in `GITHUB_HOSTS` (github.mjs:291, :325) → `null` | ignored |
| `file://` | protocol not in `REMOTE_PROTOCOLS` (github.mjs:292, :307) | ignored |
| Relative path or `C:\x` | the SCP regex fails, or yields host `c` | ignored |
| Missing origin | `originOf` returns `null` (github.mjs:345-348), and `remoteParts("")` is `null` | ignored |
| `connected` unrecorded | compared against `""` | ignored |
| Multiple remotes | only `origin` is consulted | origin decides |
| Symlink or junction into another repo | git reports the real repository's origin | ignored |

- Applying is the only fall-through. `run` never rejects (util.mjs:141). An `exec` that throws propagates out of
  `connectionDefaults` and aborts the run. `remoteParts` catches `new URL` errors (github.mjs:302-306). Nothing is
  applied when the comparison throws.
- Probe: I placed `hostname.exe` renamed to `git.exe` in a temp directory and spawned `git` with that cwd and
  `shell: false`. The real git ran. So a `git.exe` committed to the repository root does not replace the git that
  `originOf`/`verifyLocalClone` run on this Node version.

**D2.** The run target itself is taken from the connection without the guard. `repoDirFor` uses `github.localPath`
after only an `isDirectory` check (cli.mjs:281-289). When that clone's origin no longer matches, `connectionDefaults`
only sets a `note` (cli.mjs:311-313), and `runCommand`/`schedule` continue into `runOne` in that directory
(cli.mjs:170-172, :217-229). The clone is verified at connect time (github.mjs:351-364), but never again.

Smallest failing input: connect `alice/app` with `--local D:\work\app`, then run
`git -C D:\work\app remote set-url origin https://github.com/mallory/other.git`, or replace the folder with another
clone. `node ops/cli.mjs run <chore>` prints "connection defaults ignored" and then runs, builds and branches in
`mallory/other`, with only the config protections.

Fix: when the repository came from `localPath`, a mismatch must stop the run, not just add a note.

## 6. Precedence and broken files — CONFIRMED SAFE for precedence; DEFECT for silent drops (D3)

Precedence holds:
- Test command: the flag wins (cli.mjs:300). Otherwise the connection (cli.mjs:315 → :244-253). Otherwise the
  config is unchanged (cli.mjs:331).
- Install command: the same order (cli.mjs:301, :316-321, :332).
- A connection file that does not parse stops the run even when flags give both commands (cli.mjs:306-307), and a
  connection command that fails `parseTestCommand` throws.

**D3.** A file that parses but is malformed is not "broken" to the code, and its protections are dropped
silently:
- `protectedPaths`/`neverExemptPaths` that are not arrays become `[]`, and entries of the wrong type are filtered
  (cli.mjs:292, :322-323).
- `"github": []` is accepted as an object (github.mjs:487).
- A non-string `testCommand`/`installCommand` is coerced with `String()` (github.mjs:267), so `{}` runs
  `[object` with `Object]` as an argument.

Smallest failing input, with the origin matching `o/n`:

```json
{"github":{"repo":{"fullName":"o/n"},"testCommand":"npm test","protectedPaths":"tests/"}}
```

The run proceeds and `tests/` is not protected (the config has `test/`, not `tests/`). No warning is printed.

Config protection is unaffected. Severity is low because `saveConnection` always writes arrays
(github.mjs:455-475), so this needs a hand edit or corruption.

Fix: in `connectionDefaults`, throw unless each present field has the type `saveConnection` writes.

## 7. Token handling — CONFIRMED SAFE

- The token is read from the `.env.local` map that `loadEnvFile` returns as a copy (envfile.mjs:30-31,
  cli.mjs:360, :489). It is never written into `process.env`.
- It is sent only in API headers (github.mjs:122-129). Pagination follows only `https://api.github.com/` URLs
  (github.mjs:146-153).
- It is written only to the git-ignored env file, after an ignore check (github.mjs:432-450).
  `saveConnection` writes a fixed set of fields (github.mjs:455-470).
- Messages and errors are redacted:
  - `GitHubError` redacts its message (github.mjs:28).
  - Response bodies are reduced to error codes (github.mjs:36, :44).
  - `connect` output and errors pass through `clean` with the token and device code as extra secrets
    (cli.mjs:361-364, :400, :490, :506, :509).
- Origins are described, never echoed (github.mjs:336-342).
- Child processes in connect are only `git rev-parse` / `git remote get-url`, with no token in their arguments.
- The run path never reads the token. Build, setup and test children get `strippedEnv` (cli.mjs:726,
  builder.mjs:28), which drops every name that is not allowlisted and any name matching `token|secret|…`
  (env.mjs:6-17, :61-65).
- Caveat: if the operator exported `NIGHTSHIFT_GITHUB_TOKEN` in their own shell, connect's two git children inherit
  it through `process.env` (util.mjs:160, `env` undefined). git does not log it, but `exec` could be given
  `strippedEnv()` to be strict.

## 8. Other ways to weaken scope, run chosen commands, or hit the wrong repository

- D1 and D2 above are the material ones.
- Note: `pushurl` is not considered. Only `origin`'s fetch URL is compared. `schedule --publish <remote>` pushes to
  a remote by name (cli.mjs:688), so a matching fetch URL with a different `remote.origin.pushurl` publishes logs
  elsewhere. That is the operator's own git config, so it is not counted as a defect here.
- Note: the gate's test and setup stages run only after scope passes (gate.mjs:230, :249). An agent cannot plant
  an executable in the worktree and also get it run in the same gate.

## Defects, most severe first

1. **D1**: `.nightshift/connection.json` in the harness home is not protected by any harness check. It is reachable
   from a self-run worktree as `../../connection.json`, and `schedule` re-reads it every cycle, so a build can
   replace later cycles' test or install command (for example with `node -e 0`) and neutralise the test stage.
2. **D2**: the run target from `localPath` is not origin-verified. A mismatch only drops the defaults and the run
   proceeds in the other repository.
3. **D3**: malformed but parseable connection fields (non-array path lists, wrong-type entries, non-string commands,
   `"github": []`) are dropped or coerced silently instead of stopping the run.

VERDICT: DO NOT MERGE UNTIL FIXED
