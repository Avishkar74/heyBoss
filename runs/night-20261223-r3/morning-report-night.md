# 7 need a human, 2 rejected, 0 went wrong, 1 accepted, 18 skipped, 0 failed, 0 incomplete of 21 runs; chain verified.

Generated 2026-12-23T00:07:29.922Z.
Window: 2026-12-22T19:31:00+05:30 to 2026-12-23T02:15:07+05:30.

## Needs a human (7)
- `night-20261222-r2-c1`: Fix moderate vulnerability in semver 7.5.4 -> 7.8.6 (minor): accepted, needs merge: branch nightshift/night-20261222-r2-c1 at commit 46efd73fa5ab1869a83bd066ca032f56ad904d90
  evidence: commit 46efd73fa5ab1869a83bd066ca032f56ad904d90; attestation seq 34 hash 698c8db1faa7; stages scope passed, setup passed, tests passed, static-analysis passed, chore:manifest-only-target-changed passed, chore:lockfile-resolves-target passed, chore:only-public-registry passed, chore:no-new-install-scripts passed, chore:release-age passed, chore:moved-forward passed, chore:advisories passed
- `night-20261223-r3-c1`: already accepted in an earlier run, awaiting review
  evidence: attestation seq 36 hash ff54a1159d37
- `night-20261223-r3-c16`: no pull request was looked at: the open ones could not be read (GitHub refused the stored token, HTTP 401: run `node ops/cli.mjs connect github --reauth`)
  evidence: attestation seq 51 hash 6f8a4117b3c9
- `night-20261222`: session: session has no recorded end; 1 of 20 cycles recorded
- `night-20261222-r2`: session: publish declined for 2 cycles: the publish step was pointed at protected branch main, so nothing was written
- `night-20261222-r2`: session: session has no recorded end; 2 of 18 cycles recorded
- `night-20261223-r3`: session: publish declined for 18 cycles: the publish step was pointed at protected branch main, so nothing was written

## What went wrong (0)
nothing recorded as failed

## What was rejected and why (2)
- `night-20261222-c1`: Fix moderate vulnerability in semver 7.5.4 -> 7.8.6 (minor): the gate could not decide at stage static-analysis [unavailable]: analyser status unavailable: no SonarQube Cloud analysis exists for nightshift/night-20261222-c1: a pull request has to be opened and analysed by CI before it can be judged (the free plan does not expose branch gates); a missing analysis is a failure, not a pass; the run was rejected, not accepted; recorded reason: gate red: static-analysis [unavailable] analyser status unavailable: no SonarQube Cloud analysis exists for nightshift/night-20261222-c1: a pull request has to be opened and analysed by CI before it can be judged (the free plan does not expose branch gates); a missing analysis is a failure, not a pass; triage decided by rules
  evidence: commit 7f96d8758764aa10cc046d99a654d1c6baa81e0f; attestation seq 33 hash 12f27b1ad66f; stages scope passed, setup passed, tests passed, static-analysis unavailable, chore-checks skipped
- `night-20261223-r3-c2`: docs-drift: Fix 3 drifted references in docs/api.md: rejected with no gate stage failing; recorded reason: review rejected: model concern (claude-code:claude-sonnet-5-5): The docs-drift fix goes beyond correcting stale references: it removes the 'Run npm run lint before you commit' instruction, which weakens documented quality-check guidance, and deletes the compareVersions API section, and I can't tell from the diff alone whether those were actually drifted or just ; triage decided by rules; review decided by model (claude-code:claude-sonnet-5-5)
  evidence: commit fbfd050c2dfa87f992c1397953ef9f0df3ec071d; attestation seq 37 hash d64a8f7fcc10; stages scope passed, setup passed, tests passed, static-analysis passed, chore:no-drift-left passed, chore:not-gutted passed, chore:title-kept passed

## What changed (1)
- `night-20261222-r2-c1`: Fix moderate vulnerability in semver 7.5.4 -> 7.8.6 (minor): accepted at commit 46efd73fa5ab1869a83bd066ca032f56ad904d90 on branch nightshift/night-20261222-r2-c1; gate stages passed: scope, setup, tests, static-analysis, chore:manifest-only-target-changed, chore:lockfile-resolves-target, chore:only-public-registry, chore:no-new-install-scripts, chore:release-age, chore:moved-forward, chore:advisories; triage decided by rules; review decided by model+rules (claude-code:claude-sonnet-5-5)
  evidence: commit 46efd73fa5ab1869a83bd066ca032f56ad904d90; attestation seq 34 hash 698c8db1faa7; stages scope passed, setup passed, tests passed, static-analysis passed, chore:manifest-only-target-changed passed, chore:lockfile-resolves-target passed, chore:only-public-registry passed, chore:no-new-install-scripts passed, chore:release-age passed, chore:moved-forward passed, chore:advisories passed

## Recovered on its own (0)
none

## What ran (18)
- `night-20261222-r2-c2`: decision all-skipped; candidate (none picked); triage decided by rules
  evidence: attestation seq 35 hash 6698f4a22788
- 9 times, cycles 1, 5-6, 9-10, 13-14, 17-18: decision all-skipped; candidate (none picked); triage decided by rules
  first (`night-20261223-r3-c1`) evidence: attestation seq 36 hash ff54a1159d37
  last (`night-20261223-r3-c18`) evidence: attestation seq 53 hash 07088ef0a078
  the 7 in between are identical apart from ids, hashes and cycle numbers
- 8 times, cycles 3-4, 7-8, 11-12, 15-16: decision nothing-to-do; candidate (none picked); triage decided by rules
  first (`night-20261223-r3-c3`) evidence: attestation seq 38 hash be07eb6d7daf
  last (`night-20261223-r3-c16`) evidence: attestation seq 51 hash 6f8a4117b3c9
  the 6 in between are identical apart from ids, hashes and cycle numbers

## Sessions
- `night-20261222`: cycles planned 20, recorded 1, threw 0; started 2026-12-22T14:01:21.937Z; ended (none recorded); hours elapsed (unknown)
- `night-20261222-r2`: cycles planned 18, recorded 2, threw 0; started 2026-12-22T14:12:52.705Z; ended (none recorded); hours elapsed (unknown)
- `night-20261223-r3`: cycles planned 18, recorded 18, threw 0; started 2026-12-22T14:45:07.324Z; ended 2026-12-22T20:45:07.328Z; hours elapsed 6

## Integrity
chain verified: 54 entries, head 07088ef0a078
attested runs checked: 21, matching: 21
unreadable files: 0
