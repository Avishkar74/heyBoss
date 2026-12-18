# Run compressed-2-c1 (docs-drift)

Decision: **reject**: gate red: static-analysis [unavailable] no SonarQube Cloud analysis exists for nightshift/compressed-2-c1: a pull request has to be opened and analysed by CI before it can be judged (the free plan does not expose branch gates); a missing analysis is a failure, not a pass

Candidate: Fix 3 drifted references in docs/api.md

Commit: `49802219dbe96291dcf115a2f70385f838f52bc9` (discarded)

## Gate

- passed      scope: M docs/api.md
- passed      setup: installed
- passed      tests: 
- unavailable static-analysis: no SonarQube Cloud analysis exists for nightshift/compressed-2-c1: a pull request has to be opened and analysed by CI before it can be judged (the free plan does not expose branch gates); a missing analysis is a failure, not a pass
- skipped     chore-checks: an earlier stage failed

## Builder

- attempt 1: exit 0

  tool: read_slice
  tool: glob, src/**/*.js
  tool: read_slice, src/version-info.js
  tool: apply_patch, docs/api.md
  tool: read_slice, docs/api.md
  tirion: completed in 19s, 5 tool calls, 3 files, claude-haiku-5-5, 105,010 input and 1,394 output tokens, $0.10, session sess_07628d83349664dc


## Skipped by triage

- none

Attestation: seq 6, hash `019aec802cdbafa9e1ccb7e720f131938f6631b853db4d05af727446fa74c337`
