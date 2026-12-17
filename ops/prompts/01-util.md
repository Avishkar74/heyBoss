Create the file ops/harness/util.mjs. Touch no other file.
Node 24 ES module, no dependencies, comments only where the reason is not obvious.
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/util.mjs

Exports:
- sha256(text): hex SHA-256 of a string.
- canonical(value): JSON text with object keys sorted, undefined-valued keys omitted, arrays in order. Same data always gives the same text.
- run(cmd, args = [], { cwd, env, timeoutMs = 120000, maxBytes = 2000000 }): spawn WITHOUT a shell and resolve (never reject) to { code, stdout, stderr, timedOut }.
  - When cmd is "npm" or "npx", run node (process.execPath) on that tool's cli script inside the node install directory (node_modules/npm/bin/npm-cli.js or npx-cli.js next to process.execPath), because npm.cmd cannot be spawned without a shell on Windows.
  - Output capture stops growing at maxBytes.
  - On timeout kill the child with SIGKILL and resolve with code -2 and timedOut true. A spawn error resolves with code -1 and the message appended to stderr.
- tail(text, lines = 20): the last N lines of text, trailing whitespace trimmed, null/undefined treated as "".
