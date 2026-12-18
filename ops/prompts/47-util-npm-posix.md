Edit only ops/harness/util.mjs and add ops/test/util-resolve.test.mjs. Do not run the full suite; you may run `node --test ops/test/util-resolve.test.mjs`.

Defect found on the Linux CI runner: `resolveCommand` in util.mjs rewrites `npm` and `npx` to `node <execPath dir>/node_modules/npm/bin/<cmd>-cli.js`. That is the Windows layout. On Linux the file is under `<prefix>/lib/node_modules/npm/...`, so the rewrite points at a path that does not exist ("Cannot find module '/opt/hostedtoolcache/node/24.24.0/x64/bin/node_modules/npm/bin/npm-cli.js'") and every real npm call made through run() fails.

Fix: export `resolveCommand(cmd, args, { platform = process.platform, execPath = process.execPath, exists = fs.existsSync } = {})`. The rewrite applies ONLY when platform is "win32" AND the cli script exists at that path; in every other case (POSIX, or the script missing) it returns { cmd, args } unchanged so the OS resolves npm from PATH. run() keeps calling it with the defaults. Nothing else changes.

Tests (util-resolve.test.mjs): win32 with the script present rewrites npm and npx to node plus script plus the original args; win32 with the script missing returns the command unchanged; linux and darwin never rewrite even when `exists` says true; other commands are untouched on every platform; the args array is not mutated.
