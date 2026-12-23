# 7 need a human, 1 rejected, 0 went wrong, 0 accepted, 17 skipped, 0 failed, 0 incomplete of 18 runs; chain verified.

Generated 2026-12-22T23:55:57.283Z.
Window: 2026-12-22T20:14:53+05:30 to 2026-12-23T02:15:07+05:30.

## Needs a human (7)
- `night-20261223-r3-c1`: night-shift ran dependency-watch this cycle; docs-drift comes next
  evidence: attestation seq 36 hash ff54a1159d37
- `night-20261223-r3-c1`: already accepted in an earlier run, awaiting review
  evidence: attestation seq 36 hash ff54a1159d37
- `night-20261223-r3-c2`: night-shift ran docs-drift this cycle; flaky-hunter comes next
- `night-20261223-r3-c3`: night-shift ran flaky-hunter this cycle; pr-babysitter comes next
  evidence: attestation seq 38 hash be07eb6d7daf
- `night-20261223-r3-c4`: night-shift ran pr-babysitter this cycle; dependency-watch comes next
  evidence: attestation seq 39 hash a7f34a6d23b4
- `night-20261223-r3-c16`: no pull request was looked at: the open ones could not be read (GitHub refused the stored token, HTTP 401: run `node ops/cli.mjs connect github --reauth`)
  evidence: attestation seq 51 hash 6f8a4117b3c9
- `night-20261223-r3`: session: publish declined for 18 cycles: the publish step was pointed at protected branch main, so nothing was written

## What went wrong (0)
nothing recorded as failed

## What was rejected and why (1)
- `night-20261223-r3-c2`: docs-drift: Fix 3 drifted references in docs/api.md: rejected with no gate stage failing; recorded reason: review rejected: model concern (claude-code:claude-sonnet-5-5): The docs-drift fix goes beyond correcting stale references: it removes the 'Run npm run lint before you commit' instruction, which weakens documented quality-check guidance, and deletes the compareVersions API section, and I can't tell from the diff alone whether those were actually drifted or just ; triage decided by rules; review decided by model (claude-code:claude-sonnet-5-5)
  evidence: commit fbfd050c2dfa87f992c1397953ef9f0df3ec071d; attestation seq 37 hash d64a8f7fcc10; stages scope passed, setup passed, tests passed, static-analysis passed, chore:no-drift-left passed, chore:not-gutted passed, chore:title-kept passed

## What changed (0)
none

## Recovered on its own (0)
none

## What ran (17)
- 9 times, cycles 1, 5-6, 9-10, 13-14, 17-18: decision all-skipped; candidate (none picked); triage decided by rules
  first (`night-20261223-r3-c1`) evidence: attestation seq 36 hash ff54a1159d37
  last (`night-20261223-r3-c18`) evidence: attestation seq 53 hash 07088ef0a078
  the 7 in between are identical apart from ids, hashes and cycle numbers
- 8 times, cycles 3-4, 7-8, 11-12, 15-16: decision nothing-to-do; candidate (none picked); triage decided by rules
  first (`night-20261223-r3-c3`) evidence: attestation seq 38 hash be07eb6d7daf
  last (`night-20261223-r3-c16`) evidence: attestation seq 51 hash 6f8a4117b3c9
  the 6 in between are identical apart from ids, hashes and cycle numbers

## Sessions
- `night-20261223-r3`: cycles planned 18, recorded 18, threw 0; started 2026-12-22T14:45:07.324Z; ended 2026-12-22T20:45:07.328Z; hours elapsed 6

## Integrity
chain verified: 54 entries, head 07088ef0a078
attested runs checked: 18, matching: 18
unreadable files: 0
