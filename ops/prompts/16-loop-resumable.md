Replace the file ops/harness/loop.mjs completely with a new implementation. Touch no other file.
Node 24 ES module. Imports (all exist): { appendAttestation, verifyChain, readChain } from "./attest.mjs"; { validateChore, validateCandidate } from "./chore.mjs"; { runGate } from "./gate.mjs"; { createWorktree, changedFiles, commitAll, discard, keepBranch } from "./worktree.mjs"; { createRunRecord } from "./runrecord.mjs"; { run as defaultRun } from "./util.mjs"; fs; path.
Behaviour reference: the CURRENT ops/harness/loop.mjs (read it first; every decision, reason string, attestation field and return shape stays exactly as it is) and ops/harness/runrecord.mjs (read its header comment and its step(name, fn) contract).
This is the chore-agnostic core. Never mention any specific chore in code or comments. Do not use the words: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog. Keep the block comment with the decision rule.

NEW: the run is resumable. runChore takes one more optional argument, runDir (default path.join(path.dirname(attestFile), runId)), and makes `rec = createRunRecord({ dir: runDir, runId, chore: chore.name, now })`. Every stage below goes through `rec.step(name, fn)`; the stored result of a done step is returned instead of running it again. A step killed mid-run reruns from its start, so each step must be safe to run twice. Results must be plain JSON (copy what you need out of objects).

Steps, in order (names exactly): 
- "detect": chore.detect(...) validated as before; result = the candidate array.
- "triage": agents.triage(...); result = { pick, skipped }.
  If no pick: decision "nothing-to-do" or "all-skipped" with the same reasons as now, then go to the tail (attest, report) below; no worktree is made.
- "worktree": if the directory path.join(repo, ".nightshift", "wt", runId) already exists (an interrupted earlier try), first discard(repo, { path: that dir, branch: `nightshift/${runId}` }, env); then createWorktree; result = { path, branch, baseCommit }. Later steps use that result as `wt` (it has path, branch, baseCommit).
- "setup": the config.install command in wt.path exactly as before; non-zero -> throw the same Error. 
- "build": deps.builder.build({ prompt: chore.prompt(candidate), cwd: wt.path }); result = { name, ok, attempts }. !ok -> reject "build-failed".
- "finalize": only when chore.finalize is a function; result = { ok, detail }. ok === false -> reject `error: finalize failed: ...` as now.
- "commit": if HEAD in wt.path (git rev-parse HEAD, via run) already differs from wt.baseCommit, result = { commit: HEAD } (an interrupted earlier try already committed); else if changedFiles is empty result = { commit: null } and reject "the builder changed nothing"; else commitAll as now; result = { commit }.
- "gate": runGate as now; result = the whole gate object. Not pass -> reject with the same `gate red: ...` reason.
- "review": diff = git diff base..HEAD in wt.path, then agents.reviewer(...); result = the review object. !approve -> reject `review rejected: ...`, else accept with review.reason.
A step that THROWS: catch it in the loop, treat as reject with reason `error: ${message}` exactly as now, EXCEPT an Error whose code is "chain_broken": discard the worktree and rethrow. A rejection decided from a step's result (build not ok, red gate, etc.) skips the remaining judging steps and proceeds to the tail. On a resume, steps already done are returned from the record, so the same decision is reached without redoing the work.
Tail steps (also checkpointed; their names exactly): 
- "attest": the same attestation fields as now (candidate summary, baseCommit, commit, branch only when accepted, summarized gate, decision, reason, review summary, builder summary). It must be safe to run twice: first look in readChain(attestFile) for an entry with the same runId; if one exists, return that entry instead of appending. Result = the entry.
- "dispose": accept -> keepBranch, otherwise discard (only when a worktree exists); result = { disposed: true }.
- "report": agents.reporter({ record }); result = the report path.
Before the first step check verifyChain(attestFile) and throw the same chain_broken Error as now. After the tail call rec.finish("done", { decision, reason }). If runChore throws, call rec.finish("aborted", { error: message }) before rethrowing (swallow any error from finish itself).
Return the same record object as now (runId, chore, detected, candidate, decision, reason, gate, commit, branch, skipped, builder, review, attestation, report) plus `resumed: rec.resumed` and `runDir`.
