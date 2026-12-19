# night-20261219-r4: the run's logs

Session `night-20261219-r4`, started 2026-12-19 20:21:35 IST (14:51:35Z), ended 02:21:35 IST (20:51:35Z), 18 cycles.
The session log also holds two lines from an earlier start on this session id (13:41Z) that the builder
preflight refused because the Claude plan was signed out; the run itself begins at `run_start` 14:51:35Z.

Files: `session.log.ndjson` (the session) and `cycle-01` to `cycle-18` (one log per cycle).

## What was checked before publishing

- Every cycle log matches the `logSha256` and `logBytes` on the manifest branch `nightshift/manifest-night-20261219-r4`
  (18 of 18). The files are published byte for byte as written.
- Secret scan: the harness's own redaction (`redactText`) leaves all 19 files unchanged; no token shapes
  (GitHub, Slack, Telegram, Discord, bearer) and no email addresses are present.
- Path redaction: no absolute path, drive letter, user-profile name or temp path appears in any file, so the redaction pass changed nothing.
- Not checked: the scan did not compare against the values in the operator's `.env.local`, which was deliberately not read.
- The logs contain Tirion session ids (`sess_...`). They are identifiers, not credentials.

Not published: diffs (`change.patch`), run state and reports stay local.
