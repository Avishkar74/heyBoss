// Rules-only follow-up answers, built from the report object and nothing else, written to be read on a
// phone: plain ASCII, no markup, digits and file names as written, at most MAX_ANSWER characters. The
// one exception is the summary topic, which is the briefing exactly as the report command sends it.
// Record text is cleaned word by word, so no pattern here can backtrack over a long input.

import { groupRepeats, normalizeText, plainReason, rangeLabel, shortReason, stageNotPassed } from "../report/collapse.mjs";
import { chainStatus, renderPlainText } from "../report/morning.mjs";

export const UNKNOWN = "I don't have that.";
export const MAX_ANSWER = 700;
const REASON_WORDS = 14;
const HASH_CHARS = 12;

const REPLACEMENTS = new Map([
  ["\u2018", "'"], ["\u2019", "'"], ["\u201a", "'"], ["\u201c", '"'], ["\u201d", '"'], ["\u201e", '"'],
  ["\u2010", "-"], ["\u2011", "-"], ["\u2012", "-"], ["\u2013", "-"], ["\u2014", " - "], ["\u2015", " - "],
  ["\u2212", "-"], ["\u2026", "..."], ["\u2192", " to "], ["\u21d2", " to "], ["\u2190", " from "],
  ["\u2022", " "], ["\u00d7", " times "], ["\u2264", " at most "], ["\u2265", " at least "],
]);

const FILE_EXTENSIONS = new Set(["mjs", "cjs", "js", "ts", "json", "ndjson", "md", "py", "yml", "yaml", "txt", "log", "toml", "lock"]);
const LEADING = new Set(["(", "[", "{", '"', "'", "<"]);
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", '"', "'", ">"]);

// ---- cleaning record text ------------------------------------------------------------------

function toAscii(text) {
  let out = "";
  for (const char of String(text ?? "")) out += REPLACEMENTS.get(char) ?? char;
  return out.normalize("NFKD").replace(/\P{ASCII}/gu, "").replace(/(?!\n)\p{Cc}/gu, " ");
}

function withoutMarkup(text) {
  return text
    .replace(/!?\[([^\][]*)\]\([^()]*\)/g, "$1")
    .split("\n")
    .map((line) => line.trimStart().replace(/^(?:#{1,6}|[>+*-])\s+/, ""))
    .join(" ")
    .replace(/[`*~|]/g, "")
    // Brackets inside a path, as in app/[id]/page.js, are part of the name.
    .replace(/(?<![\w./\\])\[([^\][]*)\]/g, ", $1");
}

// A word as [punctuation before, the word itself, punctuation after].
function parts(token) {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING.has(token[start])) start += 1;
  while (end > start && TRAILING.has(token[end - 1])) end -= 1;
  return [token.slice(0, start), token.slice(start, end), token.slice(end)];
}

function trimUnderscores(word) {
  let start = 0;
  let end = word.length;
  while (start < end && word[start] === "_") start += 1;
  while (end > start && word[end - 1] === "_") end -= 1;
  return word.slice(start, end);
}

// The run id shapes the harness makes: <session>-c<n>, <timestamp>-<chore>, demo-<timestamp>.
function isRunShape(word) {
  if (/^demo-\d{14}$/.test(word) || /^\d{14}-[\w-]+$/.test(word)) return true;
  const at = word.lastIndexOf("-c");
  return at > 0 && /^\d+$/.test(word.slice(at + 2)) && /^[\w-]+$/.test(word.slice(0, at));
}

const isPath = (word) =>
  (word.includes("/") || word.includes("\\")) &&
  !["and/or", "n/a"].includes(word.toLowerCase()) &&
  !/^[\d/.]+$/.test(word) &&
  /\w/.test(word);

function isFileName(word) {
  const dot = word.lastIndexOf(".");
  return dot > 0 && FILE_EXTENSIONS.has(word.slice(dot + 1)) && /^[\w.-]+$/.test(word);
}

const isHash = (word) => word.length >= 32 || (word.length >= 7 && /\d/.test(word) && /[a-f]/i.test(word));

const isNamed = (word) => isPath(word) || isFileName(word);

// What is shown for one word of record text. File names and paths stay as written.
function shortWord(word, runIds) {
  if (word.startsWith("http://") || word.startsWith("https://")) return "a link";
  if (runIds.has(word) || isRunShape(word)) return "a run";
  if (isNamed(word)) return word;
  return word.replace(/\b[0-9a-f]{13,}\b/gi, (found) => (isHash(found) ? found.slice(0, HASH_CHARS) : found));
}

function shortened(text, runIds) {
  const out = [];
  const lastWord = () => out.at(-1)?.toLowerCase();
  for (const token of text.split(/\s+/)) {
    // Underscores are emphasis marks, except in a name such as __init__.py.
    const whole = parts(token);
    const [before, word, after] = isNamed(whole[1]) ? whole : parts(trimUnderscores(token));
    const replaced = word === "" ? "" : shortWord(word, runIds);
    if (replaced === "a run" && ["run", "session"].includes(lastWord())) out.pop();
    const next = `${before}${replaced}${after}`;
    if (next === "") continue;
    // Punctuation left on its own belongs to the word before it.
    if (/^[.,;:!?]/.test(next) && out.length > 0) out[out.length - 1] += next;
    else out.push(next);
  }
  return out.join(" ");
}

export function toSpeech(text, runIds = new Set()) {
  return shortened(withoutMarkup(toAscii(text)), runIds)
    .replace(/\b1 (\w+)\(s\)/g, "1 $1")
    .replaceAll("(s)", "s");
}

// ---- reading the report ----------------------------------------------------

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value.filter(isObject) : []);
const count = (report, key) => (Number.isInteger(report?.counts?.[key]) ? report.counts[key] : 0);
const section = (report, name) => listOf(report?.sections?.[name]);
const chainOf = (report) => report?.integrity?.chain ?? {};
const chainOk = (report) => chainOf(report).ok === true;

function runIdsOf(report) {
  const items = Object.keys(report?.sections ?? {}).flatMap((name) => section(report, name));
  const ids = [...items, ...listOf(report?.integrity?.attested)].map((entry) => entry.runId);
  ids.push(...listOf(report?.sessions).map((session) => session.sessionId));
  return new Set(ids.filter(Boolean).map(String));
}

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;

function trimEnd(text) {
  let end = text.length;
  while (end > 0 && " .,;:-".includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function sentence(text) {
  const body = trimEnd(text);
  if (!body) return "";
  // A file name that opens the sentence keeps its own case.
  const named = isNamed(parts(body.split(" ", 1)[0])[1]);
  return `${named ? body[0] : body[0].toUpperCase()}${body.slice(1)}.`;
}

// Clauses and the separators between them: [clause, separator, clause, ...].
const clauses = (text) => text.split(/(;\s|:\s|\.\s)/);
const firstWords = (text) => trimEnd(text.split(/\s+/).filter(Boolean).slice(0, REASON_WORDS).join(" "));

function labelOf(entry, runIds) {
  const name = entry.chore === "schedule" ? "session" : entry.chore || entry.title || "a run";
  return toSpeech(name, runIds);
}

// The first clause of the record's own reason, at most 14 words.
function rejectionReason(entry, runIds) {
  let text = String(entry.text ?? "");
  // With no failing stage the first clause only says that; the reason follows it.
  const prefix = "rejected with no gate stage failing; recorded reason: ";
  if (text.startsWith(prefix)) {
    const recorded = text.slice(prefix.length).trim();
    if (recorded !== "" && recorded !== "(none recorded)") text = recorded;
  }
  return firstWords(clauses(toSpeech(text, runIds))[0]) || "no reason recorded";
}

// Whole leading clauses up to 14 words.
function shortText(entry, runIds) {
  const pieces = clauses(toSpeech(entry.text, runIds));
  let out = pieces[0];
  for (let i = 1; i + 1 < pieces.length; i += 2) {
    const candidate = out + pieces[i] + pieces[i + 1];
    if (candidate.split(/\s+/).length > REASON_WORDS) break;
    out = candidate;
  }
  return firstWords(out);
}

function spokenItem(entry, runIds, reason) {
  const label = labelOf(entry, runIds);
  const body = reason ?? shortText(entry, runIds);
  if (body.toLowerCase().startsWith(label.toLowerCase())) return sentence(body);
  return sentence(body ? `${label}: ${body}` : label);
}

// Repeats told once: the first item of each group, followed by how often it happened.
function collapsed(entries, keyOf, tell) {
  return groupRepeats(entries, (entry) => normalizeText(JSON.stringify(keyOf(entry)))).map(({ first, count }) => {
    const line = tell(first);
    return count === 1 ? line : `${trimEnd(line)}, ${count} times.`;
  });
}

const sameItem = (entry) => [entry.chore, entry.title, entry.text];
const sameRejection = (entry) => [entry.chore, entry.title, shortReason(entry)];

// The briefing's own chain line.
const chainLine = (report) => toAscii(chainStatus(report));
const allMatch = (report) => listOf(report?.integrity?.attested).every((entry) => entry.matches);

// ---- the answers -----------------------------------------------------------
// Each builder gives { header, items, after }: only items are cut to keep the answer short.

const reply = (header, items = [], after = []) => ({ header, items, after });

// "cycles 1-18", or "" when the run ids carry no cycle numbers.
function cyclesOf(items) {
  const range = rangeLabel(items.map((entry) => entry.runId));
  return range.startsWith("cycle") ? range : "";
}

const nameOf = (entry, runIds) => trimEnd(toSpeech(entry.title || entry.chore || "a run", runIds));

// The rejections, one line per distinct change and reason, with how many records were left without a reason.
function rejections(report, runIds) {
  const entries = section(report, "rejected");
  const total = Math.max(count(report, "rejected"), entries.length);
  const groups = groupRepeats(entries, (entry) => normalizeText(JSON.stringify(sameRejection(entry))));
  // With one group the leading total is its count.
  const told = groups.map(({ first, count, items }) => {
    const times = groups.length > 1 && count > 1 ? `${count} times` : "";
    const lead = [nameOf(first, runIds), times, cyclesOf(items)].filter(Boolean).join(", ");
    return `${lead}, because ${plainReason(first)}.`;
  });
  return { total, told, unexplained: total - entries.length };
}

function rejected(report, runIds) {
  const { total, told, unexplained } = rejections(report, runIds);
  if (!total) return reply("Nothing was rejected.");
  return reply(
    `${total} rejected${told.length ? ":" : "."}`,
    told,
    unexplained > 0 ? [sentence(`${plural(unexplained, "rejection")} with no reason recorded`)] : [],
  );
}

// "Nothing needs you" is only said with its reason: what would have needed a person, and why nothing did. Refusals by the
// gate are the gate doing its job, so they ask nothing of the reader, but they are still named so the answer agrees
// with the counts on the page.
function nothingNeedsYou(report, runIds) {
  // With no runs there is nothing to explain.
  if (!count(report, "runs")) return "Nothing needs you.";
  const would = "A run that failed or did not finish, or a chain that does not verify, would need you";
  const { total, told } = rejections(report, runIds);
  const chain = chainOk(report) ? "the chain verified" : "";
  const none = ["no run failed", "none was left unfinished", chain].filter(Boolean);
  const nonePhrase = none.length > 1 ? `${none.slice(0, -1).join(", ")} and ${none.at(-1)}` : none[0];
  if (!total) return `Nothing needs you. ${would}; ${nonePhrase}.`;
  const reason = told.length === 1 ? ` The reason: ${trimEnd(told[0].replace(/^[^]*?, because /, ""))}.` : "";
  return `Nothing needs you. The gate refused ${total} ${total === 1 ? "change" : "changes"} and kept none, which is the gate doing its job, not a decision left to you.${reason} ${would}; ${nonePhrase}.`;
}

function needsHuman(report, runIds) {
  // A rejected run is told under "rejected" and "why", not again here.
  const entries = section(report, "needsHuman").filter((entry) => !entry.absorbed);
  if (!entries.length) return reply(nothingNeedsYou(report, runIds));
  return reply(
    `${plural(entries.length, "thing")} ${entries.length === 1 ? "needs" : "need"} you:`,
    collapsed(entries, sameItem, (entry) => spokenItem(entry, runIds)),
  );
}

function wentWrong(report, runIds) {
  const entries = section(report, "wentWrong");
  const after = ["failed", "incomplete"]
    .filter((key) => count(report, key))
    .map((key) => sentence(plural(count(report, key), `${key} run`)));
  if (entries.length) {
    return reply(
      `${plural(entries.length, "thing")} went wrong:`,
      collapsed(entries, sameItem, (entry) => spokenItem(entry, runIds)),
      after,
    );
  }
  if (after.length) return reply("", [], after);
  // A refusal is not a failure, but it is not "nothing": say what the gate did and that no change was kept.
  const { total, told } = rejections(report, runIds);
  if (!total) return reply("Nothing went wrong.");
  const lead = `No run failed and none was left unfinished, but the gate refused ${total} ${total === 1 ? "change" : "changes"} and no change was kept:`;
  return reply(lead, told);
}

function changed(report, runIds) {
  const entries = section(report, "changed");
  const total = Math.max(count(report, "accepted"), entries.length);
  if (!total) {
    const refused = Math.max(count(report, "rejected"), section(report, "rejected").length);
    return reply(refused ? `No change was kept: the gate rejected ${refused === 1 ? "the 1 change" : `all ${refused} changes`}.` : "No accepted changes are recorded.");
  }
  return reply(
    `${sentence(plural(total, "change")).slice(0, -1)} ${total === 1 ? "was" : "were"} accepted.`,
    entries.map((entry) => spokenItem(entry, runIds, firstWords(toSpeech(entry.title, runIds)))),
  );
}

// Why a group was rejected, in plain words, from the first stage that did not pass.
function reasonSentence(entry, runIds) {
  const stage = stageNotPassed(entry);
  if (!stage) return `because of this recorded reason: ${rejectionReason(entry, runIds)}`;
  return `because ${plainReason(entry)}`;
}

// The evidence for a whole group, said once: stages, attestation range, first and last commit.
function evidenceSentences(entries) {
  const out = [];
  const stages = entries[0].evidence?.gateStages ?? [];
  if (stages.length) out.push(`Gate stages: ${stages.map((s) => `${s.name} ${s.status}`).join(", ")}.`);
  const seqs = entries.map((entry) => entry.evidence?.attestationSeq).filter(Number.isInteger);
  if (seqs.length) {
    const low = Math.min(...seqs);
    const high = Math.max(...seqs);
    out.push(low === high ? `Attestation ${low}.` : `Attestations ${low} to ${high}.`);
  }
  const commits = entries.map((entry) => entry.evidence?.commit).filter(Boolean).map((commit) => String(commit).slice(0, 12));
  if (commits.length === 1) out.push(`Commit ${commits[0]}.`);
  else if (commits.length > 1) out.push(`First commit ${commits[0]}, last commit ${commits.at(-1)}.`);
  return out;
}

// The most repeated rejection, explained once. Chain state always closes the answer.
function why(report, runIds, max) {
  const groups = groupRepeats(section(report, "rejected"), (entry) => normalizeText(JSON.stringify(sameRejection(entry))));
  const tail = chainOk(report) && allMatch(report) ? "Chain verified." : chainLine(report);
  if (!groups.length) {
    const { header, items, after } = wentWrong(report, runIds);
    return fit(["Nothing was rejected.", header], items, [...after, tail], max);
  }
  const [top] = [...groups].sort((a, b) => b.count - a.count);
  const times = top.count === 1 ? "once" : `${top.count} times`;
  const range = cyclesOf(top.items);
  const cycles = range ? `, ${range}` : "";
  const body = [
    `${nameOf(top.first, runIds)} was rejected ${times}${cycles}, ${trimEnd(reasonSentence(top.first, runIds))}.`,
    ...evidenceSentences(top.items),
  ].join(" ");
  const more = groups.length > 1 ? ` And ${groups.length - 1} more.` : "";
  const room = max - tail.length - more.length - 1;
  const kept = body.length <= room ? body : `${trimEnd(body.slice(0, room - 3))}...`;
  return cut(`${toAscii(kept)} ${tail}${more}`, max);
}

const BUILDERS = { rejected, needsHuman, wentWrong, changed };

// First match wins.
const TOPICS = [
  ["why", /\bwhy\b/],
  ["rejected", /\brejected\b/],
  ["needsHuman", /\bneeds? (?:a )?human\b|\bneeds? me\b/],
  ["wentWrong", /\bwent wrong\b/],
  ["changed", /\bwhat(?: has|'s)? changed\b|\baccepted\b/],
  ["chain", /\bintegrity\b|\bchain\b|\bverified\b/],
  // Last, so a question that also names one of the topics above gets that answer.
  ["summary", /\b(?:hi|hello|hey|status|summary|summari[sz]e|overview|report|update|morning)\b/],
  ["summary", /\b(?:what happened|how did it go|how did last night go|how was the night|what's the news|tell me everything)\b/],
  ["summary", /\b(?:simply|explain|tldr|tl;dr|in short|short version|in a nutshell|the gist|so what)\b/],
  ["summary", /\b(?:in (?:simple|plain) words|plain english|what does (?:that|this|it) mean)\b/],
];

/** The topic a question asks about, or null. */
export function topicOf(question) {
  const asked = String(question ?? "").toLowerCase().replaceAll("\u2019", "'").replace(/\s+/g, " ");
  return TOPICS.find(([, pattern]) => pattern.test(asked))?.[0] ?? null;
}

function cut(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 3);
  const space = head.lastIndexOf(" ");
  return `${trimEnd(space > 0 ? head.slice(0, space) : head)}...`;
}

// As many whole items as fit, then how many were left out; the lines after them are always kept.
function fit(lead, items, after, max) {
  const join = (shown) => {
    const left = items.length - shown;
    return [...lead, ...items.slice(0, shown), left > 0 ? `And ${left} more.` : "", ...after]
      .filter(Boolean)
      .join(" ");
  };
  let shown = 0;
  while (shown < items.length && join(shown + 1).length <= max) shown += 1;
  return cut(join(shown), max);
}

export function answerQuestion(question, report) {
  const topic = topicOf(question);
  if (topic === null) return UNKNOWN;
  if (topic === "summary") return renderPlainText(report);
  // A fallback report's note closes every answer; the answer is what gets shortened to make room for it.
  if (typeof report?.note !== "string") return topicAnswer(topic, report, MAX_ANSWER);
  return `${topicAnswer(topic, report, MAX_ANSWER - report.note.length - 2)}\n\n${report.note}`;
}

const FACTS = [
  ["What changed", "changed"],
  ["What was rejected", "rejected"],
  ["Why", "why"],
  ["What went wrong", "wentWrong"],
  ["What needs a person", "needsHuman"],
  ["Integrity chain", "chain"],
];

/** The report's own answer to each usual question, one labelled line each: what the model answers from. */
export function reportFacts(report) {
  return FACTS.map(([label, topic]) => `${label}: ${topicAnswer(topic, report, MAX_ANSWER)}`).join("\n");
}

function topicAnswer(topic, report, max) {
  if (topic === "chain") return cut(chainLine(report), max);
  if (topic === "why") return why(report, runIdsOf(report), max);
  const { header, items, after } = BUILDERS[topic](report, runIdsOf(report));
  const lead = [count(report, "runs") === 0 ? "There were no runs recorded." : "", header];
  return fit(lead, items, chainOk(report) ? after : [...after, chainLine(report)], max);
}
