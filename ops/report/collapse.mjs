// Collapsing repeated outcomes: grouping, a key that ignores ids, and short labels for what was
// grouped. General on purpose: nothing here knows what any unit of work does. Every pattern is linear.

const TOKEN = /[\w./-]+/g;
const WORD = /[\w-]+/g;
const BRANCH_PREFIX = "nightshift/";

/** Groups items by keyOf, keeping the order in which each key was first seen. */
export function groupRepeats(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { key, items: [item] });
  }
  return [...groups.values()].map(({ key, items: members }) => ({
    key,
    count: members.length,
    items: members,
    first: members[0],
    last: members.at(-1),
  }));
}

// The run id shapes: <session>-c<n>, <timestamp>-<name>, demo-<timestamp>.
function isRunId(word) {
  if (/^demo-\d{14}$/.test(word) || /^\d{14}-/.test(word)) return true;
  const at = word.lastIndexOf("-c");
  return at > 0 && /^\d+$/.test(word.slice(at + 2));
}

const isHash = (word) => /^[0-9a-f]{7,}$/i.test(word) && (word.length >= 32 || (/\d/.test(word) && /[a-f]/i.test(word)));

// Hands every branch name, run id and hash in the text to `name`, which says what stands for it.
function replaceIds(text, name) {
  return text.replace(TOKEN, (token) => {
    let end = token.length;
    while (end > 0 && "./".includes(token[end - 1])) end -= 1;
    const body = token.slice(0, end);
    const after = token.slice(end);
    if (body.startsWith(BRANCH_PREFIX)) return `${name("branch", body)}${after}`;
    return token.replace(WORD, (word) => {
      if (isRunId(word)) return name("run", word);
      return isHash(word) ? name("hash", word) : word;
    });
  });
}

/** Replaces times, branch names, run ids, hashes, cycle and sequence numbers with fixed placeholders. */
export function normalizeText(text) {
  const timeless = String(text ?? "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "<time>");
  return replaceIds(timeless, (kind) => `<${kind}>`).replace(/\b(cycle|seq)([ -])\d+/g, "$1$2<n>");
}

/** One short line of plain ASCII with no hashes or branch names, cut at a word within max characters. */
export function plainLine(text, max = 80) {
  const ascii = String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "");
  const words = { branch: "a branch", run: "a run", hash: "" };
  const clean = replaceIds(ascii, (kind) => words[kind]).split(" ").filter(Boolean).join(" ");
  if (clean.length <= max) return clean;
  const head = clean.slice(0, max + 1);
  const space = head.lastIndexOf(" ");
  return head.slice(0, space > 0 ? space : max);
}

/** "cycles 1-4, 6" when every id ends in -c<N> and no number repeats, else up to three ids. */
export function rangeLabel(runIds) {
  const ids = [...new Set((runIds ?? []).filter(Boolean).map(String))];
  if (ids.length === 0) return "";
  const numbers = ids.map((id) => {
    const match = /-c(\d+)$/.exec(id);
    return match ? Number(match[1]) : null;
  });
  if (numbers.includes(null) || new Set(numbers).size !== numbers.length) {
    const more = ids.length - 3;
    return `${ids.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  }
  numbers.sort((a, b) => a - b);
  const ranges = [];
  for (const n of numbers) {
    const range = ranges.at(-1);
    if (range && n === range[1] + 1) range[1] = n;
    else ranges.push([n, n]);
  }
  const spans = ranges.map(([from, to]) => (from === to ? String(from) : `${from}-${to}`));
  return `${numbers.length === 1 ? "cycle" : "cycles"} ${spans.join(", ")}`;
}

/** The first gate stage in an item's evidence that did not pass, or null. */
export function stageNotPassed(entry) {
  const stages = Array.isArray(entry?.evidence?.gateStages) ? entry.evidence.gateStages : [];
  return stages.find((stage) => stage?.status !== "passed") ?? null;
}

// Why a run was rejected, as a person would say it, by the first gate stage that did not pass.
const PLAIN_REASONS = new Map([
  ["static-analysis unavailable", "Sonar had no pull request to analyse, and a missing analysis counts as a refusal"],
  ["tests failed", "its tests failed"],
  ["scope failed", "it touched files it was not allowed to touch"],
  ["setup failed", "the install step failed"],
  ["chore-checks failed", "the chore's own checks failed"],
]);

/** The plain phrase for a rejection; never the recorded reason itself. */
export function plainReason(entry) {
  const stage = stageNotPassed(entry);
  if (stage) {
    const key = `${stage.name} ${stage.status}`;
    return PLAIN_REASONS.get(key) ?? plainLine(key);
  }
  const recorded = String(entry?.reason ?? "");
  if (/^build\b/i.test(recorded)) return "the build did not succeed";
  if (/^review\b/i.test(recorded)) return "the review turned it down";
  return "no check failed, so ask me why";
}

/** "<stage> <status>" from the evidence, else the first 80 characters of the recorded reason. */
export function shortReason(entry) {
  const stage = stageNotPassed(entry);
  if (stage) return plainLine(`${stage.name} ${stage.status}`);
  const text = String(entry?.text ?? "");
  const marker = "recorded reason: ";
  const at = text.indexOf(marker);
  const recorded = entry?.reason ?? (at === -1 ? text : text.slice(at + marker.length));
  return plainLine(recorded) || "no reason recorded";
}
