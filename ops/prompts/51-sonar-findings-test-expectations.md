Edit only ops/test/sonar-findings.test.mjs. Two assertions were guessed and are wrong; the parser's behaviour is correct and identical to the version before prompt 50 (verified by running both on these inputs). Do not edit any other file and do not run any test.

1. In "parseTap: escaped \# and \\ in names, SKIP and TODO directives": the expected result is exactly three entries: { name: "a # b", ok: true }, { name: "c \\", ok: true }, { name: "g", ok: false }. Remove the fourth expected entry `{ name: "h ", ok: true }`.
2. In "parseTap: a 100000-character malformed line finishes quickly": do not assert the parse result at all (some of these lines legitimately yield one result). Keep only the timing assertion for each line (under 1000 ms) and that parseTap does not throw.
