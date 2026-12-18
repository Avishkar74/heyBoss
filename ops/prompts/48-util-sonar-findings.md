Edit only ops/harness/util.mjs and add ops/test/util-hardening.test.mjs. Do not run the full suite; you may run `node --test ops/test/util-hardening.test.mjs ops/test/util-resolve.test.mjs ops/test/util-treekill.test.mjs`.

The SonarQube Cloud gate on pull request 2 rejected this file (two real findings). Fix the code, not the gate:

1. BUG javascript:S2871 at util.mjs line 18, in `canonical()`: object keys are sorted with a bare `.sort()`. Replace it with an explicit comparator that gives EXACTLY the same order as today (UTF-16 code unit order: `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`). Do not use localeCompare: canonical() feeds hashes (sha256 of canonical JSON) and its output for every existing input must stay byte-identical.

2. VULNERABILITY javascript:S4036 at util.mjs line 67: `spawn("taskkill", ...)` finds the tool through PATH. Export `taskkillPath(env = process.env)` returning `path.win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", "taskkill.exe")` and spawn that absolute path instead of the bare name (keep the existing `taskkill /PID <pid> /T /F` arguments, the error and exit handling and the fallback to child.kill("SIGKILL") unchanged).

Tests (util-hardening.test.mjs): canonical gives identical output to a reference that sorts with the default order, for objects with ASCII, mixed-case, numeric-looking, non-ASCII and emoji keys, nested objects and arrays (write the reference inline in the test); two objects with the same keys in different insertion order hash the same; taskkillPath uses SystemRoot, falls back to SYSTEMROOT, then to C:\Windows, and always ends with System32\taskkill.exe and is absolute.
