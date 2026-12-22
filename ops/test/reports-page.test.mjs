// The Reports screen: the page draws what the server sends and never counts. No browser is started; the render
// tests use a tiny fake document, the layout facts are read from the CSS text.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PAGE = path.join(ROOT, "ops", "web", "page");
const read = (name) => fs.readFileSync(path.join(PAGE, name), "utf8");
const html = read("index.html");
const js = read("app.js");
const css = read("app.css");

const sandbox = { module: { exports: {} } };
vm.runInNewContext(js, sandbox);
const page = sandbox.module.exports;

// ---- a tiny fake document -------------------------------------------------------------------------
class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.className = "";
    this.dataset = {};
    this.attrs = {};
    this.children = [];
    this.own = "";
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.own = String(value); this.children = []; }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join(""); }
}
const fakeDoc = { createElement: (tag) => new FakeNode(tag) };
const walk = (node, visit) => { visit(node); node.children.forEach((child) => walk(child, visit)); };
const classes = (node) => node.className.split(" ");
const nodesWith = (root, className) => {
  const out = [];
  walk(root, (node) => { if (classes(node).includes(className)) out.push(node); });
  return out;
};
const textsOf = (root) => {
  const out = [];
  walk(root, (node) => { if (node.own !== "") out.push(node.own); });
  return out;
};
const links = (root) => {
  const out = [];
  walk(root, (node) => { if (node.tag === "a" || node.tag === "button") out.push(node); });
  return out;
};
const drawDetail = (detail) => {
  const root = new FakeNode("div");
  page.renderReportDetail(fakeDoc, root, page.detailView(detail));
  return root;
};
const drawList = (list, selected = "") => {
  const root = new FakeNode("div");
  page.renderReportList(fakeDoc, root, page.reportListView(list, selected));
  return root;
};

// ---- a detail as the server sends it ------------------------------------------------------------------
const PR_URL = ["https", "://github.com/o/r/pull/41"].join("");
function fixture(n = {}, over = {}) {
  const v = { kept: 2, discarded: 1, notProven: 2, passed: 6, failed: 1, notComputed: 2, skipped: 3, ...n };
  return {
    id: "night-x",
    date: "2026-12-19",
    start: "2026-12-19T18:00:00.000Z",
    end: "2026-12-19T20:30:00.000Z",
    durationMs: 9000000,
    chain: { state: "verified", records: 4, text: "Chain verified \u00b7 4 records" },
    verdict: { text: "Kept 2 of 3 attempted changes, 2 of them unproven; 2 of 12 gate conditions could not be computed.", tone: "bad" },
    empty: false,
    tiles: { kept: v.kept, discarded: v.discarded, notProven: v.notProven, notProvenText: "2 kept changes have a condition not computed" },
    pullRequest: { number: 41, url: PR_URL, state: "open", text: "Pull request #41 open" },
    changes: [
      { seq: 0, key: "DOC", title: "Kept: Fix the docs", outcome: "kept", reason: "the gate passed", size: "1 file \u00b7 +1 \u22121" },
      { seq: 1, key: "DEPENDENCY", title: "Discarded: Bump a package", outcome: "discarded", reason: "gate red: tests [failed]", size: "not recorded" },
      { seq: 2, key: "PACKAGE", title: "Kept: Pin a version", outcome: "kept", reason: "the gate passed", size: "1 file \u00b7 +2 \u22120" },
      { seq: 3, key: "SKIPPED", title: "1 candidate examined and skipped", outcome: "skipped", reason: "rejected earlier", size: null },
    ],
    checks: {
      passed: v.passed,
      failed: v.failed,
      notComputed: v.notComputed,
      skipped: v.skipped,
      attention: [
        { name: "static-analysis", result: "NOT COMPUTED", evidence: "no analysis exists" },
        { name: "sonar", result: "NOT COMPUTED", evidence: null },
        { name: "tests", result: "FAIL", evidence: "2 failed" },
        { name: "chore-checks", result: "SKIPPED", evidence: null },
      ],
      passedNames: ["scope", "tests"],
    },
    notComputed: { count: v.notComputed, text: `${v.notComputed} checks not computed`, detail: "Not computed: static-analysis, sonar. A check that is not computed counts as a refusal." },
    proof: {
      proves: "When the check passes, each record still matches the fingerprint taken when it was written.",
      doesNotProve: "That the run was right.",
      facts: [
        { key: "Repository", value: null },
        { key: "Base commit", value: "a".repeat(40) },
        { key: "Run", value: "night-x" },
      ],
    },
    ...over,
  };
}
const listItem = (over = {}) => ({
  id: "night-x",
  date: "2026-12-19",
  durationMs: 25320000,
  verdict: "Kept 2 of 3 attempted changes.",
  kept: 2,
  discarded: 1,
  notComputed: 2,
  pullRequest: { number: 41, url: PR_URL, state: "open", text: "Pull request #41 open" },
  ...over,
});

const ruleMap = () => [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
const rule = (selector) => ruleMap().find((r) => r.selector === selector).body;

test("a detail renders its verdict, tiles, changes, checks, passed names and proof, in the listed order", () => {
  const detail = fixture();
  const root = drawDetail(detail);
  const order = root.children.map((node) => node.dataset.region ?? node.className.split(" ")[0]);
  assert.deepEqual(order, ["report-head", "verdict", "not-computed", "tiles", "pull-request", "changes", "checks", "proof"]);

  // The verdict is the headline; its title attribute carries the whole sentence; the CSS clamps it to three lines.
  const [verdict] = nodesWith(root, "verdict");
  assert.equal(verdict.tag, "h2");
  assert.equal(verdict.own, detail.verdict.text);
  assert.equal(verdict.attrs.title, detail.verdict.text);
  const long = `${detail.verdict.text} ${"A very long sentence that goes on. ".repeat(40)}`;
  assert.equal(nodesWith(drawDetail(fixture({}, { verdict: { text: long, tone: "bad" } })), "verdict")[0].attrs.title, long);
  const clamp = rule(".verdict");
  assert.match(clamp, /-webkit-line-clamp:\s*3/);
  assert.match(clamp, /display:\s*-webkit-box/);
  assert.match(clamp, /overflow:\s*hidden/);
  assert.match(clamp, /overflow-wrap:\s*anywhere/);

  const tiles = nodesWith(root, "tile").map((tile) => [nodesWith(tile, "tile-label")[0].own, nodesWith(tile, "tile-value")[0].own, nodesWith(tile, "tile-sub")[0].own]);
  assert.deepEqual(tiles, [
    ["Kept", "2", "changes kept"],
    ["Discarded", "1", "changes discarded"],
    ["Not proven", "2", "2 kept changes have a condition not computed"],
  ]);

  const changes = nodesWith(root, "change");
  assert.deepEqual(changes.map((row) => nodesWith(row, "key")[0].own), ["DOC", "DEPENDENCY", "PACKAGE", "SKIPPED"]);
  // Each change is a closed row: the key, the title and the outcome on the line, the rest inside.
  assert.ok(changes.every((row) => row.tag === "details" && row.attrs.open === undefined));
  assert.deepEqual(changes[0].children.map((n) => n.tag), ["summary", "div"]);
  assert.deepEqual(changes[0].children[0].children.map((n) => n.className), ["key", "change-title", "change-outcome"]);
  assert.deepEqual(changes.map((row) => nodesWith(row, "word")[0].own), ["Kept", "Discarded", "Kept", "Examined, not attempted"]);
  assert.deepEqual(changes[0].children[1].children.map((n) => n.className.split(" ")[0]), ["change-summary", "change-size"]);
  assert.equal(nodesWith(changes[3], "change-size").length, 0, "a skipped group has no size line");
  assert.equal(nodesWith(changes[0], "change-summary")[0].own, "the gate passed");

  const [checks] = nodesWith(root, "region").filter((n) => n.dataset.region === "checks");
  assert.deepEqual(nodesWith(checks, "pill").map((p) => p.own), ["6 passed", "1 failed", "2 not computed", "3 skipped"]);
  const rows = nodesWith(checks, "attention").map((row) => [nodesWith(row, "mark")[0].own, nodesWith(row, "attention-name")[0].own, nodesWith(row, "attention-evidence")[0].own]);
  assert.deepEqual(rows, [
    ["\u25a0", "static-analysis", "no analysis exists"],
    ["\u25a0", "sonar", "Not recorded"],
    ["\u2715", "tests", "2 failed"],
    ["\u25cc", "chore-checks", "Not recorded"],
  ]);
  assert.equal(new Set(rows.map((r) => r[0])).size, 3, "three distinct shapes");
  const details = nodesWith(checks, "passed-checks")[0];
  assert.equal(details.tag, "details");
  assert.equal(details.children[0].tag, "summary");
  assert.equal(details.children[0].children[0].own, "Passed checks");
  assert.deepEqual(nodesWith(checks, "attention-result").map((n) => n.own), ["Not computed", "Not computed", "Failed", "Skipped"]);
  assert.deepEqual(nodesWith(details, "passed-list")[0].children.map((li) => li.own), ["scope", "tests"]);

  const [proof] = nodesWith(root, "region").filter((n) => n.dataset.region === "proof");
  assert.deepEqual(nodesWith(proof, "fold-title").map((n) => n.own), ["What the chain proves", "What it does not prove", "Run details"]);
  assert.equal(nodesWith(proof, "proves")[0].own, detail.proof.proves);
  assert.equal(nodesWith(proof, "does-not-prove")[0].own, detail.proof.doesNotProve);
  const dl = nodesWith(proof, "facts")[0];
  assert.deepEqual(dl.children.map((n) => n.own), ["Repository", "Not recorded", "Base commit", "a".repeat(40), "Run", "night-x"]);
  const full = links(proof);
  assert.deepEqual(full.map((a) => [a.own, a.attrs.href, a.attrs.target, a.attrs.rel]), [["Open the full record", "/dashboard/", "_blank", "noopener"]]);

  // The chain row: the pill carries its state as text and a mark; the date, time and duration are on the same row.
  const head = root.children[0];
  const chip = nodesWith(head, "chain")[0];
  assert.equal(chip.dataset.state, "verified");
  assert.deepEqual(chip.children.map((n) => n.own), ["\u2713", "Chain verified \u00b7 4 records"]);
  const d = new Date(detail.start);
  const clock = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  assert.deepEqual(head.children.slice(1).map((n) => n.own), ["Sat 19 Dec", clock, "2h 30m"]);
  for (const [state, mark] of [["unanchored", "\u25cb"], ["broken", "\u2715"]]) {
    const other = nodesWith(drawDetail(fixture({}, { chain: { state, records: 4, text: "x" } })), "chain")[0];
    assert.equal(other.children[0].own, mark);
  }
});

test("the same check many times is one closed row that opens to every record; a different result keeps its own row", () => {
  const base = fixture();
  const attention = [];
  for (let i = 1; i <= 18; i += 1) attention.push({ name: "static-analysis", result: "NOT COMPUTED", evidence: `no analysis for c${i}` });
  attention.push({ name: "static-analysis", result: "FAIL", evidence: "2 new issues" });
  const root = drawDetail({ ...base, checks: { ...base.checks, attention } });
  const rows = nodesWith(root, "attention");
  assert.equal(rows.length, 2, "a failure is never folded into the not-computed row");
  assert.ok(rows.every((row) => row.tag === "details" && row.attrs.open === undefined));
  assert.equal(nodesWith(rows[0], "fold-count")[0].own, "18 times");
  assert.deepEqual(nodesWith(rows[0], "attention-evidence").map((n) => n.own), attention.slice(0, 18).map((a) => a.evidence), "every record, in order");
  assert.equal(nodesWith(rows[1], "attention-result")[0].own, "Failed");
  assert.equal(nodesWith(rows[1], "fold-count").length, 0);
});

test("the pull request card: the none line has no buttons; a pull request gives both, the first only for https", () => {
  const none = drawDetail(fixture({ kept: 0 }, { pullRequest: null }));
  const [card] = nodesWith(none, "region").filter((n) => n.dataset.region === "pull-request");
  const texts = textsOf(card);
  assert.deepEqual(texts.slice(0, 2), ["Pull request", "No pull request was opened, because nothing was kept."]);
  assert.equal(texts.length, 3, "the none line, then one read-only line on how a proposal is made");
  assert.match(texts[2], /--propose/);
  assert.deepEqual(links(card), []);
  const recorded = drawDetail(fixture({ kept: 2 }, { pullRequest: null }));
  assert.ok(textsOf(recorded).includes("No pull request is recorded for this night."));

  const [open] = nodesWith(drawDetail(fixture()), "region").filter((n) => n.dataset.region === "pull-request");
  assert.deepEqual(textsOf(open), ["Pull request", "Pull request #41 open", "Open pull request", "See the full record"]);
  const [a, b] = links(open);
  assert.deepEqual([a.attrs.href, a.attrs.target, a.attrs.rel], [PR_URL, "_blank", "noopener"]);
  assert.deepEqual([b.attrs.href, b.attrs.target], ["/dashboard/", "_blank"]);
  assert.equal(nodesWith(open, "pill")[0].own, "Pull request #41 open");

  for (const url of [["http", "://example.test/pull/1"].join(""), null, "javascript:alert(1)", "https://a b"]) {
    const unsafe = drawDetail(fixture({}, { pullRequest: { number: 1, url, state: "unknown", text: "Pull request #1" } }));
    const [card2] = nodesWith(unsafe, "region").filter((n) => n.dataset.region === "pull-request");
    assert.deepEqual(links(card2).map((l) => l.own), ["See the full record"], String(url));
  }
});

test("the not-computed block follows the verdict with the count and words; without it there is none", () => {
  const root = drawDetail(fixture({ notComputed: 7 }));
  assert.equal(classes(root.children[2]).includes("not-computed"), true);
  const [block] = nodesWith(root, "not-computed");
  assert.equal(nodesWith(block, "count")[0].own, "7");
  assert.equal(nodesWith(block, "words")[0].own, "checks not computed");
  assert.match(nodesWith(block, "detail")[0].own, /A check that is not computed counts as a refusal/);
  const one = drawDetail(fixture({ notComputed: 1 }, { notComputed: { count: 1, text: "1 check not computed", detail: "d" } }));
  assert.equal(nodesWith(nodesWith(one, "not-computed")[0], "words")[0].own, "check not computed");

  const without = drawDetail(fixture({ notComputed: 0 }, { notComputed: null }));
  assert.equal(nodesWith(without, "not-computed").length, 0);
  assert.equal(classes(without.children[2]).includes("not-computed"), false);

  const block_ = rule(".not-computed");
  assert.match(block_, /background:\s*var\(--warn\)/);
  assert.match(block_, /color:\s*var\(--on-warn\)/);
  const count = rule(".not-computed .count");
  assert.ok(Number(count.match(/font-size:\s*(\d+)px/)[1]) >= 32);
  assert.match(count, /font-weight:\s*700/);
});

test("a missing duration is left out of the list card and the detail, and formatDuration is empty for no time", () => {
  const card = drawList({ nights: [listItem({ durationMs: null })] });
  assert.equal(nodesWith(card, "night-duration").length, 0);
  const text = textsOf(card).join("|");
  assert.doesNotMatch(text, /0m|\u00b7|\u2013/);
  assert.deepEqual(nodesWith(card, "night-head")[0].children.map((n) => n.own), ["Sat 19 Dec"]);
  assert.deepEqual(nodesWith(drawList({ nights: [listItem()] }), "night-head")[0].children.map((n) => n.own), ["Sat 19 Dec", "7h 2m"]);

  const detail = drawDetail(fixture({}, { durationMs: null }));
  assert.equal(nodesWith(detail, "when-duration").length, 0);
  assert.doesNotMatch(textsOf(nodesWith(detail, "report-head")[0]).join("|"), /0m|\u00b7 \u00b7/);

  for (const bad of [null, undefined, 0, -5, -90000, NaN, Infinity, "90000", 400]) assert.equal(page.formatDuration(bad), "", String(bad));
  assert.equal(page.formatDuration(90000), "1m 30s");
  assert.equal(page.formatDuration(7620000), "2h 7m");
  assert.equal(page.formatDuration(25320000), "7h 2m");
  assert.equal(page.formatDuration(2520000), "42m");
  assert.equal(page.formatDuration(185000), "3m 05s");
  assert.equal(page.formatDuration(45000), "45s");
});

test("an empty night is the chain row and the verdict line; an empty list is one line", () => {
  const empty = fixture({ kept: 0, discarded: 0, notProven: 0, passed: 0, failed: 0, notComputed: 0, skipped: 0 }, { empty: true, pullRequest: null, notComputed: null, verdict: { text: "Nothing was changed: 1 candidate examined and skipped, so no gate conditions were evaluated.", tone: "neutral" } });
  const root = drawDetail(empty);
  assert.deepEqual(root.children.map((n) => n.className.split(" ")[0]), ["report-head", "verdict"]);
  assert.equal(root.children[1].own, empty.verdict.text);
  assert.equal(nodesWith(root, "tile").length, 0);
  assert.equal(nodesWith(root, "region").length, 0);

  const line = drawList({ generatedAt: "x", nights: [] });
  assert.deepEqual(textsOf(line), ["No night reports yet. The first one appears after the first overnight run."]);
  assert.equal(page.reportListView({ nights: [] }, "").empty, true);
  assert.equal(page.reportListView(null, "").empty, true);
});

test("the list: a card per night with date, duration, verdict and pills; the selected card is marked", () => {
  const list = { generatedAt: "x", nights: [listItem({ id: "n-2", pullRequest: null, kept: 0, discarded: 4, durationMs: null }), listItem({ id: "n-1" })] };
  const root = drawList(list, "n-1");
  const cards = nodesWith(root, "night-card");
  assert.deepEqual(cards.map((c) => c.attrs.href), ["#reports/n-2", "#reports/n-1"]);
  assert.deepEqual(cards.map((c) => c.attrs["aria-current"]), [undefined, "true"]);
  assert.deepEqual(nodesWith(cards[0], "pill").map((p) => p.own), ["0 kept", "4 discarded"]);
  assert.deepEqual(nodesWith(cards[1], "pill").map((p) => p.own), ["2 kept", "1 discarded", "Pull request #41 open"]);
  assert.equal(nodesWith(cards[1], "night-verdict")[0].own, "Kept 2 of 3 attempted changes.");
  assert.deepEqual(JSON.parse(JSON.stringify(page.listCardView(listItem()))), {
    id: "night-x", href: "#reports/night-x", date: "Sat 19 Dec", time: "", kind: "", duration: "7h 2m", verdict: "Kept 2 of 3 attempted changes.", notComputed: 2, pills: ["2 kept", "1 discarded", "Pull request #41 open"],
  });
});

test("no second source of counts: other numbers in give exactly those numbers out, and no number is derived in the script", () => {
  for (const n of [{ kept: 3, discarded: 11, notProven: 40 }, { kept: 11, discarded: 40, notProven: 3 }, { kept: 40, discarded: 3, notProven: 11 }]) {
    const detail = fixture({ ...n, passed: n.kept + 100, failed: n.discarded + 200, notComputed: n.notProven + 300, skipped: n.kept + 400 });
    const root = drawDetail(detail);
    assert.deepEqual(nodesWith(root, "tile-value").map((t) => t.own), [String(n.kept), String(n.discarded), String(n.notProven)]);
    const [region] = nodesWith(root, "region").filter((r) => r.dataset.region === "checks");
    assert.deepEqual(nodesWith(region, "pill").map((p) => p.own), [
      `${n.kept + 100} passed`, `${n.discarded + 200} failed`, `${n.notProven + 300} not computed`, `${n.kept + 400} skipped`,
    ]);
    assert.equal(nodesWith(root, "count")[0].own, String(n.notProven + 300));
    const card = drawList({ nights: [listItem({ kept: n.kept, discarded: n.discarded })] });
    assert.deepEqual(nodesWith(card, "pill").map((p) => p.own).slice(0, 2), [`${n.kept} kept`, `${n.discarded} discarded`]);
  }
  // A zero count: passed is still drawn, the other three pills are left out.
  const zeros = drawDetail(fixture({ passed: 0, failed: 0, notComputed: 0, skipped: 0 }, { notComputed: null }));
  const [checks] = nodesWith(zeros, "region").filter((n) => n.dataset.region === "checks");
  assert.deepEqual(nodesWith(checks, "pill").map((p) => p.own), ["0 passed"]);

  // The script fetches five paths and links to the dashboard.
  const fetched = [...js.matchAll(/fetch\(\s*"([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(fetched)].sort(), ["/api/briefing", "/api/chat", "/api/reading", "/api/reports", "/api/reports/", "/api/status"]);
  assert.match(js, /fetch\("\/api\/reports\/" \+ encodeURIComponent\(id\)/);
  // Guard, over the reports functions: no length, no count, no arithmetic on a displayed number.
  const section = js.slice(js.indexOf("// ---- the Reports screen"), js.indexOf("  var api = {"));
  assert.ok(section.length > 2000);
  assert.doesNotMatch(section, /\.length\b/);
  assert.doesNotMatch(section, /\.filter\([^)]*\)\.length/);
  assert.doesNotMatch(section, /\.(?:reduce|sort)\(/);
  assert.doesNotMatch(js, /\b(?:lines|sections|nights|changes|attention)\.length/);
  assert.doesNotMatch(js, /\.length\s*\+\s*["']/);
});

test("CSS facts: list width, no two columns on the phone, key column, pills, back control, themes", () => {
  const desktopAt = css.indexOf("@media (min-width: 900px)");
  const desktop = css.slice(desktopAt);
  assert.match(desktop, /\.reports-grid\s*\{[^}]*grid-template-columns:\s*350px minmax\(0, 1fr\)/);
  assert.match(desktop, /\.reports-list-col, \.reports-detail-col\s*\{[^}]*overflow-y:\s*auto/);
  // Below 900px there is no grid for the reports view: one column at a time, chosen by data-mode.
  const before = css.slice(0, desktopAt);
  assert.doesNotMatch(before, /\.reports-grid\s*\{/);
  const phone = css.match(/@media \(max-width: 899px\)\s*\{([\s\S]*?)\n\}/)[1];
  assert.doesNotMatch(phone, /grid-template-columns|display:\s*grid/);
  assert.match(phone, /\.reports-grid\[data-mode="list"\] \.reports-detail-col\s*\{\s*display:\s*none/);
  assert.match(phone, /\.reports-grid\[data-mode="detail"\] \.reports-list-col\s*\{\s*display:\s*none/);
  assert.match(desktop, /\.back\s*\{\s*display:\s*none/);

  assert.match(rule(".fold .key"), /overflow-wrap:\s*anywhere/);
  assert.match(rule(".fold > summary"), /flex-wrap:\s*wrap/);
  assert.match(rule(".fold > summary"), /min-height:\s*44px/);
  assert.match(rule(".facts"), /grid-template-columns:\s*fit-content\(33%\)/);
  // No fixed-width key column: a key column is never a bare px or em width.
  for (const r of ruleMap().filter((x) => /facts|\.change|\.fold/.test(x.selector))) assert.doesNotMatch(r.body, /grid-template-columns:\s*\d+(?:px|em)\s/, r.selector);

  assert.ok(ruleMap().filter((r) => /pill/.test(r.selector)).length >= 4);
  for (const r of ruleMap().filter((x) => /pill/.test(x.selector))) assert.doesNotMatch(r.body, /height|nowrap|ellipsis|overflow:\s*hidden/, r.selector);
  assert.ok(Number(rule(".back").match(/min-height:\s*(\d+)px/)[1]) >= 44);
  assert.match(rule(".tiles"), /grid-template-columns:\s*repeat\(auto-fit, minmax\(\d+px, 1fr\)\)/);
  assert.doesNotMatch(css, /iframe/);

  const names = (body) => [...body.matchAll(/(--[a-z-]+)\s*:/g)].map((m) => m[1]).sort();
  const light = rule(":root");
  assert.deepEqual(names(rule(':root[data-theme="dark"]')), names(light));
  assert.deepEqual(names(rule(':root:not([data-theme="light"])')), names(light));
});

test("HTML facts: no frame, a list region and a detail region, the back control, nothing inline or external", () => {
  assert.equal((html.match(/<iframe/g) ?? []).length, 0);
  const view = html.slice(html.indexOf('id="view-reports"'), html.indexOf("</main>"));
  assert.match(view, /<h2 id="reports-title">Night reports<\/h2>/);
  assert.match(view, /id="reports-list"/);
  assert.match(view, /id="reports-detail"/);
  assert.match(view, /<button type="button" id="reports-back" class="back" aria-label="Back to night reports">/);
  assert.ok(view.indexOf('id="reports-list"') < view.indexOf('id="reports-detail"'));
  for (const gone of ["Refresh", 'id="generated"', 'id="frame-note"', "Open full screen"]) assert.ok(!view.includes(gone), gone);
  // The Open the full record link is drawn by the script into the Proof section, to /dashboard/.
  assert.match(js, /fullRecordLink\(doc, "", "Open the full record"\)/);
  assert.match(js, /link\.setAttribute\("href", "\/dashboard\/"\)/);
  assert.match(js, /setAttribute\("rel", "noopener"\)/);
  for (const [name, text] of [["index.html", html], ["app.js", js], ["app.css", css]]) assert.doesNotMatch(text, /https?:\/\//i, name);
  assert.doesNotMatch(html, /\sstyle\s*=|\son[a-z]+\s*=|<style|<script(?![^>]*\ssrc=)/i);
  assert.doesNotMatch(js, /innerHTML|document\.cookie|sessionStorage/);
  const storage = [...js.matchAll(/localStorage(.{0,40})/g)].map((m) => m[1]);
  for (const use of storage) assert.match(use, /^\.(?:get|set)Item\("devpal-theme"[,)]/);
});

test("reportFromHash only returns plain ids", () => {
  assert.equal(page.reportFromHash("#reports/night-1"), "night-1");
  assert.equal(page.reportFromHash("#reports/2026-12-19.a_b"), "2026-12-19.a_b");
  for (const bad of ["#reports", "#reports/", "#today", "#reports/../x", "#reports/a b", "#reports/a/b", "#reports/a%20b", "reports/x", "", undefined, null, 5]) {
    assert.equal(page.reportFromHash(bad), "", String(bad));
  }
  assert.equal(page.tabFromHash("#reports/night-1"), "reports");
  assert.equal(page.tabFromHash("#reports"), "reports");
  assert.equal(page.tabFromHash("#today"), "today");
});
