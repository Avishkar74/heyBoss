// The Reports screen's data: pure functions of the collect() model. Every count, duration and verdict the page
// shows is a value made here; the page only draws it. Sentences are the dashboard's own (render.mjs).
import { createRequire } from "node:module";
import { isRecorded } from "./collect.mjs";
import { DOES_NOT_PROVE, notProvenSentence, provesSentence, rowReason, rowTitle, sizeText, verdictSentence } from "./render.mjs";

const chain = createRequire(import.meta.url)("./chain.js");

const SAFE_ID = /^[\w.-]+$/;
const ORDER = ["NOT COMPUTED", "FAIL", "SKIPPED"];
const PACKAGE_FILES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"]);
const CHORE_KEYS = { "docs-drift": "DOC", "dependency-watch": "DEPENDENCY" };

const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;
// The dashboard escapes its sentences for HTML; the page draws text, so undo exactly that escaping.
const unesc = (text) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
const nodeOf = (value) => (isRecorded(value) ? value : null);
const allEntries = (night) => night.rows.flatMap((row) => row.entries);

function toIso(now) {
  const date = new Date(now ?? Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

// Milliseconds from the night's first known start to its last record; null when that cannot be known.
function durationOf(night) {
  let from = null;
  if (isRecorded(night.session)) {
    from = Date.parse(night.start);
  } else {
    const starts = allEntries(night).map((e) => e.startedAt).filter(isRecorded).map((t) => Date.parse(t)).filter(Number.isFinite);
    if (starts[0] !== undefined) from = Math.min(...starts);
  }
  const ms = Date.parse(night.end) - from;
  return from !== null && Number.isFinite(ms) && ms > 0 ? ms : null;
}

// "bad" is a check that ran and failed. Not computed and unfinished are refusals, not failures: "warn" (amber on the page).
function toneOf(night) {
  const c = night.counts;
  if (allEntries(night).some((e) => e.conditions.some((cond) => cond.result === "FAIL"))) return "bad";
  if (c.notComputed > 0 || night.unfinished) return "warn";
  return c.kept > 0 && c.notProven === 0 ? "good" : "neutral";
}

// What kind of run a night was, from the run's own record. A run that never reached "done" was interrupted; one that
// finished within NIGHT_RUN_MS of its start is a test run (a compressed or short trial), a longer one is a night run;
// a night with no run record is a manual run.
export const NIGHT_RUN_MS = 3600000;
const KIND_LABELS = { night: "Night run", test: "Test run", interrupted: "Interrupted", manual: "Manual run" };
function kindOf(night) {
  const record = night.sessionRecord;
  if (!isRecorded(record)) return "manual";
  if (record.status !== "done") return "interrupted";
  const span = Date.parse(record.finishedAt) - Date.parse(record.createdAt);
  return Number.isFinite(span) && span >= NIGHT_RUN_MS ? "night" : "test";
}

// ---- pull request ------------------------------------------------------------------------------------
const PR_TEXT = /pull request #(\d+)|\/pull\/(\d+)/i;
const prNumberIn = (text) => {
  const found = typeof text === "string" ? PR_TEXT.exec(text) : null;
  return found ? Number(found[1] ?? found[2]) : null;
};

function pullRequestOf(night) {
  const entries = allEntries(night).sort((a, b) => b.seq - a.seq);
  const recorded = entries.find((e) => isRecorded(e.proposal));
  if (recorded) {
    const { number, url, closed } = recorded.proposal;
    const state = closed ? "closed" : "open";
    return { number, url: url ?? null, state, text: `Pull request #${number} ${state}` };
  }
  for (const entry of entries) {
    const texts = [entry.reason, ...entry.conditions.map((c) => c.evidence).filter(isRecorded)];
    const number = texts.map(prNumberIn).find((n) => n !== null);
    if (number !== undefined) return { number, url: null, state: "unknown", text: `Pull request #${number}` };
  }
  return null;
}

// ---- changes -------------------------------------------------------------------------------------------
// The first file a diff names: its "diff --git" line, else its "+++" line, else its "---" line.
function firstFile(text) {
  const lines = text.split("\n");
  for (const [prefix, pick] of [["diff --git a/", (rest) => rest.split(" b/")[0]], ["+++ b/", (rest) => rest], ["--- a/", (rest) => rest]]) {
    const line = lines.find((l) => l.startsWith(prefix));
    if (line) return pick(line.slice(prefix.length)).trim();
  }
  return "";
}

function keyOfFile(file) {
  const base = file.split("/").at(-1).toLowerCase();
  if (PACKAGE_FILES.has(base)) return "PACKAGE";
  if (/\.(?:md|txt)$/.test(base)) return "DOC";
  if (/\.(?:json|ya?ml|toml|ini)$/.test(base) || base.startsWith(".env")) return "CONFIG";
  if (/(?:^|\/)(?:tests?|__tests__)\//.test(file.toLowerCase()) || /[._-](?:test|spec)\./.test(base)) return "TEST";
  return "CODE";
}

export function changeKey(row) {
  if (row.kind === "skipped") return "SKIPPED";
  const entry = row.entries[0];
  if (Object.hasOwn(CHORE_KEYS, entry.chore)) return CHORE_KEYS[entry.chore];
  const file = isRecorded(entry.diff) ? firstFile(entry.diff.text) : "";
  return file === "" ? "CHANGE" : keyOfFile(file);
}

// One plain sentence per change, in the product's voice. The recorded reason stays in `reason` for the disclosure.
function summaryOf(row) {
  if (row.kind === "skipped") return `Looked at ${plural(row.candidates.length, "candidate")} and attempted none.`;
  const entry = row.entries[0];
  const bad = (result) => [...new Set(entry.conditions.filter((c) => c.result === result).map((c) => c.name))];
  const notComputed = entry.conditions.filter((c) => c.result === "NOT COMPUTED");
  const evidence = notComputed.map((c) => (isRecorded(c.evidence) ? c.evidence : "")).join(" ");
  const names = (list) => list.join(" and ");
  if (row.kind === "kept") {
    return notComputed.length === 0 ? "Kept: every check ran and passed." : `Kept, but ${names(bad("NOT COMPUTED"))} could not be computed, so it is not proven.`;
  }
  const failed = bad("FAIL");
  if (failed.length > 0) return `Discarded: ${names(failed)} failed.`;
  if (notComputed.length > 0) {
    if (/pull request/i.test(evidence)) return "No pull request was opened, so Sonar could not analyse this change, and a missing analysis counts as a refusal.";
    if (/token/i.test(evidence)) return "Sonar could not be reached because no access token is set, and a check that is not computed counts as a refusal.";
    return `Discarded: ${names(bad("NOT COMPUTED"))} could not be computed, and a check that is not computed counts as a refusal.`;
  }
  const reason = String(entry.reason ?? "");
  if (/build-failed/i.test(reason)) return "Discarded: the change did not build.";
  if (/changed nothing/i.test(reason)) return "Discarded: the builder changed nothing, so there was nothing to keep.";
  return "Discarded. The recorded reason is below.";
}

const changeOf = (row) => ({
  seq: row.entries[0].seq,
  key: changeKey(row),
  title: unesc(rowTitle(row)),
  outcome: row.kind,
  summary: summaryOf(row),
  reason: unesc(rowReason(row)),
  size: row.kind === "skipped" ? null : sizeText(row.entries[0]),
});

// ---- checks ---------------------------------------------------------------------------------------------
function checksOf(night) {
  const conditions = night.rows.filter((row) => row.kind !== "skipped").flatMap((row) => row.entries[0].conditions);
  const of = (result) => conditions.filter((c) => c.result === result);
  const attention = ORDER.flatMap((result) =>
    of(result).map((c) => ({ name: c.name, result: c.result, evidence: isRecorded(c.evidence) ? c.evidence : null })),
  );
  return {
    conditions,
    checks: {
      passed: of("PASS").length,
      failed: of("FAIL").length,
      notComputed: of("NOT COMPUTED").length,
      skipped: of("SKIPPED").length,
      attention,
      passedNames: of("PASS").map((c) => c.name),
    },
  };
}

function notComputedOf(night, conditions) {
  const count = night.counts.notComputed;
  if (count === 0) return null;
  const names = [...new Set(conditions.filter((c) => c.result === "NOT COMPUTED").map((c) => c.name))];
  return {
    count,
    text: count === 1 ? "1 check not computed" : `${count} checks not computed`,
    detail: `Not computed: ${names.join(", ")}. A check that is not computed counts as a refusal.`,
  };
}

// ---- chain and proof --------------------------------------------------------------------------------------
function chainOf(model) {
  const records = model.chain.length;
  const anchored = isRecorded(model.anchor);
  const result = chain.verifyChain(model.chain, anchored ? model.anchor : undefined);
  if (!result.ok) {
    const broken = chain.describeBreak(result);
    return { state: "broken", records, text: `${broken.heading} ${broken.body}` };
  }
  if (anchored) return { state: "verified", records, text: `Chain verified · ${plural(records, "record")}` };
  return { state: "unanchored", records, text: `Chain verifies, no anchor file · ${plural(records, "record")}` };
}

function anchorFact(model) {
  if (!isRecorded(model.anchor)) return null;
  const { anchor } = model;
  const matches = anchor.length === model.chain.length && model.chain.at(-1)?.hash === anchor.head;
  return `${plural(anchor.length, "record")} ending ${anchor.head}; ${matches ? "matches" : "differs from"} the root fingerprint`;
}

function proofOf(model, night) {
  const entries = allEntries(night);
  const first = entries[0];
  const last = entries.at(-1);
  const builders = [...new Set(entries.filter((e) => isRecorded(e.builder)).map((e) => e.builder.name))];
  const at = (e) => `record ${e.seq}, ${e.ts}`;
  return {
    proves: provesSentence(first),
    doesNotProve: DOES_NOT_PROVE,
    facts: [
      { key: "Repository", value: nodeOf(night.repo) },
      { key: "Base commit", value: nodeOf(night.base) },
      { key: "Builder", value: builders[0] === undefined ? null : builders.join(", ") },
      { key: "Agent version", value: nodeOf(night.agentVersion) },
      { key: "Policy", value: nodeOf(night.policy) },
      { key: "Run", value: isRecorded(night.session) ? night.session : "manual runs" },
      { key: "First record", value: at(first) },
      { key: "Last record", value: at(last) },
      { key: "Root fingerprint", value: model.chain.at(-1)?.hash ?? chain.GENESIS },
      { key: "Anchor", value: anchorFact(model) },
    ],
  };
}

// ---- the two public functions -----------------------------------------------------------------------------
export function reportList(model, { now } = {}) {
  const nights = [...model.nights].reverse().map((night) => {
    const pullRequest = night.counts.attempted === 0 ? null : pullRequestOf(night);
    return {
      id: night.id,
      date: night.date,
      start: night.start,
      kind: kindOf(night),
      kindLabel: KIND_LABELS[kindOf(night)],
      durationMs: durationOf(night),
      verdict: verdictSentence(night),
      kept: night.counts.kept,
      discarded: night.counts.discarded,
      notComputed: night.counts.notComputed,
      pullRequest,
    };
  });
  return { generatedAt: toIso(now), nights };
}

// null for an id that is not a night of the log.
export function reportDetail(model, id) {
  if (typeof id !== "string" || !SAFE_ID.test(id)) return null;
  const night = model.nights.find((n) => n.id === id);
  if (!night) return null;
  const c = night.counts;
  const empty = c.attempted === 0;
  const { conditions, checks } = checksOf(night);
  return {
    id: night.id,
    date: night.date,
    start: night.start,
    end: night.end,
    kind: kindOf(night),
    kindLabel: KIND_LABELS[kindOf(night)],
    durationMs: durationOf(night),
    chain: chainOf(model),
    verdict: { text: verdictSentence(night), tone: toneOf(night) },
    empty,
    tiles: { kept: c.kept, discarded: c.discarded, notProven: c.notProven, notProvenText: notProvenSentence(c) },
    pullRequest: empty ? null : pullRequestOf(night),
    changes: night.rows.map(changeOf),
    checks,
    notComputed: notComputedOf(night, conditions),
    proof: proofOf(model, night),
  };
}
