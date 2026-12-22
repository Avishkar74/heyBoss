// The seven UI fixes, each asserted from what the page renders (a small fake document) or from the CSS text.
// No browser: the audit in HANDOFF records what was seen in one at 390 and 1200 px.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const PAGE = path.join(fileURLToPath(new URL("../../", import.meta.url)), "ops", "web", "page");
const js = fs.readFileSync(path.join(PAGE, "app.js"), "utf8");
const css = fs.readFileSync(path.join(PAGE, "app.css"), "utf8");
const sandbox = { module: { exports: {} } };
vm.runInNewContext(js, sandbox);
const page = sandbox.module.exports;

class FakeNode {
  constructor(tag) { this.tag = tag; this.className = ""; this.dataset = {}; this.attrs = {}; this.children = []; this.own = ""; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.own = String(value); this.children = []; }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join(""); }
}
const doc = { createElement: (tag) => new FakeNode(tag) };
const walk = (node, visit) => { visit(node); node.children.forEach((child) => walk(child, visit)); };
const nodesWith = (root, className) => {
  const out = [];
  walk(root, (node) => { if (node.className.split(" ").includes(className)) out.push(node); });
  return out;
};
const NOW = new Date(2026, 11, 22, 7, 30);
const drawBriefing = (briefing) => {
  const root = new FakeNode("div");
  page.renderBriefing(doc, root, page.briefingView(briefing, NOW));
  return root;
};
const drawDetail = (detail) => {
  const root = new FakeNode("div");
  page.renderReportDetail(doc, root, page.detailView(detail));
  return root;
};
const drawList = (list) => {
  const root = new FakeNode("div");
  page.renderReportList(doc, root, page.reportListView(list, ""));
  return root;
};

// Every rule of the stylesheet as { selector, body, props }; a rule inside an @media block is read like any other.
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector.trim().replace(/\s+/g, " "),
  body,
  props: Object.fromEntries([...body.matchAll(/([a-z-]+)\s*:\s*([^;]+);?/g)].map(([, name, value]) => [name, value.trim()])),
}));
const rulesFor = (selector) => rules.filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector));
const propOf = (selector, name) => rulesFor(selector).map((rule) => rule.props[name]).find((value) => value !== undefined);

const src = (kind, label, ref) => ({ kind, label, ref });
const briefing = (sections, extra = {}) => ({
  generatedAt: "2026-12-22T07:30:00.000Z",
  window: "the last night",
  note: null,
  verdict: { text: "The overnight run ran.", tone: "neutral" },
  sections,
  unavailable: [],
  ...extra,
});
const detail = (over = {}) => ({
  id: "night-1", date: "2026-12-19", start: "2026-12-19T20:21:00.000Z", end: "2026-12-20T02:01:00.000Z", durationMs: 20400000,
  chain: { state: "verified", records: 3, text: "Chain verified" },
  verdict: { text: "Nothing was kept.", tone: "bad" }, empty: false,
  tiles: { kept: 0, discarded: 2, notProven: 0, notProvenText: "none" },
  pullRequest: null,
  changes: [{ seq: 1, key: "DEPENDENCY", title: "Bump a package", outcome: "discarded", reason: "Rejected", size: "" }],
  checks: { passed: 3, failed: 0, notComputed: 4, skipped: 0, attention: [], passedNames: [] },
  notComputed: { count: 4, text: "4 checks not computed", detail: "Not computed: static-analysis." },
  proof: { proves: "It proves.", doesNotProve: "It does not.", facts: [] },
  ...over,
});

// ---- 1. no pill has a fixed height ----
test("1. no pill, badge or block has a fixed height, so a long label wraps and grows", () => {
  for (const selector of [".pill", ".pills", ".card-pills", ".nc-badge", ".night-card .nc-badge", ".not-computed", ".pill.chain", ".empty-state", ".night-card"]) {
    for (const rule of rulesFor(selector)) {
      for (const name of ["height", "max-height"]) assert.equal(rule.props[name], undefined, `${selector} sets ${name}`);
    }
  }
  assert.equal(propOf(".pill", "overflow-wrap"), "anywhere");
  assert.equal(propOf(".pill", "max-width"), "100%");
  for (const name of ["white-space", "text-overflow", "overflow"]) assert.equal(propOf(".pill", name), undefined, `.pill sets ${name}`);
  assert.equal(propOf(".pills", "flex-wrap"), "wrap");
  // A very long pull request label reaches the page whole; the stylesheet is what lets it wrap.
  const long = "Pull request #41 open: " + "a very long title ".repeat(12).trim();
  const root = drawBriefing(briefing([{ id: "overnight", title: "Overnight", lines: [{ text: "Run", source: src("run", "Run", "r1") }], card: { pullRequest: { label: long, more: 0, url: null }, checks: { passed: 900, failed: 0, notComputed: 1234567 } } }]));
  const pills = nodesWith(root, "pill").map((node) => node.own);
  assert.ok(pills.includes(long));
  assert.ok(pills.includes("900 passed, 1234567 not computed"));
});

// ---- 2. the change-key column sizes to its content and wraps ----
test("2. the key column is sized to its content, capped, and wraps instead of overflowing", () => {
  for (const selector of [".briefing-grid", ".changes-grid", ".facts"]) assert.equal(propOf(selector, "grid-template-columns"), "fit-content(33%) minmax(0, 1fr)", selector);
  for (const selector of [".line .key", ".change .key", ".facts dt"]) assert.equal(propOf(selector, "overflow-wrap"), "anywhere", selector);
  assert.equal(propOf(".line", "display"), "contents");
  assert.equal(propOf(".change", "display"), "contents");
  const root = drawDetail(detail({ changes: ["DEPENDENCY", "CONFIG", "CHORE"].map((key, i) => ({ seq: i, key, title: "t", outcome: "kept", reason: "r", size: "" })) }));
  assert.deepEqual(nodesWith(root, "key").map((node) => node.own), ["DEPENDENCY", "CONFIG", "CHORE"]);
  // The key and its body are children of one row, so they share the grid's two columns.
  for (const row of nodesWith(root, "change")) assert.deepEqual(row.children.map((c) => c.className), ["key", "change-body"]);
});

// ---- 3. the chip row fades at its right edge and stays reachable ----
test("3. the phone chip row scrolls sideways, fades at its right edge, and is never hidden after a question", () => {
  assert.equal(propOf(".chips", "overflow-x"), "auto");
  assert.equal(propOf(".chips", "flex-wrap"), "nowrap");
  assert.match(propOf(".chips-wrap::after", "background"), /linear-gradient\(to right, transparent, var\(--surface\)\)/);
  assert.equal(propOf(".chips-wrap::after", "pointer-events"), "none");
  assert.equal(propOf(".chips-wrap[data-at-end=\"true\"]::after", "display"), "none");
  assert.equal(propOf(".chips button.suggest", "flex"), "none");
  // The fade is measured when the page loads, not left to the first scroll, and nothing hides the row after an answer.
  assert.match(js, /updateFade\(\);\s*\n\s*setMicState\(\)/);
  assert.doesNotMatch(js, /chipsWrap\.hidden|chipsRow\.hidden|\.chips[^\n]*\.hidden\s*=|\.chips[^\n]*display\s*=\s*"none"/);
  // The only display:none rules that mention the row are the scrollbar and the fade, never the row or the wrapper itself.
  for (const rule of rules.filter((r) => r.props.display === "none" && r.selector.includes("chips"))) assert.match(rule.selector, /::-webkit-scrollbar|::after/);
});

// ---- 4. a line without a time keeps the left edge of a line with one ----
test("4. every line has a key cell, empty when it has no time, so all text starts in one column", () => {
  const root = drawBriefing(briefing([
    { id: "yourDay", title: "Your day", lines: [{ text: "09:30 Standup", source: src("calendar", "Calendar", "e1") }, { text: "Dentist, bring the form", source: src("calendar", "Calendar", "e2") }] },
    { id: "overnight", title: "Overnight", lines: [{ text: "The agent proposed one change", source: src("run", "Run", "r1") }] },
  ]));
  const lines = nodesWith(root, "line");
  assert.equal(lines.length, 3);
  for (const line of lines) assert.deepEqual(line.children.map((c) => c.className), ["key", "cell"]);
  assert.deepEqual(lines.map((line) => line.children[0].own), ["09:30", "", ""]);
  assert.equal(propOf(".section", "grid-template-columns"), "subgrid");
  assert.equal(propOf(".line", "display"), "contents");
});

// ---- 5. the verdict clamps to three lines and carries its full text ----
test("5. a report's verdict is clamped to three lines and its title holds the full text", () => {
  for (const selector of [".verdict", ".night-verdict"]) {
    assert.equal(propOf(selector, "-webkit-line-clamp"), "3", selector);
    assert.equal(propOf(selector, "overflow"), "hidden", selector);
    assert.equal(propOf(selector, "display"), "-webkit-box", selector);
  }
  const text = "Nothing was kept from 18 attempted changes; 18 of 90 gate conditions could not be computed, and the rest of this very long sentence goes on. ".repeat(3).trim();
  const [verdict] = nodesWith(drawDetail(detail({ verdict: { text, tone: "bad" } })), "verdict");
  assert.equal(verdict.own, text);
  assert.equal(verdict.attrs.title, text);
  const [card] = nodesWith(drawList({ nights: [{ id: "n1", date: "2026-12-19", durationMs: 1000, kept: 0, discarded: 1, notComputed: 0, verdict: text, pullRequest: null }] }), "night-verdict");
  assert.equal(card.own, text);
  assert.equal(card.attrs.title, text);
});

// ---- 6. every section has a deliberate empty state ----
test("6. an empty briefing is one deliberate empty state, with no section shells", () => {
  const root = drawBriefing(briefing([], { verdict: { text: "Nothing was recorded for the last night.", tone: "neutral" } }));
  const [state] = nodesWith(root, "empty-state");
  assert.ok(state);
  assert.equal(nodesWith(state, "empty-title")[0].own, "Nothing recorded for this window.");
  assert.equal(nodesWith(root, "section").length, 0);
  assert.equal(nodesWith(root, "section-title").length, 0);
  assert.equal(nodesWith(root, "briefing-grid").length, 0);
  assert.equal(nodesWith(root, "not-computed").length, 0);
});

test("6. with no mail and no calendar the day sections say so in one line, and no section is a hollow box", () => {
  const root = drawBriefing(briefing([{ id: "overnight", title: "Overnight", lines: [{ text: "Run 18", source: src("run", "Run", "r1") }] }]));
  const notes = nodesWith(root, "empty-state");
  assert.equal(notes.length, 1);
  assert.equal(nodesWith(notes[0], "empty-title")[0].own, "Nothing else is recorded for today beyond the overnight run.");
  const sections = nodesWith(root, "section");
  assert.equal(sections.length, 1);
  for (const section of sections) assert.ok(nodesWith(section, "line").length > 0, "a section with no line is drawn");
  // Every expected section present: no note at all.
  const full = drawBriefing(briefing(["yourDay", "whileYouSlept", "highlights", "overnight"].map((id) => ({ id, title: id, lines: [{ text: "x", source: src("run", "Run", "r") }] }))));
  assert.equal(nodesWith(full, "empty-state").length, 0);
  // A section that arrives with no line and no card is dropped, not drawn as a shell.
  const hollow = drawBriefing(briefing([{ id: "yourDay", title: "Your day", lines: [] }, { id: "overnight", title: "Overnight", lines: [{ text: "x", source: src("run", "Run", "r") }] }]));
  assert.deepEqual(nodesWith(hollow, "section-title").map((node) => node.own), ["Overnight"]);
});

test("6. the Reports list and a night with no change have an empty state too", () => {
  const list = drawList({ nights: [] });
  assert.deepEqual(nodesWith(list, "empty-state").map((node) => node.own), ["No night reports yet. The first one appears after the first overnight run."]);
  const night = drawDetail(detail({ changes: [] }));
  assert.equal(nodesWith(night, "changes-grid").length, 0);
  assert.deepEqual(nodesWith(night, "empty-state").map((node) => node.own), ["No change was recorded for this night."]);
  const rule = rulesFor(".empty-state")[0];
  assert.equal(rule.props.border, undefined, "an empty state is a line, not a box");
  assert.equal(rule.props.height, undefined);
});

// ---- 7. "not computed" is the loudest mark on the page ----
test("7. not computed is a solid block with the count and the words, larger than any other figure", () => {
  const root = drawDetail(detail());
  const [block] = nodesWith(root, "not-computed");
  assert.equal(nodesWith(block, "count")[0].own, "4");
  assert.equal(nodesWith(block, "words")[0].own, "checks not computed");
  assert.equal(propOf(".not-computed", "background"), "var(--warn)");
  assert.equal(propOf(".not-computed", "color"), "var(--on-warn)");
  assert.equal(propOf(".not-computed", "width"), "100%");
  const px = (value) => Number.parseFloat(value);
  const count = px(propOf(".not-computed .count", "font-size"));
  const others = rules.filter((rule) => rule.props["font-size"] !== undefined && rule.selector !== ".not-computed .count").map((rule) => px(rule.props["font-size"]));
  assert.ok(count > Math.max(...others), `count ${count}px against ${Math.max(...others)}px`);
  // The same block is on Today.
  const today = drawBriefing(briefing([{ id: "overnight", title: "Overnight", lines: [{ text: "x", source: src("run", "Run", "r") }], card: { notComputed: { count: 7, text: "7 checks not computed", detail: "d" } } }]));
  assert.equal(nodesWith(nodesWith(today, "not-computed")[0], "count")[0].own, "7");
});

test("7. a night in the list carries a solid not-computed badge only when it has some", () => {
  const list = drawList({ nights: [
    { id: "a", date: "2026-12-19", durationMs: null, kept: 0, discarded: 3, notComputed: 18, verdict: "v", pullRequest: null },
    { id: "b", date: "2026-12-18", durationMs: null, kept: 1, discarded: 0, notComputed: 0, verdict: "v", pullRequest: null },
  ] });
  assert.deepEqual(nodesWith(list, "nc-badge").map((node) => node.own), ["18 not computed"]);
  assert.equal(propOf(".night-card .nc-badge", "background"), "var(--warn)");
  assert.equal(propOf(".night-card .nc-badge", "color"), "var(--on-warn)");
});

test("copy: an empty section is a sentence a person wrote, never the section titles joined", () => {
  const overnight = { id: "overnight", title: "Overnight", lines: [{ text: "Run 18", source: src("run", "Run", "r1") }] };
  const day = { id: "yourDay", title: "Your day", lines: [{ text: "9:00 Standup", source: src("calendar", "Calendar", "e1") }] };
  const noteOf = (sections) => nodesWith(drawBriefing(briefing(sections)), "empty-title").map((n) => n.own);
  // The three day sections absent: one plain line.
  assert.deepEqual(noteOf([overnight]), ["Nothing else is recorded for today beyond the overnight run."]);
  // Only some absent: one sentence for each, each ending in a full stop, no title list.
  assert.deepEqual(noteOf([overnight, day]), ["Nothing is recorded from while you slept. There are no highlights to show."]);
  assert.deepEqual(noteOf([day]), ["Nothing is recorded from while you slept. There are no highlights to show. No overnight run is recorded."]);
  for (const text of [...noteOf([overnight]), ...noteOf([overnight, day]), ...noteOf([day])]) {
    assert.doesNotMatch(text, /Your day|While you slept|Highlights|Overnight/, "a section title leaked into the copy");
    assert.doesNotMatch(text, /,.* and /, "titles joined into a list");
    assert.match(text, /\.$/);
  }
  // A whole empty window names no section either.
  const none = nodesWith(drawBriefing(briefing([], { verdict: { text: "Nothing was recorded for the last night.", tone: "neutral" } })), "empty-detail").map((n) => n.own);
  assert.deepEqual(none, ["No run, message or event is recorded in it."]);
});

test("copy: records that name the same change are separate attempts, each says which one it is, none is hidden", () => {
  const row = (seq, title) => ({ seq, key: "DOC", title, outcome: "discarded", summary: "Discarded.", reason: "r", size: "1 file · +2 −7" });
  const same = [row(15, "Fix docs"), row(16, "Fix docs"), row(17, "Fix docs"), row(18, "Other")];
  assert.deepEqual(page.detailView(detail({ changes: same })).changes.map((c) => c.attempt), ["Attempt 1 of 3 at this change", "Attempt 2 of 3 at this change", "Attempt 3 of 3 at this change", ""]);
  const root = drawDetail(detail({ changes: same }));
  assert.equal(nodesWith(root, "change").length, 4, "no record is merged away");
  assert.deepEqual(nodesWith(root, "change-attempt").map((n) => n.own), ["Attempt 1 of 3 at this change", "Attempt 2 of 3 at this change", "Attempt 3 of 3 at this change"]);
  // Distinct titles carry no label, and no row says it is an attempt.
  const distinct = drawDetail(detail({ changes: [row(1, "A"), row(2, "B")] }));
  assert.equal(nodesWith(distinct, "change").length, 2);
  assert.equal(nodesWith(distinct, "change-attempt").length, 0);
});
