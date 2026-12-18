Create the file ops/harness/runrecord.mjs. Touch no other file.
Node 24 ES module. Imports: fs, path only.
No chore-specific words anywhere in the file, comments included (no: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog).

Purpose: a durable, resumable record of one run, so a process killed at any moment loses nothing and a restart skips the steps that already finished. Two files per run in `dir`: `state.json` (what the program reads) and `log.ndjson` (append-only evidence). Both survive the process.

Exports:
1. appendLog(file, event, fields = {}, now = () => new Date().toISOString()): create the parent directory if needed, append ONE line `JSON.stringify({ ts: now(), event, ...fields })` plus "\n" using fs.openSync(file, "a"), fs.writeSync, fs.fsyncSync, fs.closeSync (always close, even on error), so the line is on disk before the function returns. Never rewrites earlier lines. Returns the object written.
2. writeJsonAtomic(file, value): write JSON (2-space indent) to `${file}.tmp` with open/write/fsync/close, then fs.renameSync over `file`. A kill at any point leaves either the old complete file or the new complete file.
3. readState(dir): parsed `state.json` in dir, or null when the file does not exist. A file that exists but does not parse throws an Error whose message starts with "run state is unreadable:".
4. findUnfinished(runsDir): scan the immediate subdirectories of runsDir (ignore anything without a readable state.json); return the runId (directory name) of the newest one whose state.status is "running", newest by state.createdAt (ISO string compare), or null.
5. createRunRecord({ dir, runId, chore, now = () => new Date().toISOString() }) -> record. Creates dir recursively. If readState(dir) returns a state, this is a RESUME: keep its steps, set status "running", delete finishedAt, set `resumes` (number, starts at 0) to previous + 1, and append log event "run_resumed" with { runId, completed: [names of steps whose status is "done"], resumes }. Otherwise start fresh state { runId, chore, status: "running", createdAt: now(), resumes: 0, steps: {} } and log "run_start" with { runId, chore }. The state is saved (writeJsonAtomic) before the constructor returns. If the stored state's runId differs from the runId given, throw Error(`run record belongs to ${stored}, not ${runId}`).
   The record has:
   - resumed: boolean (true for a resume).
   - paths: { state, log } absolute-or-as-given paths of the two files.
   - log(event, fields): appendLog to the log file with `runId` included in the fields.
   - isDone(name): true when steps[name].status === "done".
   - get(name): the stored result of a done step, else undefined (return a deep copy through JSON).
   - async step(name, fn): if isDone(name): log "step_skipped" with { step: name } and return get(name). Otherwise: attempts = (previous attempts or 0) + 1; set steps[name] = { status: "running", attempts, startedAt: now() }; save; log "step_start" { step, attempts }; run `result = await fn()`; normalise: result === undefined becomes null, then result = JSON.parse(JSON.stringify(result)) (so only JSON-serializable data is ever stored; a value that cannot be serialized throws, which counts as the step failing); set steps[name] = { status: "done", attempts, startedAt, finishedAt: now(), result }; save; log "step_done" { step, attempts }; return a deep copy of the result. If fn throws: set steps[name] = { status: "failed", attempts, startedAt, finishedAt: now(), error: message }; save; log "step_error" { step, message }; rethrow the same error. A failed or running step is NOT skipped on resume: it reruns from its start. Step names must be non-empty strings or throw TypeError.
   - state(): a deep copy of the current state.
   - finish(status, summary = {}): status must be "done" or "aborted" (else TypeError); set state.status, state.finishedAt = now(), state.summary = summary; save; log "run_end" { status, ...summary }.
Comment at the top, in plain words: a step that was killed mid-run is rerun from its start; only steps recorded as done are skipped, so a step must be safe to run twice.
