// Reads the attestation log and the run files into a typed model. It adds no judgement of its own: a field the
// record does not hold becomes NOT_RECORDED, and a malformed one stops the build with file and field named.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const NOT_RECORDED = Object.freeze({ recorded: false });
export const isRecorded = (value) => value !== NOT_RECORDED && value?.recorded !== false;

export const RESULTS = Object.freeze({ unavailable: "NOT COMPUTED", failed: "FAIL", skipped: "SKIPPED", passed: "PASS" });
const RESULT_ORDER = ["NOT COMPUTED", "FAIL", "SKIPPED", "PASS"];
const DECISIONS = new Set(["accept", "reject", "all-skipped"]);
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[\w.-]+$/;
// Night boundary: 12:00 IST is 06:30 UTC.
const NIGHT_SHIFT_MS = 6.5 * 60 * 60 * 1000;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value !== "";
const orNotRecorded = (value) => (value === undefined || value === null || value === "" ? NOT_RECORDED : value);

function need(condition, where, field, expected) {
  if (!condition) throw new Error(`${where}: field "${field}" ${expected}`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: field "(document)" is not readable JSON (${error.message})`);
  }
}

function readEntries(file) {
  const entries = [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      entries.push({ raw: JSON.parse(line), where: `${file} line ${i + 1}` });
    } catch (error) {
      throw new Error(`${file} line ${i + 1}: field "(line)" is not JSON (${error.message})`);
    }
  });
  return entries;
}

function checkGate(gate, where) {
  need(isObject(gate), where, "gate", "must be an object");
  need(typeof gate.pass === "boolean", where, "gate.pass", "must be true or false");
  need(isText(gate.digest), where, "gate.digest", "must be a string");
  need(Array.isArray(gate.stages) && gate.stages.length > 0, where, "gate.stages", "must be a non-empty array");
  gate.stages.forEach((stage, i) => {
    need(isText(stage?.name), where, `gate.stages[${i}].name`, "must be a string");
    need(Object.hasOwn(RESULTS, stage.status), where, `gate.stages[${i}].status`, "must be passed, failed, unavailable or skipped");
    need(stage.detail === undefined || typeof stage.detail === "string", where, `gate.stages[${i}].detail`, "must be a string");
  });
}

function checkSkipped(skipped, where) {
  need(Array.isArray(skipped), where, "skipped", "must be an array");
  skipped.forEach((item, i) => {
    need(isText(item?.id), where, `skipped[${i}].id`, "must be a string");
    need(isText(item?.reason), where, `skipped[${i}].reason`, "must be a string");
  });
}

function checkEntry(raw, where) {
  need(isObject(raw), where, "(entry)", "must be an object");
  need(Number.isInteger(raw.seq) && raw.seq >= 0, where, "seq", "must be a whole number");
  need(isText(raw.ts) && !Number.isNaN(Date.parse(raw.ts)), where, "ts", "must be a timestamp");
  need(HEX64.test(raw.prev), where, "prev", "must be 64 hex characters");
  need(HEX64.test(raw.hash), where, "hash", "must be 64 hex characters");
  need(isText(raw.runId) && SAFE_ID.test(raw.runId) && !raw.runId.startsWith("."), where, "runId", "must be a plain name");
  need(isText(raw.chore), where, "chore", "must be a string");
  need(DECISIONS.has(raw.decision), where, "decision", "must be accept, reject or all-skipped");
  need(isText(raw.reason), where, "reason", "must be a string");
  if (raw.decision === "all-skipped") {
    checkSkipped(raw.skipped, where);
    return;
  }
  need(isText(raw.candidate?.id), where, "candidate.id", "must be a string");
  need(isText(raw.candidate?.title), where, "candidate.title", "must be a string");
  need(raw.gate !== undefined, where, "gate", "is missing");
  need(raw.decision !== "accept" || raw.gate !== null, where, "gate", "is required for an accepted change");
  if (raw.gate !== null) checkGate(raw.gate, where);
}

// Stable sort, so conditions with the same result keep the order the gate ran them in.
function conditions(gate) {
  if (!gate) return [];
  return gate.stages
    .map((stage) => ({
      name: stage.name,
      result: RESULTS[stage.status],
      command: NOT_RECORDED,
      evidence: orNotRecorded(stage.detail),
    }))
    .sort((a, b) => RESULT_ORDER.indexOf(a.result) - RESULT_ORDER.indexOf(b.result));
}

function patchFields(raw, runDir) {
  const empty = { diff: NOT_RECORDED, files: NOT_RECORDED, added: NOT_RECORDED, removed: NOT_RECORDED };
  if (!isObject(raw.patch)) return empty;
  const count = (value) => (Number.isInteger(value) ? value : NOT_RECORDED);
  const { files, added, removed, sha256 } = raw.patch;
  const result = {
    ...empty,
    files: count(Array.isArray(files) ? files.length : files),
    added: count(added),
    removed: count(removed),
  };
  const file = path.join(runDir, "change.patch");
  if (!fs.existsSync(file)) return result;
  const bytes = fs.readFileSync(file);
  result.diff = {
    text: bytes.toString("utf8"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    recordedSha256: orNotRecorded(sha256),
  };
  return result;
}

function runFiles(runDir) {
  const present = (name) => (fs.existsSync(path.join(runDir, name)) ? path.join(runDir, name) : NOT_RECORDED);
  const state = present("state.json");
  if (isRecorded(state)) readJson(state);
  return { state, log: present("log.ndjson"), report: present("report.md") };
}

// The recorded pull request: { number, url, closed, branchDeleted }, or NOT_RECORDED.
function proposalOf(raw) {
  const p = raw.proposal;
  if (!isObject(p) || !Number.isInteger(p.number)) return NOT_RECORDED;
  const url = typeof p.url === "string" && p.url.startsWith("https://") && !/\s/.test(p.url) ? p.url : null;
  return { number: p.number, url, closed: p.closed === true, branchDeleted: p.branchDeleted === true };
}

// When the run folder says the run was created, or NOT_RECORDED.
function startedAtOf(run) {
  if (!isRecorded(run.state)) return NOT_RECORDED;
  const created = readJson(run.state)?.createdAt;
  return isText(created) && !Number.isNaN(Date.parse(created)) ? created : NOT_RECORDED;
}

function toEntry({ raw }, index, runsDir) {
  const runDir = path.join(runsDir, raw.runId);
  const entry = {
    index,
    seq: raw.seq,
    ts: raw.ts,
    prev: raw.prev,
    hash: raw.hash,
    runId: raw.runId,
    chore: raw.chore,
    decision: raw.decision,
    reason: raw.reason,
    candidateId: orNotRecorded(raw.candidate?.id),
    title: orNotRecorded(raw.candidate?.title),
    baseCommit: orNotRecorded(raw.baseCommit),
    commit: orNotRecorded(raw.commit),
    branch: orNotRecorded(raw.branch),
    builder: orNotRecorded(raw.builder),
    review: orNotRecorded(raw.review),
    gate: raw.gate ? { pass: raw.gate.pass, digest: raw.gate.digest } : NOT_RECORDED,
    conditions: conditions(raw.gate),
    skipped: (raw.skipped ?? []).map(({ id, reason }) => ({ id, reason })),
    reasonAt: NOT_RECORDED,
    appliedAt: NOT_RECORDED,
    restoredAt: NOT_RECORDED,
    recordedAt: raw.ts,
    ...patchFields(raw, runDir),
    run: runFiles(runDir),
  };
  // Not enumerable: the dashboard inlines each night as JSON and its pages must stay byte-identical.
  const hidden = (value) => ({ value, enumerable: false, configurable: true, writable: true });
  Object.defineProperties(entry, { proposal: hidden(proposalOf(raw)), startedAt: hidden(startedAtOf(entry.run)) });
  return entry;
}

// The schedule session a runId of the form <session>-c<N> belongs to, or "".
export function sessionOf(runId) {
  const at = runId.lastIndexOf("-c");
  return at > 0 && /^\d+$/.test(runId.slice(at + 2)) ? runId.slice(0, at) : "";
}

export const nightDate = (ts) => new Date(Date.parse(ts) + 5.5 * 3600000 - 12 * 3600000).toISOString().slice(0, 10);

function sessionRecord(session, runsDir) {
  const file = session && path.join(runsDir, session, "state.json");
  if (!file || !fs.existsSync(file)) return NOT_RECORDED;
  const state = readJson(file);
  need(isObject(state), file, "(document)", "must be an object");
  need(isText(state.status), file, "status", "must be a string");
  need(state.createdAt === undefined || !Number.isNaN(Date.parse(state.createdAt)), file, "createdAt", "must be a timestamp");
  const failedCycle = Object.entries(state.steps ?? {}).some(
    ([name, step]) => name.startsWith("cycle-") && step?.result?.ok === false,
  );
  const record = { status: state.status, finished: state.status === "done" && !failedCycle, createdAt: orNotRecorded(state.createdAt) };
  // Not enumerable, like proposal and startedAt: the dashboard pages must stay byte-identical.
  Object.defineProperty(record, "finishedAt", { value: orNotRecorded(state.finishedAt), enumerable: false, configurable: true, writable: true });
  return record;
}

function skippedGroup(entries) {
  const byId = new Map();
  for (const entry of entries) {
    for (const { id, reason } of entry.skipped) {
      const item = byId.get(id) ?? { id, reasons: [], records: [] };
      if (!item.reasons.includes(reason)) item.reasons.push(reason);
      item.records.push(entry.seq);
      byId.set(id, item);
    }
  }
  return [...byId.values()];
}

// Changes in record order; all-skipped records collapse into one row placed where the first one was.
function rows(entries) {
  const list = [];
  let group;
  for (const entry of entries) {
    if (entry.decision !== "all-skipped") {
      list.push({ kind: entry.decision === "accept" ? "kept" : "discarded", entries: [entry] });
    } else if (group) {
      group.entries.push(entry);
    } else {
      group = { kind: "skipped", entries: [entry] };
      list.push(group);
    }
  }
  if (group) group.candidates = skippedGroup(group.entries);
  return list;
}

const hasHole = (entry) => entry.conditions.some((c) => c.result === "NOT COMPUTED");

function counts(entries, session) {
  const attempted = entries.filter((e) => e.decision !== "all-skipped");
  const kept = attempted.filter((e) => e.decision === "accept");
  const all = attempted.flatMap((e) => e.conditions);
  const unfinished = isRecorded(session) && !session.finished;
  const keptUnproven = kept.filter(hasHole).length;
  return {
    attempted: attempted.length,
    kept: kept.length,
    discarded: attempted.length - kept.length,
    keptUnproven,
    // How many candidates an unfinished run never reached is not in the record.
    unexamined: unfinished ? NOT_RECORDED : 0,
    notProven: keptUnproven,
    conditions: all.length,
    notComputed: all.filter((c) => c.result === "NOT COMPUTED").length,
  };
}

function toNight({ id, session, entries }, runsDir) {
  const record = sessionRecord(session, runsDir);
  const times = entries.map((e) => e.ts).sort((a, b) => Date.parse(a) - Date.parse(b));
  const start = isRecorded(record) && isRecorded(record.createdAt) ? record.createdAt : times[0];
  const base = entries.find((e) => isRecorded(e.baseCommit));
  return {
    id,
    session: session || NOT_RECORDED,
    date: nightDate(start),
    start,
    end: times.at(-1),
    base: base ? base.baseCommit : NOT_RECORDED,
    repo: NOT_RECORDED,
    agentVersion: NOT_RECORDED,
    policy: NOT_RECORDED,
    sessionRecord: record,
    unfinished: isRecorded(record) && !record.finished,
    counts: counts(entries, record),
    rows: rows(entries),
  };
}

function groupNights(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const session = sessionOf(entry.runId);
    const id = session || nightDate(entry.ts);
    const key = `${session ? "s" : "m"}:${id}`;
    const group = groups.get(key) ?? { id, session, entries: [] };
    group.entries.push(entry);
    groups.set(key, group);
  }
  const list = [...groups.values()];
  need(new Set(list.map((g) => g.id)).size === list.length, "attestation log", "runId", "gives two nights the same id");
  return list;
}

function readAnchor(file) {
  if (!fs.existsSync(file)) return NOT_RECORDED;
  const anchor = readJson(file);
  need(Number.isInteger(anchor?.length) && anchor.length > 0, file, "length", "must be a positive whole number");
  need(HEX64.test(anchor.head), file, "head", "must be 64 hex characters");
  return { length: anchor.length, head: anchor.head };
}

export function collect({ runsDir, attestationsFile = path.join(runsDir, "attestations.jsonl") }) {
  const read = readEntries(attestationsFile);
  for (const { raw, where } of read) checkEntry(raw, where);
  const entries = read.map((item, i) => toEntry(item, i, runsDir));
  const nights = groupNights(entries)
    .map((group) => toNight(group, runsDir))
    .sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
  return { chain: read.map((item) => item.raw), anchor: readAnchor(`${attestationsFile}.head`), entries, nights };
}
