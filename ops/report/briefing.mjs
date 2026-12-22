// The structured briefing: what a person reads first, as data, with a source for every line.
// Pure and synchronous: it reads a report object and the already collected source results, and
// nothing else. No line's text comes from a model, and a line whose source cannot be found in the
// inputs is dropped rather than shown.
//
// Shape: { generatedAt, window, note, verdict: { text, tone },
//          sections: [ { id, title, lines: [ { text, source: { kind, label, ref }, summary? } ], card? } ],
//          unavailable: [ { kind, status: "failed" | "skipped", reason } ] }
//
// A line with `summary: true` speaks for the whole section (a total, or that there is nothing) and stands above
// its rows. Its source kind is "source": the ref names the source that was read, not one message or event.
// So a source that was read and is empty has a section that says so; one that was not read has no section and
// is in `unavailable`, with the reason.
//
// The "yesterday" section is there when the caller passes `work`, what git says about the day before (yesterday.mjs).
// `reading: true` on it means there are commits to read, so the page may ask for the model's reading of them; the
// reading itself is never part of the briefing. A line with `more: true` may be folded away.
//
// The "overnight" section may carry `card`, the facts the Today page prints (it never computes a
// count itself). It is data for the page only: renderBriefingText ignores it. It is omitted when all
// of its members would be null, and a member whose source does not resolve is dropped to null:
//   card: { pullRequest: null | { number, url, state: "open" | "closed", label, more, source },
//           checks:      null | { passed, failed, notComputed, total, source },
//           notComputed: null | { count, text, detail, source } }
// A source is { kind, label, ref } as for a line.
import { groupRepeats, normalizeText, plainLine, plainReason, rangeLabel } from "./collapse.mjs";
import { yesterdayLines } from "./yesterday.mjs";

const MAX_GROUPS = 5;
const MAX_NEEDS = 3;
const MAX_SENDERS = 5;
const MAX_HIGHLIGHTS = 5;
const SUBJECT_MAX = 100;
const FOUND_MAX = 400;
const CHAIN_FILE = "attestations.jsonl";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const ASK_LINE = "Ask me why it was rejected, what needs a human, or what went wrong, for the evidence.";
const DECISION_WORDS = { accept: "accepted", reject: "rejected" };

// The fixed list that makes a mail message a highlight (whole words, case-insensitive).
export const HIGHLIGHT_WORDS = Object.freeze([
  "urgent",
  "asap",
  "deadline",
  "due",
  "overdue",
  "action required",
  "invoice",
  "payment",
  "security alert",
  "verify",
  "interview",
  "offer",
  "expires",
]);
const HIGHLIGHT_PATTERN = new RegExp(`\\b(?:${HIGHLIGHT_WORDS.join("|")})\\b`, "i");

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const listIn = (report, key) => (Array.isArray(report?.sections?.[key]) ? report.sections[key].filter(isObject) : []);
const numberOf = (report, key) => (Number.isInteger(report?.counts?.[key]) ? report.counts[key] : 0);
const decisionOf = (entry) => entry.decision ?? /^decision ([\w-]+)/.exec(entry.text ?? "")?.[1] ?? "unknown";
const reasonFor = (entry) => (decisionOf(entry) === "reject" ? plainReason(entry) : "");
const titleOf = (entry) => plainLine(entry.title ?? entry.chore ?? "no candidate picked");
const runsWord = (n) => (n === 1 ? "run" : "runs");

// ---- the sentences of the repo's night (moved here from morning.mjs, word for word) -----------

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

export function verdict(report) {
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

export function countsLine(report) {
  const parts = ["runs", "accepted", "rejected"].map((key) => `${key} ${numberOf(report, key)}`);
  for (const key of ["failed", "incomplete", "resumed"]) {
    if (numberOf(report, key) > 0) parts.push(`${key} ${numberOf(report, key)}`);
  }
  return `${parts.join(", ")}.`;
}

// One { text, runId } per group of identical attempts; runId is the group's first run.
export function attemptLines(entries) {
  const groups = groupRepeats(entries, (entry) =>
    JSON.stringify([entry.chore, entry.title, decisionOf(entry), reasonFor(entry)]),
  );
  const lines = groups.slice(0, MAX_GROUPS).map(({ first, count, items }) => {
    const decision = DECISION_WORDS[decisionOf(first)] ?? decisionOf(first);
    const times = count === 1 ? "once" : `${count} times`;
    const reason = reasonFor(first);
    const range = rangeLabel(items.map((entry) => entry.runId));
    return { text: `- ${titleOf(first)}: ${decision} ${times}${reason ? ` (${reason})` : ""}${range ? `, ${range}` : ""}`, runId: first.runId };
  });
  const hidden = groups.length - MAX_GROUPS;
  if (hidden > 0) lines.push({ text: `and ${hidden} more ${hidden === 1 ? "group" : "groups"}`, runId: groups[MAX_GROUPS].first.runId });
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
export function needLine(entry) {
  const words = needWords(normalizeText(entry.text));
  const id = String(entry.runId ?? "").replace(/[^\x21-\x7e]/g, "");
  if (entry.title !== "session" || !id) return words;
  return words.replace(/^session (?=has no recorded end|ended with)/, () => `session ${id} `);
}

// One { text, runId } per distinct sentence, with a count when it stands for more than one item.
export function countedLines(label, entries, words) {
  const groups = groupRepeats(entries, words);
  const lines = groups.slice(0, MAX_NEEDS).map(({ key, count, first }) => ({
    text: `${label}: ${key}${count > 1 ? ` (x${count})` : ""}.`,
    runId: first.runId,
  }));
  if (groups.length > MAX_NEEDS) {
    lines.push({ text: `${label}: and ${groups.length - MAX_NEEDS} more.`, runId: groups[MAX_NEEDS].first.runId });
  }
  return lines;
}

export function recoveredLine(entries) {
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

// ---- pull requests ---------------------------------------------------------------------------

const printable = (text) => String(text ?? "").replace(/[^\x21-\x7e]/g, "");

function proposalOf(entry) {
  const proposal = entry?.evidence?.proposal;
  const seq = entry?.evidence?.attestationSeq;
  if (!isObject(proposal) || !Number.isInteger(proposal.number) || !Number.isInteger(seq)) return null;
  const url = printable(proposal.url);
  if (url === "") return null;
  const rawUrl = typeof proposal.url === "string" ? proposal.url : "";
  return { number: proposal.number, url, rawUrl, closed: proposal.closed === true, seq };
}

// One line per outcome (open, or opened and closed); several runs with the same outcome share a line.
function proposalLines(entries) {
  const found = entries.map((entry) => proposalOf(entry)).filter(Boolean);
  return groupRepeats(found, (proposal) => proposal.closed).map(({ first, count }) => {
    const sentence = first.closed
      ? `Pull request #${first.number} was opened to get an analysis and closed: ${first.url}`
      : `Pull request #${first.number} is open for you to review and merge: ${first.url}`;
    return { text: count > 1 ? `${sentence} (x${count})` : sentence, seq: first.seq };
  });
}

// The pull request and check facts of the night, for the page. Sources are checked by the caller.
function cardOf(ran, label) {
  const found = ran.map((entry) => proposalOf(entry)).filter(Boolean);
  let pullRequest = null;
  if (found.length > 0) {
    const top = found.reduce((best, next) => (next.seq > best.seq ? next : best));
    if (top.rawUrl.startsWith("https://") && !/\s/.test(top.rawUrl)) {
      const state = top.closed ? "closed" : "open";
      pullRequest = {
        number: top.number,
        url: top.rawUrl,
        state,
        label: `Pull request #${top.number} ${state}`,
        more: found.length - 1,
        source: { kind: "attestation", label: `Attestation ${top.seq}`, ref: String(top.seq) },
      };
    }
  }

  const counts = { passed: 0, failed: 0, unavailable: 0 };
  const names = [];
  let firstRun = null;
  let firstUnavailable = null;
  for (const entry of ran) {
    const stages = Array.isArray(entry.evidence?.gateStages) ? entry.evidence.gateStages.filter(isObject) : [];
    if (stages.length > 0 && firstRun === null) firstRun = entry.runId;
    for (const stage of stages) {
      if (!Object.hasOwn(counts, stage.status)) continue;
      counts[stage.status] += 1;
      if (stage.status === "unavailable") {
        if (firstUnavailable === null) firstUnavailable = entry.runId;
        const name = String(stage.name ?? "");
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  const total = counts.passed + counts.failed + counts.unavailable;
  let checks = null;
  let notComputed = null;
  if (total > 0) {
    checks = {
      passed: counts.passed,
      failed: counts.failed,
      notComputed: counts.unavailable,
      total,
      source: { kind: "run", label, ref: firstRun },
    };
    if (counts.unavailable > 0) {
      const n = counts.unavailable;
      notComputed = {
        count: n,
        text: n === 1 ? "1 check not computed" : `${n} checks not computed`,
        detail: `Not computed: ${names.join(", ")}. A check that is not computed counts as a refusal.`,
        source: { kind: "run", label, ref: firstUnavailable },
      };
    }
  }
  return { pullRequest, checks, notComputed };
}

// ---- mail and calendar -----------------------------------------------------------------------

const idAfter = (ref, prefix) => (typeof ref === "string" && ref.startsWith(prefix) && ref.length > prefix.length ? ref.slice(prefix.length) : null);

function trimQuotes(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '"') start += 1;
  while (end > start && text[end - 1] === '"') end -= 1;
  return text.slice(start, end).trim();
}

// `Name <a@b.c>` and `"Name" <a@b.c>` give name and address; a bare address is both.
function senderParts(who) {
  const raw = typeof who === "string" ? who.trim() : "";
  const open = raw.lastIndexOf("<");
  if (open >= 0 && raw.endsWith(">")) {
    const address = raw.slice(open + 1, -1).trim();
    const name = trimQuotes(raw.slice(0, open).trim());
    return { name: name || address || "(unknown)", address, raw };
  }
  return { name: raw || "(unknown)", address: raw, raw };
}

const subjectOf = (text) => {
  const at = text.indexOf(" — ");
  return at === -1 ? text : text.slice(0, at);
};

const cut = (text, max) => {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
};

const timeValue = (message) => (Number.isFinite(message.at) ? message.at : Number.NEGATIVE_INFINITY);
// Newest first; equal or unknown times keep the order the source gave.
const newer = (a, b) => timeValue(b) - timeValue(a) || a.index - b.index;

function messagesOf(result) {
  if (result?.status !== "ok" || !Array.isArray(result.items)) return [];
  return result.items
    .filter(isObject)
    .map((entry, index) => ({
      id: idAfter(entry.ref, "gmail:"),
      sender: senderParts(entry.who),
      text: typeof entry.text === "string" ? entry.text : "",
      at: Date.parse(entry.at ?? ""),
      index,
    }))
    .filter((message) => message.id !== null)
    .sort(newer);
}

// The day ahead: the calendar source returns events from now to the next 24 hours, in its own range.
function eventsOf(result) {
  if (result?.status !== "ok" || !Array.isArray(result.items)) return [];
  return result.items
    .filter(isObject)
    .map((entry) => ({ id: idAfter(entry.ref, "calendar:"), at: entry.at, who: typeof entry.who === "string" ? entry.who : "", text: String(entry.text ?? "") }))
    .filter((event) => event.id !== null);
}

function clockFormatter(timeZone) {
  const make = (zone) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  let format;
  try {
    format = make(timeZone);
  } catch {
    format = make("UTC");
  }
  return (ms) => {
    const parts = format.formatToParts(new Date(ms));
    const part = (type) => parts.find((p) => p.type === type)?.value ?? "00";
    return `${part("hour")}:${part("minute")}`;
  };
}

function calendarText(event, clock) {
  if (/^\d{4}-\d\d-\d\d$/.test(String(event.at ?? "").trim())) return `All day: ${event.text}`;
  const ms = Date.parse(event.at ?? "");
  return Number.isFinite(ms) ? `${clock(ms)} ${event.text}` : event.text;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// A line about everything a source returned: no single item is its source, the source itself is.
const summaryLine = (text, label, name) => ({ text, summary: true, source: { kind: "source", label, ref: name } });
const readAndEmpty = (result) => result?.status === "ok" && Array.isArray(result.items) && result.items.length === 0;

function yourDay(events, result, clock) {
  if (readAndEmpty(result)) return [summaryLine("Nothing is scheduled in the next 24 hours.", "Calendar", "calendar")];
  return events.map((event) => ({ text: calendarText(event, clock), source: { kind: "calendar", label: "Calendar", ref: event.id } }));
}

function whileYouSlept(messages, result) {
  if (readAndEmpty(result)) return [summaryLine("No messages arrived while you slept.", "Mail", "gmail")];
  if (messages.length === 0) return [];
  const mail = (text, ref) => ({ text, source: { kind: "mail", label: "Mail", ref } });
  const partial = /not shown/i.test(String(result?.reason ?? ""));
  const lines = [summaryLine(`${partial ? "at least " : ""}${plural(messages.length, "message")} while you slept.`, "Mail", "gmail")];
  const senders = new Map();
  for (const message of messages) {
    const key = message.sender.name.toLowerCase();
    const known = senders.get(key);
    if (known) known.count += 1;
    else senders.set(key, { name: message.sender.name, count: 1, newest: message });
  }
  const ranked = [...senders.values()].sort((a, b) => b.count - a.count || newer(a.newest, b.newest));
  for (const sender of ranked.slice(0, MAX_SENDERS)) lines.push(mail(`${sender.name}: ${plural(sender.count, "message")}`, sender.newest.id));
  const rest = ranked.slice(MAX_SENDERS);
  if (rest.length > 0) {
    const newest = rest.map((sender) => sender.newest).sort(newer)[0];
    lines.push(mail(`and ${plural(rest.length, "more sender")}`, newest.id));
  }
  return lines;
}

// Highlights, by a fixed rule and never by a model. A message is a highlight when EITHER (a) its
// sender's address or display name equals the organizer of any calendar item in this briefing
// (case-insensitive), OR (b) its subject or snippet contains, as whole words and case-insensitively,
// one of HIGHLIGHT_WORDS. Newest first, at most MAX_HIGHLIGHTS.
function highlights(messages, events) {
  const organizers = new Set(events.map((event) => event.who.trim().toLowerCase()).filter(Boolean));
  const isHighlight = (message) => {
    const { name, address, raw } = message.sender;
    if ([name, address, raw].some((value) => value && organizers.has(value.toLowerCase()))) return true;
    return HIGHLIGHT_PATTERN.test(message.text);
  };
  return messages
    .filter(isHighlight)
    .slice(0, MAX_HIGHLIGHTS)
    .map((message) => ({
      text: `${message.sender.name}: ${cut(subjectOf(message.text), SUBJECT_MAX)}`,
      source: { kind: "mail", label: "Mail", ref: message.id },
    }));
}

// ---- the briefing ----------------------------------------------------------------------------

const dayOf = (value) => {
  const ms = Date.parse(value ?? "");
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
};

const stamp = (value) => {
  const ms = Date.parse(value ?? "");
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : null;
};

const isoOf = (value) => {
  const ms = typeof value === "function" ? Date.parse(value()) : value instanceof Date ? value.getTime() : Date.parse(value ?? "");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

function knownRunIds(report) {
  const ids = new Set();
  for (const entry of Array.isArray(report?.integrity?.attested) ? report.integrity.attested : []) {
    if (isObject(entry) && typeof entry.runId === "string") ids.add(entry.runId);
  }
  for (const entry of listIn(report, "ran")) if (typeof entry.runId === "string") ids.add(entry.runId);
  for (const entry of Array.isArray(report?.sessions) ? report.sessions : []) {
    if (isObject(entry) && typeof entry.sessionId === "string") ids.add(entry.sessionId);
  }
  return ids;
}

function tone(report, text) {
  const chainOk = report?.integrity?.chain?.ok === true;
  // "bad" is a run that failed or a chain that does not verify. A run that did not finish, or checks that were not
  // computed, are refusals, not failures: "warn" (amber on the page).
  if (!chainOk || numberOf(report, "failed") > 0 || text === "The report could not be built.") return "bad";
  if (numberOf(report, "incomplete") > 0) return "warn";
  return numberOf(report, "accepted") > 0 ? "good" : "neutral";
}

function overnight(report, runIds, label) {
  const resolvable = (entry) => typeof entry.runId === "string" && runIds.has(entry.runId);
  const ran = listIn(report, "ran").filter(resolvable);
  const needs = listIn(report, "needsHuman").filter((entry) => !entry.briefed && !entry.found).filter(resolvable);
  const found = listIn(report, "needsHuman").filter((entry) => entry.found).filter(resolvable);
  const wrong = listIn(report, "wentWrong").filter(resolvable);
  const recovered = listIn(report, "recovered").filter(resolvable);
  const lines = [];
  const run = (text, ref) => lines.push({ text, source: { kind: "run", label, ref } });

  if (ran.length > 0) run(countsLine(report), ran[0].runId);

  const chain = report?.integrity?.chain ?? {};
  const entries = Number.isInteger(chain.entries) ? chain.entries : 0;
  if (entries > 0 || chain.ok !== true) {
    const head = typeof chain.head === "string" && chain.head !== "" ? chain.head.slice(0, 12) : CHAIN_FILE;
    lines.push({ text: chainStatus(report), source: { kind: "chain", label: `Chain, ${entries} records`, ref: head } });
  }

  for (const line of attemptLines(ran)) run(line.text, line.runId);

  for (const line of proposalLines(ran)) {
    lines.push({ text: line.text, source: { kind: "attestation", label: `Attestation ${line.seq}`, ref: String(line.seq) } });
  }

  // Each in full and never folded into "and 2 more": nothing else on the page says it.
  for (const entry of found) run(`Needs you: ${plainLine(entry.text, FOUND_MAX)}.`, entry.runId);

  const counted = [
    ...countedLines("Needs you", needs, needLine),
    ...countedLines("Went wrong", wrong, (entry) => plainLine(normalizeText(entry.text).replace(/<\w+>/g, "(id)"), 100)),
  ];
  for (const line of counted) run(line.text, line.runId);
  if (recovered.length > 0) run(recoveredLine(recovered), recovered[0].runId);
  return { lines, card: cardOf(ran, label) };
}

const emptyVerdict = (window) =>
  `Nothing was recorded for ${stamp(window?.since) ?? "unbounded"} to ${stamp(window?.until) ?? "unbounded"}.`;

const machineZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function buildBriefing({ report, sources = report?.sources ?? [], work, timeZone = machineZone(), now } = {}) {
  const results = (Array.isArray(sources) ? sources : []).filter(isObject);
  const resultOf = (name) => results.find((entry) => entry.source === name);
  const unavailable = [];
  for (const [name, kind] of [["calendar", "calendar"], ["gmail", "mail"]]) {
    const result = resultOf(name);
    if (result?.status === "failed" || result?.status === "skipped") {
      unavailable.push({ kind, status: result.status, reason: String(result.reason ?? result.status) });
    }
  }

  if (work?.status === "failed") unavailable.push({ kind: "repo", status: "failed", reason: work.reason });
  const worked = work?.status === "ok" ? work : null;

  const runIds = knownRunIds(report);
  const window = { since: report?.window?.since ?? null, until: report?.window?.until ?? null };
  const day = dayOf(window.until ?? report?.generatedAt ?? window.since);
  const label = day ? `Night report, ${day}` : "Night report";

  const events = eventsOf(resultOf("calendar"));
  const clock = clockFormatter(timeZone);
  const messages = messagesOf(resultOf("gmail"));

  const night = overnight(report, runIds, label);
  const candidates = [
    {
      id: "yourDay",
      title: "Your day",
      lines: yourDay(events, resultOf("calendar"), clock),
    },
    { id: "whileYouSlept", title: "While you slept", lines: whileYouSlept(messages, resultOf("gmail")) },
    { id: "highlights", title: "Highlights", lines: highlights(messages, events) },
    { id: "yesterday", title: "Yesterday", lines: worked ? yesterdayLines(worked) : [], ...(worked?.commits.length > 0 ? { reading: true } : {}) },
    { id: "overnight", title: "Overnight", lines: night.lines },
  ];

  // A line exists only if its source does: the ref has to resolve against the inputs.
  const known = {
    run: runIds,
    attestation: new Set(
      listIn(report, "ran").map((entry) => entry.evidence?.attestationSeq).filter(Number.isInteger).map(String),
    ),
    calendar: new Set(events.map((event) => event.id)),
    mail: new Set(messages.map((message) => message.id)),
    source: new Set([...results.filter((entry) => entry.status === "ok").map((entry) => entry.source), ...(worked ? ["git"] : [])]),
    repo: new Set(worked ? [worked.repo] : []),
    commit: new Set(worked ? [...worked.commits, worked.last].filter(Boolean).map((commit) => commit.sha) : []),
  };
  const chainRef = typeof report?.integrity?.chain?.head === "string" && report.integrity.chain.head !== "" ? report.integrity.chain.head.slice(0, 12) : CHAIN_FILE;
  const resolves = ({ source }) => (source.kind === "chain" ? source.ref === chainRef : known[source.kind]?.has(source.ref) === true);
  const sections = candidates
    .map((section) => ({ ...section, lines: section.lines.filter(resolves) }))
    .filter((section) => section.lines.length > 0);
  const card = Object.fromEntries(
    Object.entries(night.card).map(([key, member]) => [key, member && resolves(member) ? member : null]),
  );
  if (Object.values(card).some(Boolean)) {
    const section = sections.find((entry) => entry.id === "overnight");
    if (section) section.card = card;
  }

  const generatedAt = report?.generatedAt ?? isoOf(now);
  const note = typeof report?.note === "string" ? report.note : null;
  if (sections.length === 0) {
    return { generatedAt, window, note, verdict: { text: emptyVerdict(window), tone: "neutral" }, sections: [], unavailable };
  }
  const text = verdict(report);
  return { generatedAt, window, note, verdict: { text, tone: tone(report, text) }, sections, unavailable };
}

const KIND_NAMES = { mail: "Mail", calendar: "Calendar", repo: "Repository" };

// Why a source has no section: it was tried and failed, or it was not read at all.
export const unavailableLine = (entry) =>
  `${KIND_NAMES[entry.kind] ?? entry.kind} ${entry.status === "skipped" ? "was not read" : "could not be read"}: ${entry.reason}.`;

// The text a person reads on a phone: the verdict, every section's lines, then the ask line.
// Titles are printed only when there is more than one section. The empty case is its verdict, and why a source was not read.
export function renderBriefingText(briefing) {
  const sections = Array.isArray(briefing?.sections) ? briefing.sections : [];
  const lines = [String(briefing?.verdict?.text ?? "")];
  if (sections.length > 0) {
    for (const section of sections) {
      if (sections.length > 1) lines.push(section.title);
      for (const line of section.lines) lines.push(line.text);
    }
    lines.push(ASK_LINE);
  }
  for (const entry of Array.isArray(briefing?.unavailable) ? briefing.unavailable : []) lines.push(unavailableLine(entry));
  const text = `${lines.join("\n")}\n`;
  // The window note, when the report fell back to an earlier session or run, is a footnote.
  return typeof briefing?.note === "string" ? `${text.trimEnd()}\n\n${briefing.note}` : text;
}
