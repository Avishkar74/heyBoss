// Rules-only follow-up answers, built from the report object and nothing else. A port of
// voice/answers.py and the helpers it takes from voice/briefing.py, written to be read on a phone:
// plain ASCII, no markup, at most MAX_ANSWER characters. Record text is cleaned word by word, so no
// pattern here can backtrack over a long input.

export const UNKNOWN = "I don't have that.";
export const MAX_ANSWER = 700;
const REASON_WORDS = 14;
const MAX_PROBLEM = 200;

const ONES = (
  "zero one two three four five six seven eight nine ten eleven twelve thirteen " +
  "fourteen fifteen sixteen seventeen eighteen nineteen"
).split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

const REPLACEMENTS = new Map([
  ["\u2018", "'"], ["\u2019", "'"], ["\u201a", "'"], ["\u201c", '"'], ["\u201d", '"'], ["\u201e", '"'],
  ["\u2010", "-"], ["\u2011", "-"], ["\u2012", "-"], ["\u2013", "-"], ["\u2014", " - "], ["\u2015", " - "],
  ["\u2212", "-"], ["\u2026", "..."], ["\u2192", " to "], ["\u21d2", " to "], ["\u2190", " from "],
  ["\u2022", " "], ["\u00d7", " times "], ["\u2264", " at most "], ["\u2265", " at least "],
]);

const FILE_EXTENSIONS = new Set(["mjs", "cjs", "js", "ts", "json", "ndjson", "md", "py", "yml", "yaml", "txt", "log", "toml", "lock"]);
const HASH_LABELS = new Set(["commit", "sha", "head", "hash"]);
const LEADING = new Set(["(", "[", "{", '"', "'", "<"]);
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", '"', "'", ">"]);

export function numberWords(n) {
  if (!(n >= 0 && n <= 99)) return String(n);
  if (n < 20) return ONES[n];
  const ones = n % 10;
  return TENS[Math.floor(n / 10) - 2] + (ones ? `-${ONES[ones]}` : "");
}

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
    .replace(/\[([^\][]*)\]/g, ", $1");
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

// The short word that stands for one word of record text; "" drops it.
function shortWord(word, runIds) {
  if (word.startsWith("http://") || word.startsWith("https://")) return "a link";
  if (runIds.has(word) || isRunShape(word)) return "a run";
  if (isPath(word)) {
    return word.split(/[\\/]/).some((piece) => runIds.has(piece) || isRunShape(piece)) ? "a run" : "a file";
  }
  if (isFileName(word)) return "a file";
  return word.replace(/\b[0-9a-f]{7,}\b/gi, (found) => (isHash(found) ? "" : found));
}

function shortened(text, runIds) {
  const out = [];
  const lastWord = () => out.at(-1)?.toLowerCase();
  for (const token of text.split(/\s+/)) {
    const [before, word, after] = parts(trimUnderscores(token));
    let replaced = word === "" ? "" : shortWord(word, runIds);
    if (replaced === "a run" && ["run", "session"].includes(lastWord())) out.pop();
    // "at commit abc1234" says nothing aloud, so the label goes with the hash.
    if (/^[0-9a-f]{7,64}$/i.test(word) && HASH_LABELS.has(lastWord())) {
      out.pop();
      if (lastWord() === "at") out.pop();
      replaced = "";
    }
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
    .replaceAll("(s)", "s")
    .replace(/(?<=\d),(?=\d{3}\b)/g, "")
    .replace(/(?<![A-Za-z0-9.])\d+(?![A-Za-z0-9]|\.\d)/g, (digits) => numberWords(Number(digits)));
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

const plural = (n, one) => `${numberWords(n)} ${n === 1 ? one : `${one}s`}`;

function trimEnd(text) {
  let end = text.length;
  while (end > 0 && " .,;:-".includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function sentence(text) {
  const body = trimEnd(text);
  return body ? `${body[0].toUpperCase()}${body.slice(1)}.` : "";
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

function chainLine(report) {
  if (chainOk(report)) return "The integrity chain is verified.";
  const problem = firstWords(clauses(toSpeech(chainOf(report).problem, runIdsOf(report)))[0]);
  return ["The integrity chain is NOT verified.", sentence(problem.slice(0, MAX_PROBLEM)), "This briefing cannot be trusted."]
    .filter(Boolean)
    .join(" ");
}

// ---- the answers -----------------------------------------------------------
// Each builder gives { header, items, after }: only items are cut to keep the answer short.

const reply = (header, items = [], after = []) => ({ header, items, after });

function rejected(report, runIds) {
  const entries = section(report, "rejected");
  const total = Math.max(count(report, "rejected"), entries.length);
  if (!total) return reply("Nothing was rejected.");
  const unexplained = total - entries.length;
  return reply(
    `${sentence(plural(total, "run")).slice(0, -1)} ${total === 1 ? "was" : "were"} rejected.`,
    entries.map((entry) => spokenItem(entry, runIds, rejectionReason(entry, runIds))),
    unexplained > 0 ? [sentence(`${plural(unexplained, "rejection")} with no reason recorded`)] : [],
  );
}

function needsHuman(report, runIds) {
  const entries = section(report, "needsHuman");
  if (!entries.length) return reply("Nothing is listed as needing a human.");
  return reply(
    `${sentence(plural(entries.length, "item")).slice(0, -1)} ${entries.length === 1 ? "needs" : "need"} a human.`,
    entries.map((entry) => spokenItem(entry, runIds)),
  );
}

function wentWrong(report, runIds) {
  const entries = section(report, "wentWrong");
  const after = ["failed", "incomplete"]
    .filter((key) => count(report, key))
    .map((key) => sentence(plural(count(report, key), `${key} run`)));
  if (entries.length) {
    return reply(
      `${sentence(plural(entries.length, "thing")).slice(0, -1)} went wrong.`,
      entries.map((entry) => spokenItem(entry, runIds)),
      after,
    );
  }
  return after.length ? reply("", [], after) : reply("Nothing is recorded as gone wrong.");
}

function changed(report, runIds) {
  const entries = section(report, "changed");
  const total = Math.max(count(report, "accepted"), entries.length);
  if (!total) return reply("No accepted changes are recorded.");
  return reply(
    `${sentence(plural(total, "change")).slice(0, -1)} ${total === 1 ? "was" : "were"} accepted.`,
    entries.map((entry) => spokenItem(entry, runIds, firstWords(toSpeech(entry.title, runIds)))),
  );
}

const BUILDERS = { rejected, needsHuman, wentWrong, changed };

// First match wins.
const TOPICS = [
  ["rejected", /\brejected\b/],
  ["needsHuman", /\bneeds? (?:a )?human\b|\bneeds? me\b/],
  ["wentWrong", /\bwent wrong\b/],
  ["changed", /\bwhat(?: has|'s)? changed\b|\baccepted\b/],
  ["chain", /\bintegrity\b|\bchain\b|\bverified\b/],
];

/** The topic a question asks about, or null. */
export function topicOf(question) {
  const asked = String(question ?? "").toLowerCase().replaceAll("\u2019", "'");
  return TOPICS.find(([, pattern]) => pattern.test(asked))?.[0] ?? null;
}

function cut(text) {
  if (text.length <= MAX_ANSWER) return text;
  const head = text.slice(0, MAX_ANSWER - 3);
  const space = head.lastIndexOf(" ");
  return `${trimEnd(space > 0 ? head.slice(0, space) : head)}...`;
}

// As many whole items as fit, then how many were left out; the lines after them are always kept.
function fit(lead, items, after) {
  const join = (shown) => {
    const left = items.length - shown;
    return [...lead, ...items.slice(0, shown), left > 0 ? `And ${numberWords(left)} more.` : "", ...after]
      .filter(Boolean)
      .join(" ");
  };
  let shown = 0;
  while (shown < items.length && join(shown + 1).length <= MAX_ANSWER) shown += 1;
  return cut(join(shown));
}

export function answerQuestion(question, report) {
  const topic = topicOf(question);
  if (topic === null) return UNKNOWN;
  if (topic === "chain") return cut(chainLine(report));
  const { header, items, after } = BUILDERS[topic](report, runIdsOf(report));
  const lead = [count(report, "runs") === 0 ? "There were no runs recorded." : "", header];
  return fit(lead, items, chainOk(report) ? after : [...after, chainLine(report)]);
}
