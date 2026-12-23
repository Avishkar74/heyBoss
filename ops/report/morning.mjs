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
import { buildBriefing, chainStatus, renderBriefingText } from "./briefing.mjs";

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

// The rotation's note of which chore ran and which is next. It asks nothing of anyone, so the report
// leaves it to the cycle log.
const ROTATION_ANNOUNCEMENT = / ran \S+ this cycle; \S+ comes next$/;

// What a detector had to tell a person that is no candidate, once each however many runs said it.
function detectorNotes(runs) {
  const seen = new Map();
  for (const run of runs) {
    for (const event of eventsNamed(run.log, "chore_note")) {
      const { text } = event;
      if (typeof text !== "string" || text === "" || ROTATION_ANNOUNCEMENT.test(text)) continue;
      if (!seen.has(text)) seen.set(text, run);
    }
  }
  return [...seen].map(([text, run]) => ({ ...item(run.runId, run.chore, null, text, run.evidence), found: true }));
}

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
      // The pull request the attestation records, or null (older entries have none).
      proposal: isObject(attestation?.proposal) ? { ...attestation.proposal } : null,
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

// The publisher's own refusal to write a protected branch. The cycle finished and the gate ruled; only
// the optional publish step declined, so it is a flag to change and not something that went wrong.
const PROTECTED_REFUSAL = /refusing to publish to protected branch (\S+)/;

// A protected-branch refusal is told once per branch for the whole session. Any other publish failure is
// told for its cycle, as needing a human and as gone wrong.
function publishItems(publishFailed, make) {
  const needsHuman = [];
  const wentWrong = [];
  const declined = new Map();
  for (const [cycle, message] of publishFailed) {
    const branch = PROTECTED_REFUSAL.exec(message ?? "")?.[1];
    if (branch) {
      declined.set(branch, (declined.get(branch) ?? 0) + 1);
      continue;
    }
    const text = `publish failed for cycle ${cycle}: ${message ?? "(no message recorded)"}`;
    needsHuman.push(make(text));
    wentWrong.push(make(text));
  }
  for (const [branch, count] of declined) {
    const cycles = count === 1 ? "1 cycle" : `${count} cycles`;
    needsHuman.push(make(`publish declined for ${cycles}: the publish step was pointed at protected branch ${branch}, so nothing was written`));
  }
  return { needsHuman, wentWrong };
}

function sessionItems(session, loadedRunIds) {
  const needsHuman = [];
  const wentWrong = [];
  const make = (text) => item(session.sessionId, SESSION_CHORE, "session", text);
  if (session.changedFiles.length > 0) needsHuman.push(make(changedText(session.changedFiles)));
  const publish = publishItems(session.publishFailed, make);
  needsHuman.push(...publish.needsHuman);
  wentWrong.push(...publish.wentWrong);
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

  sections.needsHuman.push(...detectorNotes(runs));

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
// It leads with what is shown (the run or session, its id and its times) and says, quietly and last, that the last
// overnight window held nothing: that changes how the reader takes "last night", so it stays, but it does not lead.
export const FALLBACK_NOTE_START = "Showing the most recent ";
const fallbackNote = (kind, id, when) =>
  `${FALLBACK_NOTE_START}${kind}, ${String(id).replace(/[^\x21-\x7e]/g, "")}, ${when} UTC; nothing ran in the last overnight window.`;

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
// The sentences and the structured briefing live in briefing.mjs; the text below reads from them.
export { chainStatus };

// Removes control characters (all but the line feed) and the invisible bidirectional marks that can
// disguise text. Everything else is left character for character.
export function stripControls(text) {
  return String(text ?? "").replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, "");
}

function renderWith(report, sourcesOf) {
  // A delivery test goes through the same notifiers as a report, but is only its one line.
  if (typeof report?.testMessage === "string") return `${report.testMessage}\n`;
  // The window note, when the report fell back to an earlier session or run, is a footnote after the briefing.
  return renderBriefingText(buildBriefing({ report, ...sourcesOf }));
}

export function renderPlainText(report) {
  return renderWith(report, {});
}

// The report's own night only: no mail or calendar text, even when the report object carries `sources`.
// This is the text the model answer path reads.
export function renderOvernightText(report) {
  return renderWith(report, { sources: [] });
}
