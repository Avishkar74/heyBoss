Close a redaction gap found by prompt 70. Do not run anything; `node --check` is fine. No NOSONAR. Only touch ops/report/morning.mjs and its tests (ops/test/morning.test.mjs or a new ops/test file). Do not touch ops/harness or ops/agents.

Gap: when a state.json, log line or attestation line is corrupt, `buildMorningReport` puts the `JSON.parse` error message into the report as `entry.message` (see `messageOf` at about line 27 and its uses at about lines 57 and 79; rendered at about lines 405 and 591). Node's JSON.parse messages can quote a fragment of the input. If the fragment cuts a secret in half, neither the known-value rules nor the token-shape rules in redact.mjs will match it, so the report would leak part of a secret.

Fix at the source: a parse failure must be reported with a fixed, content-free reason such as `invalid JSON` (plus the file path and, for line files, the line number), never with any text taken from the file. Keep every other message path unchanged. Do not weaken or delete any existing assertion; if an existing test asserts the old quoted message, that test pinned a leak and you update it to the new content-free reason and say so plainly.

Add a test: write a state file and a log line whose invalid content contains a secret-like string cut in the middle (built at runtime by concatenation, not committed as one literal), run buildMorningReport, and assert that no fragment of that content of 6 or more characters appears anywhere in the serialised report or in renderMarkdown output. If this test fails, the code is wrong, not the test.

Report exactly which tests you changed and why.
