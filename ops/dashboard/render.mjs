// Server-side rendering of one night's page. Every region is in the HTML; page.js only selects and recomputes.
import { createRequire } from "node:module";
import { isRecorded } from "./collect.mjs";

const chain = createRequire(import.meta.url)("./chain.js");

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const WORDS = { kept: "Kept", discarded: "Discarded" };
const RESULT_CLASS = { "NOT COMPUTED": "is-nc", FAIL: "is-fail", SKIPPED: "is-skipped", PASS: "is-pass" };

export const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
const shown = (value) => (isRecorded(value) ? esc(value) : "not recorded");
const short = (value, length = 7) => (isRecorded(value) ? esc(String(value).slice(0, length)) : "not recorded");
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const inlineJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

const ist = (ts) => new Date(Date.parse(ts) + 5.5 * 3600000);
const clock = (ts, length = 5) => ist(ts).toISOString().slice(11, 11 + length);
const day = (date) => {
  const d = new Date(`${date}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};
const stamp = (ts) => `${day(ist(ts).toISOString().slice(0, 10))} ${clock(ts, 8)} IST`;

function duration(start, end) {
  const seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${seconds % 60}s`;
}

function countsSentence(c, skippedCount) {
  if (c.attempted === 0) {
    return `Nothing was changed: ${plural(skippedCount, "candidate")} examined and skipped, so no gate conditions were evaluated.`;
  }
  const outcome = c.kept === 0
    ? `Nothing was kept from ${plural(c.attempted, "attempted change")}`
    : `Kept ${c.kept} of ${plural(c.attempted, "attempted change")}`;
  const hole = c.keptUnproven > 0 ? `, ${c.keptUnproven} of them unproven` : "";
  const gate = c.conditions === 0
    ? "no gate conditions were evaluated"
    : `${c.notComputed} of ${plural(c.conditions, "gate condition")} could not be computed`;
  return `${outcome}${hole}; ${gate}.`;
}

export function verdictSentence(night) {
  const skipped = night.rows.find((row) => row.kind === "skipped")?.candidates.length ?? 0;
  const sentence = countsSentence(night.counts, skipped);
  if (!night.unfinished) return sentence;
  return `The run did not finish. ${sentence} How many candidates were never examined is not recorded.`;
}

export function gateSummary(conditions) {
  const parts = [["PASS", "passed"], ["FAIL", "failed"], ["NOT COMPUTED", "not computed"], ["SKIPPED", "skipped"]]
    .map(([result, word]) => [conditions.filter((c) => c.result === result).length, word])
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`);
  return `${plural(conditions.length, "condition")}. ${parts.join(", ")}.`;
}

function verdictLine(kind, conditions) {
  if (conditions.length === 0) return "0 gate conditions evaluated: the run ended before the gate.";
  const n = (result) => conditions.filter((c) => c.result === result).length;
  const parts = [`${n("PASS")} of ${plural(conditions.length, "gate condition")} passed`];
  if (n("FAIL") > 0) parts.push(`${n("FAIL")} failed`);
  if (n("NOT COMPUTED") > 0) parts.push(`${n("NOT COMPUTED")} could not be computed`);
  if (n("SKIPPED") > 0) parts.push(`${n("SKIPPED")} skipped`);
  return `${parts.join(", ")}.`;
}

const GLYPHS = {
  kept: '<circle cx="8" cy="8" r="6" fill="currentColor"/>',
  discarded: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4 12L12 4" stroke="currentColor" stroke-width="1.5"/>',
  skipped: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="3 2.4"/>',
};
const LABELS = { kept: "Kept", discarded: "Discarded", skipped: "Examined, not attempted" };
const glyph = (kind) =>
  `<svg class="glyph glyph-${kind}" viewBox="0 0 16 16" role="img" aria-label="${LABELS[kind]}">${GLYPHS[kind]}</svg>`;

const records = (row) => row.entries.map((e) => e.seq).join(", ");
const lastIndex = (row) => Math.max(...row.entries.map((e) => e.index));
const cardId = (row) => `card-${row.entries[0].index}`;

export function rowTitle(row) {
  if (row.kind === "skipped") return `${plural(row.candidates.length, "candidate")} examined and skipped`;
  return `${WORDS[row.kind]}: ${shown(row.entries[0].title)}`;
}

export function rowReason(row) {
  if (row.kind !== "skipped") return esc(row.entries[0].reason);
  return esc([...new Set(row.candidates.flatMap((c) => c.reasons))].join("; "));
}

export function sizeText(entry) {
  if (!isRecorded(entry.files) && !isRecorded(entry.added) && !isRecorded(entry.removed)) return "not recorded";
  const files = isRecorded(entry.files) ? plural(entry.files, "file") : "files not recorded";
  const added = isRecorded(entry.added) ? `+${entry.added}` : "added not recorded";
  const removed = isRecorded(entry.removed) ? `−${entry.removed}` : "removed not recorded";
  return `${files} · ${added} ${removed}`;
}

function listRow(row, position, brokenAt) {
  const unverified = brokenAt >= 0 && lastIndex(row) >= brokenAt;
  const size = row.kind === "skipped" ? "not attempted" : sizeText(row.entries[0]);
  const numbers = row.entries.length > 2 ? `${row.entries[0].seq}–${row.entries.at(-1).seq}` : records(row);
  return `<li class="item${unverified ? " unverified" : ""}" data-last="${lastIndex(row)}">
<span class="spine" aria-hidden="true"><span class="node"></span></span>
<a class="row row-${row.kind}" href="#${cardId(row)}" data-card="${cardId(row)}"${position === 0 ? ' aria-current="true"' : ""}>
${glyph(row.kind)}
<span class="row-text"><span class="row-title">${rowTitle(row)}</span><span class="row-reason">${rowReason(row)}</span></span>
<span class="row-size mono">${size}</span>
<span class="row-record mono">${numbers}<span class="stamp">unverified</span></span>
</a></li>`;
}

function gateTable(entry) {
  const body = entry.conditions
    .map((c) => `<tr class="cond ${RESULT_CLASS[c.result]}"><td>${esc(c.name)}</td><td class="mono">${shown(c.command)}</td><td class="result mono">${c.result}</td><td class="evidence">${shown(c.evidence)}</td></tr>`)
    .join("\n");
  return `<p class="gate-summary">${gateSummary(entry.conditions)}</p>
<table class="gate"><thead><tr><th scope="col">Condition</th><th scope="col">Checked with</th><th scope="col">Result</th><th scope="col">Evidence</th></tr></thead>
<tbody>
${body}
</tbody></table>
<p class="footnote">Recorded stage status to result: passed is PASS, failed is FAIL, unavailable is NOT COMPUTED (its detail is the evidence), skipped is SKIPPED. Skipped means the condition was not applied to this change; not computed means it applies and could not be evaluated. The condition is the recorded stage name. Gate digest ${short(entry.gate.digest, 12)}. Gate policy identity: not recorded.</p>`;
}

function diffRegion(entry) {
  if (!isRecorded(entry.diff)) {
    return `<section class="diff"><h3>Diff</h3><p>Diff: not recorded. Files and lines changed: ${sizeText(entry)}.</p></section>`;
  }
  const lines = entry.diff.text
    .split("\n")
    .map((line) => {
      let kind = "";
      if (line.startsWith("+") && !line.startsWith("+++")) kind = " add";
      if (line.startsWith("-") && !line.startsWith("---")) kind = " del";
      return `<span class="line${kind}">${esc(line) || " "}</span>`;
    })
    .join("");
  const { sha256, recordedSha256 } = entry.diff;
  const differs = isRecorded(recordedSha256) && recordedSha256 !== sha256
    ? `<p>This differs from the sha256 in the record: <span class="mono hash">${esc(recordedSha256)}</span></p>`
    : "";
  return `<section class="diff"><h3>Diff</h3>${differs}<div class="diff-scroll"><p class="diff-head mono">change.patch · sha256 ${esc(sha256)}</p><pre>${lines}</pre></div></section>`;
}

function reasonBlock(entry) {
  const thin = !isRecorded(entry.review) && (entry.reason.startsWith("gate red:") || entry.reason.split(" ").length < 8);
  let note = "";
  if (thin) {
    const holds = isRecorded(entry.gate) ? "the gate output" : "one line from the harness";
    note = `<p class="thin">The record for this decision holds ${holds}, not the agent's reasoning. Reasoning was not recorded for this change.</p>`;
  }
  return `<p class="reason"><strong>Why.</strong> ${esc(entry.reason)}</p>${note}`;
}

function stateBlock(row) {
  const entry = row.entries[0];
  const restored = row.kind === "discarded" ? ` Working tree restored: ${shown(entry.restoredAt)}.` : "";
  const builder = isRecorded(entry.builder) ? `${shown(entry.builder.name)}, attempts: ${shown(entry.builder.attempts)}` : "not recorded";
  const review = isRecorded(entry.review) ? esc(JSON.stringify(entry.review)) : "not recorded";
  return `<p class="state">Reason written: ${shown(entry.reasonAt)}. Change applied: ${shown(entry.appliedAt)}.${restored} Recorded at ${stamp(entry.recordedAt)}.</p>
<dl class="facts">
<dt>Candidate</dt><dd class="mono">${shown(entry.candidateId)}</dd>
<dt>Commit</dt><dd class="mono">${shown(entry.commit)}</dd>
<dt>Branch</dt><dd class="mono">${shown(entry.branch)}</dd>
<dt>Base</dt><dd class="mono">${shown(entry.baseCommit)}</dd>
<dt>Builder</dt><dd>${builder}</dd>
<dt>Review</dt><dd>${review}</dd>
</dl>`;
}

function anchorText(model) {
  const { anchor, chain: entries } = model;
  if (!isRecorded(anchor)) {
    return "<span class=\"mono\">runs/attestations.jsonl.head</span> is absent, so there is no committed anchor to compare with. Without one, this page cannot show that records were not removed from the end, or that the page and its data were not edited together.";
  }
  const matches = anchor.length === entries.length && entries.at(-1)?.hash === anchor.head;
  return `Compare it with <span class="mono">runs/attestations.jsonl.head</span> in the repo, which records ${plural(anchor.length, "record")} ending <span class="mono hash">${esc(anchor.head)}</span>. It ${matches ? "matches" : "differs from"} the root fingerprint above. If they differ, this page is not the page that was committed.`;
}

// The two sentences of the attestation panel, shared with the reports endpoint.
export function provesSentence(first) {
  return `When the check passes, each record still matches the fingerprint taken when it was written. Record ${first.seq} was recorded at ${stamp(first.ts)}. Changing a single character in it would break the check at that record.`;
}
export const DOES_NOT_PROVE = "That the run was right. The chain protects the record, not the judgement. To check the judgement, read the gate conditions.";

function attestationPanel(model, row, broken) {
  const total = model.chain.length;
  const heading = broken ? esc(broken.heading) : "This page checks the chain itself.";
  const summary = broken
    ? esc(`${broken.body} ${broken.warning}`)
    : `It recomputes the fingerprint of all ${plural(total, "record")} from their contents. That needs JavaScript and has not run yet.`;
  const own = row.entries
    .map((e) => `<dt>Record ${e.seq} fingerprint</dt><dd class="mono hash">${esc(e.hash)}</dd><dt>Record ${e.seq} points back to</dt><dd class="mono hash">${esc(e.prev)}</dd>`)
    .join("");
  const first = row.entries[0];
  return `<section class="panel"><h3 data-chain-heading>${heading}</h3>
<p data-chain-summary>${summary}</p>
<p><strong>What that proves.</strong> ${provesSentence(first)}</p>
<p><strong>What that does not prove.</strong> ${DOES_NOT_PROVE}</p>
<dl class="facts">${own}<dt>Root fingerprint</dt><dd class="mono hash">${esc(model.chain.at(-1)?.hash ?? chain.GENESIS)}</dd></dl>
<p>${anchorText(model)}</p></section>`;
}

function rawBlock(model, row, href) {
  const blocks = row.entries.map((e) => {
    const link = (label, file) =>
      isRecorded(file) ? `<a href="${esc(href(file))}">${label}</a>` : `${label}: not recorded`;
    return `<p class="files">Record ${e.seq}, run <span class="mono">${esc(e.runId)}</span> · ${link("report", e.run.report)} · ${link("log", e.run.log)} · ${link("state", e.run.state)}</p>
<pre class="raw">${esc(JSON.stringify(model.chain[e.index], null, 2))}</pre>`;
  });
  return `<details class="raw-record"><summary>Raw record</summary>${blocks.join("")}</details>`;
}

function changeBody(row, total) {
  const entry = row.entries[0];
  const word = WORDS[row.kind];
  const holes = entry.conditions.filter((c) => c.result === "NOT COMPUTED").map((c) => c.name);
  const unproven = row.kind === "kept" && holes.length > 0
    ? `<p class="unproven">This change is in the working tree, but ${holes.length === 1 ? "one condition was" : `${holes.length} conditions were`} never evaluated. Treat it as unproven on ${esc(holes.join(" and "))}.</p>`
    : "";
  const gate = isRecorded(entry.gate)
    ? gateTable(entry)
    : '<p class="gate-summary">0 conditions evaluated. No gate is recorded for this change.</p>';
  return `<p class="meta mono">files and lines: ${sizeText(entry)} · record ${entry.seq} · chain holds ${plural(total, "record")}</p>
<p class="verdict-line"><strong>${word}.</strong> ${verdictLine(row.kind, entry.conditions)} Tests run and passed: not recorded.</p>
${reasonBlock(entry)}
${stateBlock(row)}
${unproven}
<section><h3>Gate</h3>${gate}</section>
${diffRegion(entry)}`;
}

function skippedBody(row) {
  const items = row.candidates
    .map((c) => `<li><span class="mono">${esc(c.id)}</span>: ${esc(c.reasons.join("; "))} <span class="muted">(records ${c.records.join(", ")})</span></li>`)
    .join("");
  const times = row.entries.map((e) => `record ${e.seq} at ${stamp(e.ts)}`).join(", ");
  return `<p class="meta mono">records ${records(row)}</p>
<p class="verdict-line"><strong>Not attempted.</strong> 0 gate conditions evaluated: nothing was built.</p>
<ul class="skipped">${items}</ul>
<p class="state">Recorded: ${times}.</p>`;
}

function card(model, row, position, broken, brokenAt, href) {
  const unverified = brokenAt >= 0 && lastIndex(row) >= brokenAt;
  const body = row.kind === "skipped" ? skippedBody(row) : changeBody(row, model.chain.length);
  const classes = ["card", `card-${row.kind}`];
  if (position === 0) classes.push("selected");
  if (unverified) classes.push("unverified");
  return `<article class="${classes.join(" ")}" id="${cardId(row)}" data-last="${lastIndex(row)}" tabindex="-1">
<h2>${glyph(row.kind)} ${rowTitle(row)} <span class="stamp">unverified</span></h2>
${body}
${attestationPanel(model, row, broken)}
${rawBlock(model, row, href)}
</article>`;
}

// The sentence under "Not proven" in the strip.
export function notProvenSentence(c) {
  let hole = "no kept change has a condition not computed";
  if (c.keptUnproven > 0) hole = `${plural(c.keptUnproven, "kept change has", "kept changes have")} a condition not computed`;
  if (!isRecorded(c.unexamined)) hole += "; unexamined: not recorded";
  return hole;
}

function strip(night) {
  const c = night.counts;
  const hole = notProvenSentence(c);
  const column = (label, value, sub, extra = "") =>
    `<div class="stat${extra}"><span class="label">${label}</span><span class="value">${value}</span><span class="sub">${sub}</span></div>`;
  return `<section class="strip" aria-label="Counts">
${column("Kept", c.kept, `of ${c.attempted} attempted`)}
${column("Discarded", c.discarded, c.discarded > 0 ? "each with a written reason" : "none were discarded")}
${column("Not proven", c.notProven, hole, c.notProven > 0 ? " has-hole" : "")}
<p class="strip-caption">these counts describe a record that does not verify</p>
</section>`;
}

function header(model, night, broken) {
  const builders = [...new Set(night.rows.flatMap((r) => r.entries).filter((e) => isRecorded(e.builder)).map((e) => e.builder.name))];
  const run = isRecorded(night.session) ? esc(night.session) : "manual runs";
  const records_ = night.rows.reduce((n, row) => n + row.entries.length, 0);
  const chip = broken ? esc(broken.chip) : `Chain not checked · ${plural(model.chain.length, "record")}`;
  return `<header class="band">
<div class="line1"><span class="mono muted">repository ${shown(night.repo)} · night of ${day(night.date)} · ${clock(night.start)} to ${clock(night.end)} IST</span>
<span class="chip mono${broken ? " broken" : ""}" data-chip><svg viewBox="0 0 20 12" aria-hidden="true"><circle cx="4" cy="6" r="3"/><circle cx="16" cy="6" r="3"/><path d="M7 6h6"/></svg><span data-chip-text>${chip}</span></span></div>
<h1 data-verdict>${esc(broken ? broken.verdict : verdictSentence(night))}</h1>
<div class="line3"><span class="mono muted">run ${run} · builder ${builders.length ? esc(builders.join(", ")) : "not recorded"} · agent version ${shown(night.agentVersion)} · base ${short(night.base)} · ${plural(records_, "record")} · ${duration(night.start, night.end)}</span>
<span class="theme" role="group" aria-label="Theme"><button type="button" data-theme-choice="system" aria-pressed="true">System</button><button type="button" data-theme-choice="light" aria-pressed="false">Light</button><button type="button" data-theme-choice="dark" aria-pressed="false">Dark</button></span></div>
</header>`;
}

function nightNav(model, night) {
  const at = model.nights.indexOf(night);
  const links = model.nights
    .map((n) => `<a href="night-${esc(n.id)}.html"${n === night ? ' aria-current="page"' : ""}>${day(n.date)} · ${esc(n.id)}</a>`)
    .join(" ");
  const previous = at > 0
    ? `<a href="night-${esc(model.nights[at - 1].id)}.html">Previous night</a>`
    : "<span>No earlier night in the log</span>";
  return `<nav class="nights mono" aria-label="Nights">${previous} <span class="muted">All nights:</span> ${links}</nav>`;
}

// href turns a run file's path into a link relative to the page.
export function renderNight(model, night, { href = (file) => file } = {}) {
  const result = chain.verifyChain(model.chain, isRecorded(model.anchor) ? model.anchor : undefined);
  const broken = result.ok ? null : chain.describeBreak(result);
  const brokenAt = result.ok ? -1 : result.brokenAt;
  const chainData = { entries: model.chain, anchor: model.anchor };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DevPal · night of ${day(night.date)}</title>
<link rel="stylesheet" href="page.css">
</head>
<body class="${broken ? "chain-broken" : ""}">
<main>
${header(model, night, broken)}
${strip(night)}
<div class="layout">
<ul class="changes" aria-label="Changes">
${night.rows.map((row, i) => listRow(row, i, brokenAt)).join("\n")}
</ul>
<div class="detail">
${night.rows.map((row, i) => card(model, row, i, broken, brokenAt, href)).join("\n")}
</div>
</div>
${nightNav(model, night)}
<footer>Generated from the run's own files at base ${short(night.base)}. Nothing on this page was fetched when it loaded.</footer>
</main>
<script type="application/json" id="night-data">${inlineJson(night)}</script>
<script type="application/json" id="chain-data">${inlineJson(chainData)}</script>
<script src="chain.js"></script>
<script src="page.js"></script>
</body>
</html>
`;
}
