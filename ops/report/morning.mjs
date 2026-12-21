// The morning handover report, built as data from the run records and the attestation chain.
// Every sentence is assembled by code from a field that exists in a state.json, a log.ndjson
// or an attestation entry. Nothing here knows what any unit of work does.
// The text is built from the run record (decisions, reasons, ids, counts), not from free text, which
// is why injection into a delivered message is unlikely; the plain-text send is the second defence.
//
// Order is fixed: what needs a human, what went wrong, what was rejected, what changed, what
// recovered on its own, what else ran. Repeated identical outcomes are shown once, with a count.
import fs from "node:fs";
import path from "node:path";
import { readChain, verifyChain } from "../harness/attest.mjs";
import { groupRepeats, normalizeText, plainLine, plainReason, rangeLabel } from "./collapse.mjs";

const SKIP_DIRS = new Set(["demo", "omega"]);
const SESSION_CHORE = "schedule";
const SKIPPED_DECISIONS = new Set(["skipped", "all-skipped", "nothing-to-do"]);
const NOTHING_FAILED = "nothing recorded as failed";
const NO_RUNS = "no runs recorded in this window";
const SECTION_ORDER = ["needsHuman", "wentWrong", "rejected", "changed", "recovered", "ran"];
const SECTION_TITLES = {
  needsHuman: "Needs a human",
  wentWrong: "What went wrong",
  rejected: "What was rejected and why",
  changed: "What changed",
  recovered: "Recovered on its own",
  ran: "What ran",
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const messageOf = (error) => String(error?.message ?? error);
// JSON.parse messages quote the input, and a quoted piece of a secret is one no redaction rule can
// recognise. A parse failure is therefore reported with a fixed reason and nothing from the file.
const INVALID_JSON = "invalid JSON";
const parseReason = (error) => (error instanceof SyntaxError ? INVALID_JSON : messageOf(error));
const str = (value) => (value === undefined || value === null ? null : String(value));
const short = (hash) => (typeof hash === "string" && hash !== "" ? hash.slice(0, 12) : null);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const emptyEvidence = () => ({ commit: null, attestationSeq: null, attestationHash: null, gateStages: [] });
const item = (runId, chore, title, text, evidence = emptyEvidence()) => ({ runId, chore, title, text, evidence: { ...evidence } });

function lastEvent(events, name) {
  for (let i = events.length - 1; i >= 0; i -= 1) if (events[i].event === name) return events[i];
  return null;
}
const eventsNamed = (events, name) => events.filter((event) => event.event === name);

// The names of the connection and config files a log records as changed while something ran.
const changedFilesOf = (log) => [
  ...new Set(
    eventsNamed(log, "connect_file_changed")
      .flatMap((event) => (Array.isArray(event.files) ? event.files : []))
      .filter((file) => typeof file === "string"),
  ),
];
const changedText = (files) => `changed during the run: ${files.join(", ")}; read the change before the next run`;

function firstInteger(...values) {
  for (const value of values) if (Number.isInteger(value)) return value;
  return null;
}

// ---- reading -------------------------------------------------------------------------------

function readJsonObject(file, unreadable) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    unreadable.push({ path: file, message: messageOf(error) });
    return null;
  }
  try {
    const value = JSON.parse(text);
    if (!isObject(value)) throw new Error("not a JSON object");
    return value;
  } catch (error) {
    unreadable.push({ path: file, message: parseReason(error) });
    return null;
  }
}

function readLog(file, unreadable) {
  if (!fs.existsSync(file)) return [];
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    unreadable.push({ path: file, message: messageOf(error) });
    return [];
  }
  const events = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") return;
    try {
      const value = JSON.parse(line);
      if (!isObject(value)) throw new Error("not a JSON object");
      events.push(value);
    } catch (error) {
      unreadable.push({ path: file, message: `line ${index + 1}: ${parseReason(error)}` });
    }
  });
  return events;
}

function loadRecords(runsDir, unreadable) {
  let entries;
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") unreadable.push({ path: String(runsDir), message: messageOf(error) });
    return [];
  }
  const records = [];
  for (const entry of [...entries].sort((a, b) => compare(a.name, b.name))) {
    try {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const dir = path.join(runsDir, entry.name);
      const stateFile = path.join(dir, "state.json");
      if (!fs.existsSync(stateFile)) continue;
      const state = readJsonObject(stateFile, unreadable);
      if (!state) continue;
      records.push({ name: entry.name, state, log: readLog(path.join(dir, "log.ndjson"), unreadable) });
    } catch (error) {
      unreadable.push({ path: path.join(String(runsDir), entry.name), message: messageOf(error) });
    }
  }
  return records;
}

function isJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// verifyChain folds a parse error's message into its own, so its "unreadable" text is never passed on
// unless it is known to hold nothing from the file: a file system error or the fixed anchor message.
function chainProblem(file, error) {
  if (!error.startsWith("unreadable: ")) return error;
  if (/^unreadable: (E[A-Z]+: |head anchor is malformed$)/.test(error)) return error;
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const bad = lines.findIndex((line) => line.trim() !== "" && !isJson(line));
    if (bad !== -1) return `unreadable: ${INVALID_JSON} in ${file} line ${bad + 1}`;
    const anchor = `${file}.head`;
    if (fs.existsSync(anchor) && !isJson(fs.readFileSync(anchor, "utf8"))) return `unreadable: ${INVALID_JSON} in ${anchor}`;
  } catch {
    // Fall through: the cause cannot be located, so no reason is given.
  }
  return `unreadable: ${file} (reason withheld)`;
}

function checkChain(file) {
  if (typeof file !== "string" || file === "") {
    return { ok: false, entries: 0, head: null, problem: "no attestations file was given" };
  }
  if (!fs.existsSync(file)) {
    return { ok: false, entries: 0, head: null, problem: `attestations file is missing: ${file}` };
  }
  const result = verifyChain(file);
  return {
    ok: result?.ok === true,
    entries: Number.isInteger(result?.length) ? result.length : 0,
    head: str(result?.head),
    problem: result?.ok === true ? null : chainProblem(file, str(result?.error) ?? "the chain did not verify"),
  };
}

function indexChain(file) {
  const index = new Map();
  if (typeof file !== "string" || file === "" || !fs.existsSync(file)) return index;
  let entries;
  try {
    entries = readChain(file);
  } catch {
    return index; // checkChain reports why
  }
  for (const entry of entries) {
    if (isObject(entry) && typeof entry.runId === "string" && !index.has(entry.runId)) index.set(entry.runId, entry);
  }
  return index;
}

function inWindow(createdAt, since, until) {
  if (since == null && until == null) return true;
  const time = Date.parse(createdAt);
  if (Number.isNaN(time)) return false;
  if (since != null && time < Date.parse(since)) return false;
  if (until != null && time > Date.parse(until)) return false;
  return true;
}

// ---- analysis ------------------------------------------------------------------------------

const stepsOf = (state) => (isObject(state.steps) ? state.steps : {});
const stepList = (state) =>
  Object.entries(stepsOf(state))
    .filter(([, step]) => isObject(step))
    .map(([name, step]) => ({ name, step }));

function analyseRun({ name, state, log }, chainIndex, resumedIds) {
  const runId = typeof state.runId === "string" && state.runId !== "" ? state.runId : name;
  const steps = stepsOf(state);
  const resultOf = (step) => (isObject(steps[step]) ? steps[step].result : undefined);
  const attestStep =
    isObject(steps.attest) && steps.attest.status === "done" && isObject(steps.attest.result) ? steps.attest.result : null;
  const runEnd = lastEvent(log, "run_end");
  const summary = isObject(state.summary) ? state.summary : {};

  let decision = "incomplete";
  let reason = null;
  if (attestStep && typeof attestStep.decision === "string") {
    decision = attestStep.decision;
    reason = str(attestStep.reason);
  } else if (runEnd && typeof runEnd.decision === "string") {
    decision = runEnd.decision;
    reason = str(runEnd.reason);
  } else if (runEnd?.status === "aborted" || state.status === "aborted") {
    decision = "failed";
    reason = str(runEnd?.error ?? summary.error);
  }

  const triage = resultOf("triage");
  const pick = isObject(triage) && isObject(triage.pick) ? triage.pick : null;
  const attestedCandidate = isObject(attestStep?.candidate) ? attestStep.candidate : null;
  const gateResult = resultOf("gate");
  const gate = isObject(gateResult) ? gateResult : isObject(attestStep?.gate) ? attestStep.gate : null;
  const stages = Array.isArray(gate?.stages) ? gate.stages.filter(isObject) : [];
  const commitResult = resultOf("commit");
  const commit = str((isObject(commitResult) ? commitResult.commit : null) ?? attestStep?.commit);
  const worktree = resultOf("worktree");
  const branch = str(attestStep?.branch ?? (isObject(worktree) ? worktree.branch : null));
  const build = isObject(resultOf("build")) ? resultOf("build") : null;
  const chainEntry = chainIndex.get(runId) ?? null;
  const attestation = chainEntry ?? attestStep;
  const resumes = Number.isInteger(state.resumes) ? state.resumes : 0;
  const review = resultOf("review");
  // Who decided, read from the attestation, the run summary or the step results; absent fields stay absent.
  const sources = [chainEntry, attestStep, summary];
  const field = (key, stepResult, stepKey) => {
    for (const source of sources) if (isObject(source) && typeof source[key] === "string") return source[key];
    return isObject(stepResult) && typeof stepResult[stepKey] === "string" ? stepResult[stepKey] : null;
  };
  const decided = {
    triage: { by: field("triageDecidedBy", triage, "decidedBy"), model: field("triageModel", triage, "model") },
    review: { by: field("reviewDecidedBy", review, "decidedBy"), model: field("reviewModel", review, "model") },
  };

  return {
    decided,
    runId,
    chore: str(state.chore),
    createdAt: str(state.createdAt),
    status: str(state.status),
    log,
    steps: stepList(state),
    decision,
    reason,
    title: str(pick?.title ?? attestedCandidate?.title),
    stages,
    commit,
    branch,
    build,
    chainEntry,
    stateDecision: str(attestStep?.decision ?? summary.decision ?? runEnd?.decision),
    abortError: str(runEnd?.error ?? summary.error),
    resumes,
    resumedByCycle: resumedIds.has(runId),
    resumed: resumes > 0 || resumedIds.has(runId),
    evidence: {
      commit,
      attestationSeq: Number.isInteger(attestation?.seq) ? attestation.seq : null,
      attestationHash: str(attestation?.hash),
      gateStages: stages.map((s) => ({ name: str(s.name), status: str(s.status) })),
    },
  };
}

function analyseSession({ name, state, log }) {
  const sessionId = typeof state.runId === "string" && state.runId !== "" ? state.runId : name;
  const steps = stepList(state);
  const cycles = steps
    .filter(({ name: stepName }) => /^cycle-\d+$/.test(stepName))
    .map(({ name: stepName, step }) => ({ cycle: Number(stepName.slice("cycle-".length)), step }))
    .sort((a, b) => a.cycle - b.cycle);
  const start = lastEvent(log, "session_start");
  const resumedEvent = lastEvent(log, "session_resumed");
  const end = lastEvent(log, "session_end");
  const summary = isObject(state.summary) ? state.summary : {};

  const threw = new Map();
  for (const { cycle, step } of cycles) {
    if (isObject(step.result) && step.result.ok === false) threw.set(cycle, str(step.result.error));
  }
  for (const event of eventsNamed(log, "cycle_failed")) {
    if (Number.isInteger(event.cycle) && !threw.has(event.cycle)) threw.set(event.cycle, str(event.message));
  }

  const publishFailed = new Map();
  for (const event of eventsNamed(log, "publish_failed")) {
    if (!publishFailed.has(event.cycle)) publishFailed.set(event.cycle, str(event.message));
  }
  for (const { name: stepName, step } of steps) {
    const match = /^publish-(\d+)$/.exec(stepName);
    if (!match || !isObject(step.result) || step.result.error === undefined) continue;
    const cycle = Number(match[1]);
    if (!publishFailed.has(cycle)) publishFailed.set(cycle, str(step.result.error));
  }

  const resumedRuns = cycles
    .filter(({ step }) => isObject(step.result) && isObject(step.result.summary) && step.result.summary.resumed === true)
    .map(({ cycle }) => `${sessionId}-c${cycle}`);

  const started = str(state.createdAt ?? start?.ts ?? log[0]?.ts);
  const ended = end ? str(end.endedAt ?? end.ts) : state.status === "done" ? str(state.finishedAt) : null;
  const span = Date.parse(ended) - Date.parse(started);
  return {
    sessionId,
    changedFiles: changedFilesOf(log),
    createdAt: str(state.createdAt),
    steps,
    resumes: Number.isInteger(state.resumes) ? state.resumes : 0,
    planned: firstInteger(end?.cycles, start?.cycles, resumedEvent?.cycles, summary.cycles),
    recorded: cycles.filter(({ step }) => step.status === "done").length,
    threw: [...threw.entries()].sort((a, b) => a[0] - b[0]),
    publishFailed: [...publishFailed.entries()].sort((a, b) => compare(a[0], b[0])),
    resumedRuns,
    started,
    ended,
    hoursElapsed: ended && Number.isFinite(span) ? Math.round((span / 3_600_000) * 100) / 100 : null,
  };
}

// ---- sections ------------------------------------------------------------------------------

function firstNotPassed(stages) {
  return stages.find((stage) => stage.status !== "passed") ?? null;
}

// "; triage decided by model (<model>); review decided by rules", only for what the run recorded.
function decidedText(decided) {
  const parts = [];
  for (const role of ["triage", "review"]) {
    const { by, model } = decided?.[role] ?? {};
    if (!by) continue;
    parts.push(`${role} decided by ${by}${by !== "rules" && model ? ` (${model})` : ""}`);
  }
  return parts.length ? `; ${parts.join("; ")}` : "";
}

function rejectedText(run) {
  const reason = `recorded reason: ${run.reason ?? "(none recorded)"}`;
  const stage = firstNotPassed(run.stages);
  if (!stage) return `rejected with no gate stage failing; ${reason}`;
  const where = `stage ${stage.name} [${stage.status}]: ${str(stage.detail) ?? "(no detail recorded)"}`;
  if (stage.status === "failed") return `the gate worked and said no at ${where}; ${reason}`;
  return `the gate could not decide at ${where}; the run was rejected, not accepted; ${reason}`;
}

const timesWords = (n) => ({ 1: "once", 2: "twice" })[n] ?? `${n} times`;

const buildAttempts = (run) => (Array.isArray(run.build?.attempts) ? run.build.attempts : []);

// A build that needed more than one attempt and then succeeded. Its earlier attempts are not failures.
function buildRecovered(run) {
  const attempts = buildAttempts(run);
  const last = attempts.at(-1);
  return (
    attempts.length > 1 &&
    run.build.ok === true &&
    run.build.timedOut !== true &&
    isObject(last) &&
    (last.code === undefined || last.code === 0) &&
    last.timedOut !== true
  );
}

function recoveredText(run) {
  const earlier = [];
  buildAttempts(run).forEach((attempt, index) => {
    if (!isObject(attempt)) return;
    const label = attempt.attempt ?? index + 1;
    if (attempt.timedOut === true) earlier.push(`attempt ${label} timed out`);
    else if (attempt.code !== undefined && attempt.code !== 0) earlier.push(`attempt ${label} exited with code ${attempt.code}`);
  });
  const detail = earlier.length ? `: ${earlier.join("; ")}` : "";
  return `build took ${buildAttempts(run).length} attempts and then succeeded${detail}`;
}

function buildWentWrong(run) {
  const out = [];
  const add = (text) => out.push(item(run.runId, run.chore, run.title, text, run.evidence));
  const failedNow = new Set();
  for (const { name, step } of run.steps) {
    if (step.status !== "failed") continue;
    failedNow.add(name);
    add(`step ${name} failed after ${step.attempts ?? "an unrecorded number of"} attempt(s): ${str(step.error) ?? "(no error recorded)"}`);
  }
  for (const event of [...eventsNamed(run.log, "step_error"), ...eventsNamed(run.log, "step_failed")]) {
    if (failedNow.has(event.step)) continue;
    add(`step ${event.step} logged ${event.event} at ${event.ts}: ${str(event.message ?? event.error) ?? "(no message recorded)"}`);
  }
  const attempts = buildRecovered(run) ? [] : buildAttempts(run);
  if (attempts.length > 1) add(`build took ${attempts.length} attempts`);
  attempts.forEach((attempt, index) => {
    if (!isObject(attempt)) return;
    const label = attempt.attempt ?? index + 1;
    if (attempt.code !== undefined && attempt.code !== 0) add(`build attempt ${label} exited with code ${attempt.code}`);
    if (attempt.timedOut === true) add(`build attempt ${label} timed out`);
  });
  if (run.build?.timedOut === true) add("build timed out");
  if (run.resumes > 0) add(`the run was resumed ${timesWords(run.resumes)}`);
  else if (run.resumedByCycle) add("the session's cycle summary records this run as resumed");
  if (run.decision === "failed") add(`run ended aborted: ${run.abortError ?? "(no error recorded)"}`);
  return out;
}

function sessionItems(session, loadedRunIds) {
  const needsHuman = [];
  const wentWrong = [];
  const make = (text) => item(session.sessionId, SESSION_CHORE, "session", text);
  if (session.changedFiles.length > 0) needsHuman.push(make(changedText(session.changedFiles)));
  for (const [cycle, message] of session.publishFailed) {
    const text = `publish failed for cycle ${cycle}: ${message ?? "(no message recorded)"}`;
    needsHuman.push(make(text));
    wentWrong.push(make(text));
  }
  for (const [cycle, message] of session.threw) {
    wentWrong.push(make(`cycle ${cycle} threw: ${message ?? "(no message recorded)"}`));
  }
  for (const { name, step } of session.steps) {
    if (step.status === "failed") wentWrong.push(make(`step ${name} failed: ${str(step.error) ?? "(no error recorded)"}`));
  }
  if (session.resumes > 0) wentWrong.push(make(`the session was resumed ${timesWords(session.resumes)}`));
  for (const runId of session.resumedRuns) {
    if (!loadedRunIds.has(runId)) wentWrong.push(make(`cycle run ${runId} is recorded as resumed`));
  }
  if (session.ended === null) {
    needsHuman.push(make(`session has no recorded end; ${session.recorded} of ${session.planned ?? "an unrecorded number of"} cycles recorded`));
  } else if (session.planned !== null && session.recorded < session.planned) {
    needsHuman.push(make(`session ended with ${session.planned - session.recorded} of ${session.planned} cycles unfinished`));
  }
  return { needsHuman, wentWrong };
}

function buildReport({ runsDir, attestationsFile, since, until, generatedAt }) {
  const unreadable = [];
  const problems = [];
  const records = loadRecords(runsDir, unreadable);
  const chain = checkChain(attestationsFile);
  const chainIndex = indexChain(attestationsFile);

  const inside = records.filter((record) => inWindow(record.state.createdAt, since, until));
  const byCreated = (a, b) => compare(a.createdAt ?? "", b.createdAt ?? "") || compare(a.id, b.id);
  const sessions = inside
    .filter((record) => record.state.chore === SESSION_CHORE)
    .map(analyseSession)
    .map((s) => ({ ...s, id: s.sessionId }))
    .sort(byCreated);
  const resumedIds = new Set(sessions.flatMap((s) => s.resumedRuns));
  const runs = inside
    .filter((record) => record.state.chore !== SESSION_CHORE)
    .map((record) => analyseRun(record, chainIndex, resumedIds))
    .map((r) => ({ ...r, id: r.runId }))
    .sort(byCreated);

  const sections = { needsHuman: [], wentWrong: [], rejected: [], changed: [], recovered: [], ran: [] };
  const attested = [];

  if (!chain.ok) {
    const text = `attestation chain NOT verified: ${chain.problem}`;
    problems.push({ runId: null, problem: text });
    sections.needsHuman.push(item(null, null, "attestation chain", text, { ...emptyEvidence(), attestationHash: chain.head }));
    sections.needsHuman.at(-1).briefed = true; // the briefing's chain line says it
  }
  for (const entry of unreadable) {
    sections.wentWrong.push(item(null, null, "unreadable file", `could not read ${entry.path}: ${entry.message}`));
  }

  for (const run of runs) {
    const add = (section, text) => sections[section].push(item(run.runId, run.chore, run.title, text, run.evidence));

    add("ran", `decision ${run.decision}; candidate ${run.title ?? "(none picked)"}${decidedText(run.decided)}`);
    Object.assign(sections.ran.at(-1), { decision: run.decision, reason: run.reason });

    if (run.decision === "accept") {
      const passed = run.stages.filter((s) => s.status === "passed").map((s) => s.name);
      add("changed", `accepted at commit ${run.commit ?? "(none recorded)"} on branch ${run.branch ?? "(none recorded)"}; gate stages passed: ${passed.join(", ") || "(none recorded)"}`);
      sections.changed.at(-1).decided = decidedText(run.decided);
      add("needsHuman", `accepted, needs merge: branch ${run.branch ?? "(none recorded)"} at commit ${run.commit ?? "(none recorded)"}`);
    }
    if (run.decision === "reject") {
      add("rejected", rejectedText(run));
      Object.assign(sections.rejected.at(-1), { reason: run.reason, decided: decidedText(run.decided) });
    }
    if (buildRecovered(run)) add("recovered", recoveredText(run));
    const changedFiles = changedFilesOf(run.log);
    if (changedFiles.length > 0) add("needsHuman", changedText(changedFiles));
    for (const stage of run.stages.filter((s) => s.status === "unavailable")) {
      add("needsHuman", `gate could not decide: stage ${stage.name} is unavailable: ${str(stage.detail) ?? "(no detail recorded)"}`);
      // A rejected run is listed in full under Rejected; any run is in the briefing's attempts lines.
      Object.assign(sections.needsHuman.at(-1), { briefed: true, absorbed: run.decision === "reject" });
    }
    if (run.decision === "incomplete") {
      add("needsHuman", `run is incomplete: no attestation and no run_end decision recorded; state status ${run.status ?? "(none recorded)"}`);
      sections.needsHuman.at(-1).briefed = true;
    }

    // A run the provider stopped has no change to attest.
    if (!["incomplete", "failed", "limit-hit"].includes(run.decision)) {
      const entry = run.chainEntry;
      const chainDecision = entry ? str(entry.decision) : null;
      const matches = Boolean(entry) && chainDecision === run.stateDecision;
      attested.push({ runId: run.runId, decision: run.stateDecision, inChain: Boolean(entry), chainDecision, matches });
      let problem = null;
      if (!entry) problem = `no attestation for run ${run.runId} in the chain`;
      else if (!matches) problem = `attestation decision ${chainDecision} does not match state.json decision ${run.stateDecision}`;
      if (problem) {
        problems.push({ runId: run.runId, problem });
        add("needsHuman", problem);
        sections.needsHuman.at(-1).briefed = true;
      }
    }

    sections.wentWrong.push(...buildWentWrong(run));
  }

  const loadedRunIds = new Set(runs.map((r) => r.runId));
  for (const session of sessions) {
    const found = sessionItems(session, loadedRunIds);
    sections.needsHuman.push(...found.needsHuman);
    sections.wentWrong.push(...found.wentWrong);
  }

  const count = (predicate) => runs.filter((run) => predicate(run)).length;
  const counts = {
    runs: runs.length,
    accepted: count((r) => r.decision === "accept"),
    rejected: count((r) => r.decision === "reject"),
    skipped: count((r) => SKIPPED_DECISIONS.has(r.decision)),
    failed: count((r) => r.decision === "failed"),
    incomplete: count((r) => r.decision === "incomplete"),
    resumed: count((r) => r.resumed),
    recovered: sections.recovered.length,
  };

  const everyStepDone = [...runs, ...sessions].every((r) => r.steps.every(({ step }) => step.status === "done"));
  const nothingFailed =
    runs.length > 0 && unreadable.length === 0 && chain.ok && everyStepDone && sections.wentWrong.length === 0;

  const chainWords = chain.ok ? "chain verified" : "chain NOT verified";
  const needing = sections.needsHuman.filter((entry) => !entry.absorbed).length;
  const headline =
    runs.length === 0
      ? `${NO_RUNS}; ${needing} need a human, ${sections.wentWrong.length} went wrong; ${chainWords}.`
      : `${needing} need a human, ${counts.rejected} rejected, ${sections.wentWrong.length} went wrong, ` +
        `${counts.accepted} accepted, ${counts.skipped} skipped, ${counts.failed} failed, ${counts.incomplete} incomplete ` +
        `of ${counts.runs} runs; ${chainWords}.`;

  return {
    generatedAt,
    window: { since: since ?? null, until: until ?? null },
    headline,
    counts,
    sections,
    notes: {
      wentWrong: nothingFailed ? NOTHING_FAILED : null,
      ran: runs.length === 0 ? NO_RUNS : null,
    },
    integrity: { chain, attested, problems, unreadable },
    sessions: sessions.map((s) => ({
      sessionId: s.sessionId,
      cycles: { planned: s.planned, recorded: s.recorded, threw: s.threw.length },
      started: s.started,
      ended: s.ended,
      hoursElapsed: s.hoursElapsed,
    })),
  };
}

// Sync, no network, never throws.
export function buildMorningReport({ runsDir, attestationsFile, since, until, now = () => new Date().toISOString() } = {}) {
  let generatedAt = null;
  try {
    generatedAt = str(now());
  } catch {
    generatedAt = null;
  }
  try {
    return buildReport({ runsDir, attestationsFile, since, until, generatedAt });
  } catch (error) {
    const text = `report could not be built: ${messageOf(error)}`;
    return {
      generatedAt,
      window: { since: since ?? null, until: until ?? null },
      headline: `${text}; chain NOT verified.`,
      counts: { runs: 0, accepted: 0, rejected: 0, skipped: 0, failed: 0, incomplete: 0, resumed: 0, recovered: 0 },
      sections: { needsHuman: [item(null, null, "report", text)], wentWrong: [item(null, null, "report", text)], rejected: [], changed: [], recovered: [], ran: [] },
      notes: { wentWrong: null, ran: null },
      integrity: { chain: { ok: false, entries: 0, head: null, problem: text }, attested: [], problems: [{ runId: null, problem: text }], unreadable: [] },
      sessions: [],
    };
  }
}

// ---- the assistant's report ----------------------------------------------------------------

const timeOf = (value) => Date.parse(value ?? "");
const clock = (value) => new Date(timeOf(value)).toISOString().slice(0, 16).replace("T", " ");

// One ASCII line saying that the report is not about the last window, and what it is about.
const fallbackNote = (kind, id, when) =>
  `Nothing ran in the last overnight window. This is the most recent ${kind}, ${String(id).replace(/[^\x21-\x7e]/g, "")}, ${when} UTC.`;

// The run whose attestation is the latest one, or null.
function latestAttested(runsDir, attestationsFile) {
  const chainIndex = indexChain(attestationsFile);
  let latest = null;
  for (const { name, state } of loadRecords(runsDir, [])) {
    if (state.chore === SESSION_CHORE) continue;
    const runId = typeof state.runId === "string" && state.runId !== "" ? state.runId : name;
    const at = chainIndex.get(runId)?.ts;
    if (!Number.isFinite(timeOf(at)) || !Number.isFinite(timeOf(state.createdAt))) continue;
    if (latest === null || timeOf(at) > timeOf(latest.at)) latest = { runId, at, createdAt: state.createdAt };
  }
  return latest;
}

// The report the assistant answers from: the window since `since`, or, when that holds no run, the most
// recent completed session that has one, else the most recent attested run, with `note` saying so.
export function buildRecentReport({ runsDir, attestationsFile, since, now } = {}) {
  const build = (window) => buildMorningReport({ runsDir, attestationsFile, now, ...window });
  const normal = build({ since });
  if (normal.counts.runs !== 0) return normal;
  const completed = build({})
    .sessions.filter((s) => Number.isFinite(timeOf(s.started)) && Number.isFinite(timeOf(s.ended)))
    .sort((a, b) => timeOf(b.ended) - timeOf(a.ended));
  for (const { sessionId, started, ended } of completed) {
    const report = build({ since: started, until: ended });
    if (report.counts.runs > 0) return { ...report, note: fallbackNote("session", sessionId, `${clock(started)} to ${clock(ended)}`) };
  }
  const run = latestAttested(runsDir, attestationsFile);
  if (run === null) return normal;
  const report = build({ since: run.createdAt, until: run.createdAt });
  return { ...report, note: fallbackNote("run", run.runId, `at ${clock(run.at)}`) };
}

// ---- rendering -----------------------------------------------------------------------------

function evidenceLine(evidence) {
  const parts = [];
  if (evidence?.commit) parts.push(`commit ${evidence.commit}`);
  if (evidence?.attestationSeq != null || evidence?.attestationHash) {
    parts.push(`attestation seq ${evidence.attestationSeq ?? "(none)"} hash ${short(evidence.attestationHash) ?? "(none)"}`);
  }
  if (Array.isArray(evidence?.gateStages) && evidence.gateStages.length) {
    parts.push(`stages ${evidence.gateStages.map((s) => `${s.name} ${s.status}`).join(", ")}`);
  }
  return parts.join("; ");
}

function emptyText(report, key) {
  if (key === "wentWrong") {
    if (report.notes?.wentWrong) return report.notes.wentWrong;
    if ((report.counts?.runs ?? 0) === 0) return NO_RUNS;
    return "none listed; not every source was readable or not every step is done";
  }
  if (key === "ran") {
    if ((report.counts?.runs ?? 0) > 0) return "none besides the accepted and rejected runs listed above";
    return report.notes?.ran ?? NO_RUNS;
  }
  return "none";
}

// One section entry. A repeated one is told once, with evidence for its first and last run only.
// Outside Rejected, a rejected run's evidence is not printed again.
function sectionLines(key, group, rejectedIds) {
  const { first, last, count } = group;
  // The ran text already names the candidate title.
  const titled = key !== "ran" && first.title && first.title !== first.text;
  const text = `${first.text}${first.decided ?? ""}`;
  const body = indent(titled ? `${first.title}: ${text}` : text);
  const lines = [];
  const shownElsewhere = key !== "rejected" && group.items.every((entry) => rejectedIds.has(entry.runId));
  if (count === 1) {
    lines.push(`- ${first.runId ? `\`${first.runId}\`: ` : ""}${body}`);
    const evidence = evidenceLine(first.evidence);
    if (evidence && !shownElsewhere) lines.push(`  evidence: ${evidence}`);
    return lines;
  }
  const range = rangeLabel(group.items.map((entry) => entry.runId));
  lines.push(`- ${count} times${range ? `, ${range}` : ""}: ${body}`);
  for (const [which, entry] of shownElsewhere ? [] : [["first", first], ["last", last]]) {
    const run = entry.runId ? ` (\`${entry.runId}\`)` : "";
    lines.push(`  ${which}${run} evidence: ${evidenceLine(entry.evidence) || "(none recorded)"}`);
  }
  if (count > 2) lines.push(`  the ${count - 2} in between are identical apart from ids, hashes and cycle numbers`);
  return lines;
}

const indent = (text) => String(text ?? "").replace(/\r?\n/g, "\n    ");
const groupKey = (entry) => normalizeText(JSON.stringify([entry.chore, entry.title, entry.text, entry.decided]));

// What Markdown lists under a heading: a run is not told again where an earlier section has it.
function listed(report, key) {
  const items = Array.isArray(report?.sections?.[key]) ? report.sections[key] : [];
  if (key === "needsHuman") return items.filter((entry) => !entry.absorbed);
  if (key === "ran") return items.filter((entry) => !["accept", "reject"].includes(entry.decision));
  return items;
}

function render(report) {
  const lines = [];
  const heading = (text) => {
    lines.push("");
    lines.push(`## ${text}`);
  };
  const bullet = (label, text) => lines.push(`- ${label ? `\`${label}\`: ` : ""}${indent(text)}`);

  lines.push(`# ${report?.headline ?? ""}`);
  lines.push("");
  lines.push(`Generated ${report?.generatedAt ?? "(no time)"}.`);
  lines.push(`Window: ${report?.window?.since ?? "unbounded"} to ${report?.window?.until ?? "unbounded"}.`);

  const rejectedIds = new Set(listed(report, "rejected").map((entry) => entry.runId).filter(Boolean));
  for (const key of SECTION_ORDER) {
    const items = listed(report, key);
    heading(`${SECTION_TITLES[key]} (${items.length})`);
    if (items.length === 0) lines.push(emptyText(report, key));
    for (const group of groupRepeats(items, groupKey)) lines.push(...sectionLines(key, group, rejectedIds));
  }

  heading("Sessions");
  const sessions = Array.isArray(report?.sessions) ? report.sessions : [];
  if (sessions.length === 0) lines.push("none");
  for (const s of sessions) {
    bullet(
      s.sessionId,
      `cycles planned ${s.cycles?.planned ?? "(none recorded)"}, recorded ${s.cycles?.recorded ?? 0}, threw ${s.cycles?.threw ?? 0}; ` +
        `started ${s.started ?? "(none recorded)"}; ended ${s.ended ?? "(none recorded)"}; hours elapsed ${s.hoursElapsed ?? "(unknown)"}`,
    );
  }

  heading("Integrity");
  const chain = report?.integrity?.chain ?? {};
  lines.push(
    `chain ${chain.ok ? "verified" : "NOT verified"}: ${chain.entries ?? 0} entries, head ${short(chain.head) ?? "(none)"}` +
      (chain.problem ? `; ${chain.problem}` : ""),
  );
  const attested = Array.isArray(report?.integrity?.attested) ? report.integrity.attested : [];
  lines.push(`attested runs checked: ${attested.length}, matching: ${attested.filter((a) => a.matches).length}`);
  const unreadable = Array.isArray(report?.integrity?.unreadable) ? report.integrity.unreadable : [];
  lines.push(`unreadable files: ${unreadable.length}`);
  for (const entry of unreadable) bullet(null, `${entry.path}: ${entry.message}`);

  return `${lines.join("\n")}\n`;
}

export function renderMarkdown(report) {
  return render(report);
}

// ---- the briefing: what a person reads on a phone ---------------------------------------------

const MAX_GROUPS = 5;
const MAX_NEEDS = 3;
const ASK_LINE = "Ask me why it was rejected, what needs a human, or what went wrong, for the evidence.";
const DECISION_WORDS = { accept: "accepted", reject: "rejected" };

const listIn = (report, key) => (Array.isArray(report?.sections?.[key]) ? report.sections[key].filter(isObject) : []);
const numberOf = (report, key) => (Number.isInteger(report?.counts?.[key]) ? report.counts[key] : 0);
const decisionOf = (entry) => entry.decision ?? /^decision ([\w-]+)/.exec(entry.text ?? "")?.[1] ?? "unknown";
const reasonFor = (entry) => (decisionOf(entry) === "reject" ? plainReason(entry) : "");
const titleOf = (entry) => plainLine(entry.title ?? entry.chore ?? "no candidate picked");
const runsWord = (n) => (n === 1 ? "run" : "runs");

function rejectedVerdict(runs) {
  const n = runs.length;
  const candidates = groupRepeats(runs, titleOf);
  const reasons = groupRepeats(runs, reasonFor);
  const subject = n === 1 ? "1 attempt" : `${n} attempts`;
  if (candidates.length > 1) return `Nothing was kept: ${subject} at ${candidates.length} candidates, all rejected.`;
  const at = n === 1 ? `"${titleOf(runs[0])}"` : `one candidate, "${titleOf(runs[0])}"`;
  const all = n === 1 ? "rejected" : "all rejected";
  if (reasons.length > 1) return `Nothing was kept: ${subject} at ${at}, ${all}, for ${reasons.length} different reasons.`;
  return `Nothing was kept: ${subject} at ${at}, ${all}.`; // the attempts line says why, once
}

function verdict(report) {
  const ran = listIn(report, "ran");
  const total = numberOf(report, "runs");
  if (total === 0) {
    const unbuilt = listIn(report, "needsHuman").some((entry) => entry.title === "report" && entry.runId === null);
    return unbuilt ? "The report could not be built." : "Nothing ran in this window.";
  }
  const accepted = numberOf(report, "accepted");
  const rejected = numberOf(report, "rejected");
  const broken = [];
  for (const [decision, words] of [["failed", "failed"], ["incomplete", "did not finish"]]) {
    const found = ran.filter((entry) => decisionOf(entry) === decision);
    const n = Math.max(numberOf(report, decision), found.length);
    if (n === 0) continue;
    const names = rangeLabel(found.map((entry) => entry.runId));
    broken.push(`${n} ${runsWord(n)} ${words}${names ? ` (${names})` : ""}`);
  }
  if (accepted === 0 && broken.length === 0 && rejected === total && ran.length === total) return rejectedVerdict(ran);
  const parts = [];
  const decided = [];
  if (accepted > 0) decided.push(`${accepted} ${accepted === 1 ? "change was" : "changes were"} accepted`);
  if (rejected > 0) decided.push(`${rejected} ${rejected === 1 ? "attempt was" : "attempts were"} rejected`);
  if (decided.length) parts.push(decided.join(" and "));
  parts.push(...broken);
  if (parts.length === 0) parts.push(`${total} ${runsWord(total)}, none accepted or rejected`);
  const sentence = `${parts.join(", ")}.`;
  return accepted > 0 ? sentence : `Nothing was kept: ${sentence}`;
}

function countsLine(report) {
  const parts = ["runs", "accepted", "rejected"].map((key) => `${key} ${numberOf(report, key)}`);
  for (const key of ["failed", "incomplete", "resumed"]) {
    if (numberOf(report, key) > 0) parts.push(`${key} ${numberOf(report, key)}`);
  }
  return `${parts.join(", ")}.`;
}

function attemptLines(report) {
  const groups = groupRepeats(listIn(report, "ran"), (entry) =>
    JSON.stringify([entry.chore, entry.title, decisionOf(entry), reasonFor(entry)]),
  );
  const lines = groups.slice(0, MAX_GROUPS).map(({ first, count, items }) => {
    const decision = DECISION_WORDS[decisionOf(first)] ?? decisionOf(first);
    const times = count === 1 ? "once" : `${count} times`;
    const reason = reasonFor(first);
    const range = rangeLabel(items.map((entry) => entry.runId));
    return `- ${titleOf(first)}: ${decision} ${times}${reason ? ` (${reason})` : ""}${range ? `, ${range}` : ""}`;
  });
  const hidden = groups.length - MAX_GROUPS;
  if (hidden > 0) lines.push(`and ${hidden} more ${hidden === 1 ? "group" : "groups"}`);
  return lines;
}

// What a person has to do, in plain words. Takes text already normalized, so repeats read alike.
function needWords(text) {
  if (text.startsWith("accepted, needs merge")) return "an accepted change is waiting to be merged";
  if (text.startsWith("changed during the run")) return plainLine(text, 140);
  return plainLine(text.replace(/<\w+>/g, "(id)"), 100);
}

// A session's cycle counts say which session, so two that differ only by numbers can be told apart.
// The id goes in after the cleaning, which would otherwise replace it as a run id.
function needLine(entry) {
  const words = needWords(normalizeText(entry.text));
  const id = String(entry.runId ?? "").replace(/[^\x21-\x7e]/g, "");
  if (entry.title !== "session" || !id) return words;
  return words.replace(/^session (?=has no recorded end|ended with)/, () => `session ${id} `);
}

// One line per distinct sentence, with a count when it stands for more than one item.
function countedLines(label, entries, words) {
  const groups = groupRepeats(entries, words);
  const lines = groups.slice(0, MAX_NEEDS).map(({ key, count }) => `${label}: ${key}${count > 1 ? ` (x${count})` : ""}.`);
  if (groups.length > MAX_NEEDS) lines.push(`${label}: and ${groups.length - MAX_NEEDS} more.`);
  return lines;
}

function recoveredLine(entries) {
  const n = entries.length;
  const range = rangeLabel(entries.map((entry) => entry.runId));
  const what = n === 1 ? "1 build needed a second attempt" : `${n} builds needed more than one attempt`;
  return `Note: ${what}${range ? ` (${range})` : ""} and then went through.`;
}

// The chain, stated once: what was checked, and plainly when it is broken or a run does not match.
export function chainStatus(report) {
  const chain = report?.integrity?.chain ?? {};
  const attested = Array.isArray(report?.integrity?.attested) ? report.integrity.attested : [];
  const unreadable = Array.isArray(report?.integrity?.unreadable) ? report.integrity.unreadable.length : 0;
  const unmatched = attested.filter((a) => !a.matches);
  const entries = chain.entries ?? 0;
  const checked =
    `${attested.length} attested ${runsWord(attested.length)} checked, ` +
    `${attested.length - unmatched.length} matching, ${unreadable} unreadable.`;
  if (chain.ok !== true) {
    const problem = plainLine(String(chain.problem ?? "no reason recorded").split(/: [A-Za-z]:[\\/]| in [A-Za-z]:[\\/]/)[0]);
    return `Chain NOT verified (${problem}), so do not trust this report. ${checked}`;
  }
  const line = `Chain verified: ${entries} ${entries === 1 ? "entry" : "entries"}, ${checked}`;
  if (unmatched.length === 0) return line;
  const range = rangeLabel(unmatched.map((a) => a.runId));
  const what = unmatched.length === 1 ? "1 run does" : `${unmatched.length} runs do`;
  return `${line} ${what} not match the chain (${range}), so check that before trusting this report.`;
}

function briefing(report) {
  // Items the attempts lines or the chain line already cover do not get a line of their own.
  const needs = listIn(report, "needsHuman").filter((entry) => !entry.briefed);
  const wrong = listIn(report, "wentWrong");
  const recovered = listIn(report, "recovered");
  const lines = [
    verdict(report),
    countsLine(report),
    chainStatus(report),
    ...attemptLines(report),
    ...countedLines("Needs you", needs, needLine),
    ...countedLines("Went wrong", wrong, (entry) => plainLine(normalizeText(entry.text).replace(/<\w+>/g, "(id)"), 100)),
    ...(recovered.length ? [recoveredLine(recovered)] : []),
    ASK_LINE,
  ];
  return `${lines.join("\n")}\n`;
}

// Removes control characters (all but the line feed) and the invisible bidirectional marks that can
// disguise text. Everything else is left character for character.
export function stripControls(text) {
  return String(text ?? "").replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, "");
}

export function renderPlainText(report) {
  // A delivery test goes through the same notifiers as a report, but is only its one line.
  if (typeof report?.testMessage === "string") return `${report.testMessage}\n`;
  // The window note, when the report fell back to an earlier session or run, is a footnote after the briefing.
  if (typeof report?.note === "string") return `${briefing(report).trimEnd()}\n\n${report.note}`;
  return briefing(report);
}
