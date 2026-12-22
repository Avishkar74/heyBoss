// The six polish items. Server facts (run type, the plain sentence, the tone) come from real hashed records in temp
// directories; page facts come from the rendered tree (a small fake document) and from the CSS and HTML text.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { appendAttestation } from "../harness/attest.mjs";
import { collect } from "../dashboard/collect.mjs";
import { reportDetail, reportList, NIGHT_RUN_MS } from "../dashboard/reports.mjs";

const PAGE = path.join(fileURLToPath(new URL("../../", import.meta.url)), "ops", "web", "page");
const js = fs.readFileSync(path.join(PAGE, "app.js"), "utf8");
const css = fs.readFileSync(path.join(PAGE, "app.css"), "utf8");
const html = fs.readFileSync(path.join(PAGE, "index.html"), "utf8");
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
const everyNode = (root) => { const out = []; walk(root, (node) => out.push(node)); return out; };

const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector.trim().replace(/\s+/g, " "),
  body,
  props: Object.fromEntries([...body.matchAll(/([a-z-]+)\s*:\s*([^;]+);?/g)].map(([, name, value]) => [name, value.trim()])),
}));
const rulesFor = (selector) => rules.filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector));
const propOf = (selector, name) => rulesFor(selector).map((rule) => rule.props[name]).find((value) => value !== undefined);

// ---- real records ----
const temps = [];
after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
const stage = (name, status, detail) => ({ name, status, ...(detail === undefined ? {} : { detail }) });
const PASSES = [stage("scope", "passed"), stage("tests", "passed")];
let counter = 0;
function night(runId, state, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-polish-"));
  temps.push(dir);
  const file = path.join(dir, "attestations.jsonl");
  if (state !== null) {
    fs.mkdirSync(path.join(dir, runId), { recursive: true });
    fs.writeFileSync(path.join(dir, runId, "state.json"), JSON.stringify({ runId, chore: "schedule", steps: {}, ...state }));
  }
  entries.forEach((over, i) => {
    counter += 1;
    appendAttestation(file, {
      runId: `${runId}-c${i + 1}`, chore: "other", candidate: { id: `c-${counter}`, title: `Change ${counter}` }, baseCommit: "a".repeat(40),
      decision: "reject", reason: "gate red", gate: { pass: false, digest: "d".repeat(64), stages: PASSES }, builder: { name: "b", attempts: 1 }, ...over,
    }, () => `2026-12-1${i}T10:00:00.000Z`.replace("2026-12-10", "2026-12-17"));
  });
  return collect({ runsDir: dir, attestationsFile: file });
}
const red = (stages, over = {}) => ({ gate: { pass: false, digest: "d".repeat(64), stages }, ...over });
const detailOf = (model) => reportDetail(model, model.nights[0].id);

// ---- 1. amber for a refusal, red only for a failure ----
test("1. server: not computed and unfinished are warn, only a check that ran and failed is bad", () => {
  const refused = detailOf(night("r1", { status: "done", createdAt: "2026-12-17T09:00:00.000Z" }, [red([...PASSES, stage("static-analysis", "unavailable", "no analysis")])]));
  assert.equal(refused.verdict.tone, "warn");
  const failed = detailOf(night("r2", { status: "done", createdAt: "2026-12-17T09:00:00.000Z" }, [red([stage("scope", "passed"), stage("tests", "failed")])]));
  assert.equal(failed.verdict.tone, "bad");
  const unfinished = detailOf(night("r3", { status: "running", createdAt: "2026-12-17T09:00:00.000Z" }, [red(PASSES)]));
  assert.equal(unfinished.verdict.tone, "warn");
});

test("1. CSS: the not-computed block, the list badge and the warn verdict are amber, never the failure red", () => {
  for (const selector of [".not-computed", ".night-card .nc-badge"]) {
    assert.equal(propOf(selector, "background"), "var(--warn)", selector);
    assert.equal(propOf(selector, "color"), "var(--on-warn)", selector);
  }
  assert.equal(propOf('.verdict[data-tone="warn"]', "color"), "var(--warn)");
  assert.equal(propOf('.verdict[data-tone="bad"]', "color"), "var(--bad)");
  // The three amber rules mention no failure variable at all, and the old alarm pair is gone.
  for (const rule of rules.filter((r) => /not-computed|nc-badge|data-tone="warn"/.test(r.selector))) assert.doesNotMatch(rule.body, /--bad|--error|--red|--alarm/, rule.selector);
  assert.doesNotMatch(css, /--alarm|--on-alarm/);
  // Where the warn pair is defined (light, system dark, chosen dark) it is the Slate design's amber, not a red.
  const amber = [...css.matchAll(/--warn:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1].toLowerCase());
  assert.deepEqual(amber, ["#9a5b00", "#f2b33d", "#f2b33d"]);
  const red = [...css.matchAll(/--bad:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1].toLowerCase());
  for (const hex of amber) assert.ok(!red.includes(hex), `${hex} is not the failure red`);
});

test("1. page: a not-computed state renders no element marked as a failure", () => {
  const detail = {
    id: "n", date: "2026-12-19", start: "2026-12-19T09:00:00.000Z", kindLabel: "Night run", durationMs: 60000,
    chain: { state: "verified", records: 1, text: "Chain verified" }, verdict: { text: "Nothing was kept; 3 checks could not be computed.", tone: "warn" }, empty: false,
    tiles: { kept: 0, discarded: 1, notProven: 0, notProvenText: "none" }, pullRequest: null,
    changes: [{ seq: 1, key: "DOC", title: "Discarded: x", outcome: "discarded", summary: "A summary.", reason: "raw", size: "" }],
    checks: { passed: 2, failed: 0, notComputed: 3, skipped: 0, attention: [{ name: "static-analysis", result: "NOT COMPUTED", evidence: "e" }], passedNames: [] },
    notComputed: { count: 3, text: "3 checks not computed", detail: "d" },
    proof: { proves: "p", doesNotProve: "d", facts: [] },
  };
  const root = new FakeNode("div");
  page.renderReportDetail(doc, root, page.detailView(detail));
  const nodes = everyNode(root);
  assert.equal(nodes.filter((n) => n.dataset.tone === "bad").length, 0);
  assert.equal(nodesWith(root, "verdict")[0].dataset.tone, "warn");
  assert.equal(nodes.filter((n) => /\b(fail|failed|failure|bad|error|alarm)\b/i.test(n.className)).length, 0);
  assert.equal(nodes.filter((n) => n.dataset.state === "broken").length, 0);
  // No failure pill: "failed" appears only when a check failed.
  assert.ok(nodesWith(root, "pill").every((n) => !/failed/.test(n.own)));
  const list = new FakeNode("div");
  page.renderReportList(doc, list, page.reportListView({ nights: [{ id: "n", date: "2026-12-19", start: "2026-12-19T09:00:00.000Z", kindLabel: "Night run", durationMs: 1, kept: 0, discarded: 1, notComputed: 3, verdict: "v", pullRequest: null }] }, ""));
  assert.equal(everyNode(list).filter((n) => /\b(fail|failed|failure|bad|error|alarm)\b/i.test(n.className) || n.dataset.tone === "bad").length, 0);
  // A real failure still reads as one.
  const failing = new FakeNode("div");
  page.renderReportDetail(doc, failing, page.detailView({ ...detail, verdict: { text: "A check failed.", tone: "bad" }, notComputed: null, checks: { ...detail.checks, failed: 1, notComputed: 0 } }));
  assert.equal(nodesWith(failing, "verdict")[0].dataset.tone, "bad");
});

// ---- 2. the empty rectangle ----
test("2. the conversation log is not drawn until it has a message, at every width", () => {
  assert.equal(propOf(".log:empty", "display"), "none");
  const overrides = rules.filter((r) => r.selector.includes(".log") && r.props.display === "block");
  assert.deepEqual(overrides.map((r) => r.selector), []);
  assert.match(html, /<div id="log" class="log"[^>]*><\/div>/, "the log starts with no content");
  assert.match(html, /<section id="answer" class="answer"[^>]*\bhidden\b/, "the answer panel starts hidden");
});

// ---- 3. each night's own date, and its type ----
test("3. server: a night is labelled night run, test run, interrupted or manual, from the run's own record", () => {
  const one = [red(PASSES)];
  const kinds = [
    night("k-night", { status: "done", createdAt: "2026-12-17T09:00:00.000Z", finishedAt: new Date(Date.parse("2026-12-17T09:00:00.000Z") + NIGHT_RUN_MS).toISOString() }, one),
    night("k-test", { status: "done", createdAt: "2026-12-17T09:00:00.000Z", finishedAt: "2026-12-17T09:07:00.000Z" }, one),
    night("k-stopped", { status: "running", createdAt: "2026-12-17T09:00:00.000Z" }, one),
    night("k-manual", null, one),
  ].map((m) => reportList(m).nights[0]);
  assert.deepEqual(kinds.map((n) => n.kind), ["night", "test", "interrupted", "manual"]);
  assert.deepEqual(kinds.map((n) => n.kindLabel), ["Night run", "Test run", "Interrupted", "Manual run"]);
  for (const n of kinds) assert.equal(typeof n.start, "string");
  assert.equal(detailOf(night("k-d", { status: "running", createdAt: "2026-12-17T09:00:00.000Z" }, one)).kindLabel, "Interrupted");
});

test("3. page: every row carries its own date and a type label; short and unfinished runs are kept", () => {
  const at = (y, m, d, h, min) => new Date(y, m, d, h, min).toISOString();
  const nights = [
    { id: "a", date: "2026-12-19", start: at(2026, 11, 19, 14, 51), kindLabel: "Night run", durationMs: 20436543, kept: 0, discarded: 18, notComputed: 18, verdict: "v1", pullRequest: null },
    { id: "b", date: "2026-12-19", start: at(2026, 11, 19, 9, 17), kindLabel: "Interrupted", durationMs: 1034, kept: 0, discarded: 0, notComputed: 0, verdict: "v2", pullRequest: null },
    { id: "c", date: "2026-12-17", start: at(2026, 11, 17, 21, 54), kindLabel: "Test run", durationMs: 310766, kept: 0, discarded: 0, notComputed: 0, verdict: "v3", pullRequest: null },
  ];
  const root = new FakeNode("div");
  page.renderReportList(doc, root, page.reportListView({ nights }, ""));
  const cards = root.children;
  assert.equal(cards.length, 3, "no run is hidden");
  assert.deepEqual(cards.map((c) => nodesWith(c, "night-date")[0].own), ["Sat 19 Dec", "Sat 19 Dec", "Thu 17 Dec"]);
  assert.deepEqual(cards.map((c) => nodesWith(c, "night-duration")[0].own), ["5h 40m", "1s", "5m 11s"]);
  assert.deepEqual(cards.map((c) => nodesWith(c, "night-kind")[0].own), ["14:51 \u00b7 Night run", "09:17 \u00b7 Interrupted", "21:54 \u00b7 Test run"]);
  // The date is the run's own start, not the shifted night date it was filed under.
  const late = page.listCardView({ id: "x", date: "2026-12-17", start: at(2026, 11, 18, 3, 24), kindLabel: "Test run", durationMs: 1, kept: 0, discarded: 0 });
  assert.equal(late.date, "Fri 18 Dec");
  assert.equal(page.listCardView({ id: "y", date: "2026-12-17", durationMs: 1, kept: 0, discarded: 0 }).date, "Thu 17 Dec", "no start: the recorded date");
  // The detail names the type too.
  const view = page.detailView({ id: "a", date: "2026-12-19", start: nights[0].start, kindLabel: "Night run", chain: {}, verdict: {}, tiles: {}, checks: {}, proof: {} });
  const detail = new FakeNode("div");
  page.renderReportDetail(doc, detail, view);
  assert.equal(nodesWith(detail, "kind-label")[0].own, "Night run");
});

// ---- 4. one plain sentence per change ----
test("4. server: a change row has one plain sentence, and the checker's own words stay in reason", () => {
  const evidence = "analyser status unavailable: no SonarQube Cloud analysis exists for nightshift/x: a pull request has to be opened and analysed by CI before it can be judged; a missing analysis is a failure, not a pass";
  const m = night("s1", { status: "done", createdAt: "2026-12-17T09:00:00.000Z" }, [
    red([...PASSES, stage("static-analysis", "unavailable", evidence)], { reason: `gate red: static-analysis [unavailable] ${evidence}` }),
    red([...PASSES, stage("static-analysis", "unavailable", "SONAR_TOKEN is not set in the orchestrator environment")]),
    red([stage("scope", "passed"), stage("tests", "failed")]),
    red(PASSES, { reason: "build-failed" }),
    red(PASSES, { reason: "the builder changed nothing" }),
    { decision: "accept", reason: "kept", gate: { pass: true, digest: "d".repeat(64), stages: PASSES } },
  ]);
  const sentences = reportDetail(m, "s1").changes.map((c) => c.summary);
  assert.deepEqual(sentences, [
    "No pull request was opened, so Sonar could not analyse this change, and a missing analysis counts as a refusal.",
    "Sonar could not be reached because no access token is set, and a check that is not computed counts as a refusal.",
    "Discarded: tests failed.",
    "Discarded: the change did not build.",
    "Discarded: the builder changed nothing, so there was nothing to keep.",
    "Kept: every check ran and passed.",
  ]);
  assert.match(reportDetail(m, "s1").changes[0].reason, /^gate red: static-analysis \[unavailable\] analyser status unavailable/);
  for (const sentence of sentences) assert.doesNotMatch(sentence, /\[unavailable\]|SONAR_TOKEN|analyser status|nightshift\//);
});

test("4. page: the row shows the sentence; the analyser's words sit behind a disclosure", () => {
  const raw = "gate red: static-analysis [unavailable] analyser status unavailable: no SonarQube Cloud analysis exists";
  const detail = {
    id: "n", date: "2026-12-19", start: "2026-12-19T09:00:00.000Z", chain: { state: "verified", records: 1, text: "c" }, verdict: { text: "v", tone: "warn" }, empty: false,
    tiles: { kept: 0, discarded: 1, notProven: 0, notProvenText: "" }, pullRequest: null,
    changes: [{ seq: 1, key: "DOC", title: "Discarded: x", outcome: "discarded", summary: "No pull request was opened, so Sonar could not analyse this change, and a missing analysis counts as a refusal.", reason: raw, size: "" }],
    checks: { passed: 0, failed: 0, notComputed: 0, skipped: 0, attention: [], passedNames: [] }, notComputed: null, proof: { proves: "", doesNotProve: "", facts: [] },
  };
  const root = new FakeNode("div");
  page.renderReportDetail(doc, root, page.detailView(detail));
  const [row] = nodesWith(root, "change");
  const body = row.children[1];
  const [summary] = nodesWith(body, "change-summary");
  assert.equal(summary.own, detail.changes[0].summary);
  const [disclosure] = nodesWith(body, "raw");
  assert.equal(disclosure.tag, "details");
  assert.equal(nodesWith(disclosure, "change-reason")[0].own, raw);
  // Outside the disclosure nothing carries the raw text.
  const outside = [];
  body.children.filter((child) => child !== disclosure).forEach((child) => walk(child, (n) => outside.push(n.own)));
  assert.ok(outside.every((text) => !text.includes("[unavailable]") && !text.includes("analyser status")));
  // A server that sends no summary still shows its reason, as the sentence, with no disclosure.
  const old = new FakeNode("div");
  page.renderReportDetail(doc, old, page.detailView({ ...detail, changes: [{ ...detail.changes[0], summary: undefined }] }));
  assert.equal(nodesWith(old, "change-summary")[0].own, raw);
  assert.equal(nodesWith(old, "raw").length, 0);
});

// ---- 5. the headline is a sentence, not a list item ----
test("5. the Today headline has no bullet, no list marker and no left rule", () => {
  for (const rule of rules.filter((r) => /^\.headline/.test(r.selector))) {
    assert.equal(rule.props.content, undefined, rule.selector);
    assert.equal(rule.props["list-style"], undefined, rule.selector);
    assert.equal(rule.props["border-left"], undefined, rule.selector);
  }
  assert.equal(css.match(/\.headline[^{]*::(before|after)/g), null);
  const root = new FakeNode("div");
  page.renderBriefing(doc, root, page.briefingView({ generatedAt: "2026-12-22T07:30:00.000Z", verdict: { text: "Nothing was kept.", tone: "neutral" }, sections: [] }, new Date(2026, 11, 22, 7, 30)));
  const [headline] = nodesWith(root, "headline");
  assert.equal(headline.tag, "p", "not an li");
  assert.equal(headline.own, "Nothing was kept.");
  assert.ok(!everyNode(root).some((n) => n.tag === "li" || n.tag === "ul"));
});

// ---- 6. small ones ----
test("6. the icon buttons reserve no gap for their hidden words, so the icon sits in the middle", () => {
  const body = css.match(/#send, #mic, #theme\s*\{([^}]*)\}/)[1];
  assert.match(body, /font-size:\s*0;/);
  assert.match(body, /(?:^|\s)gap:\s*0;/);
});

test("6. the pills are fully rounded", () => {
  assert.equal(propOf(".pill", "border-radius"), "999px");
});

test("6. 'Model answers on.' is gone; the note appears only when there is something to know", () => {
  assert.equal(page.formatModelNote({ modelPath: true }), "");
  assert.match(page.formatModelNote({ modelPath: false }), /off/);
  assert.match(page.formatModelNote(null), /not available/);
  assert.doesNotMatch(html, /Model answers on|Checking whether model answers are on/);
  assert.match(html, /<p id="model-note"[^>]*><\/p>/);
  assert.equal(propOf("p.fine:empty", "display"), "none");
});

test("6. the empty state is a quiet line, not a bordered box", () => {
  const rule = rulesFor(".empty-state")[0];
  for (const name of ["border", "border-style", "border-width", "background", "padding", "outline"]) assert.equal(rule.props[name], undefined, name);
  assert.equal(rule.props.color, "var(--muted)");
  for (const r of rules.filter((r) => /empty/.test(r.selector))) assert.doesNotMatch(r.body, /dashed|border/, r.selector);
});

// ---- Today: a not-computed night is amber end to end ----
test("Today: a not-computed night renders no failure-styled element, and a refusal headline is amber", () => {
  const src = { kind: "run", label: "Night report", ref: "r1" };
  const render = (tone) => {
    const root = new FakeNode("div");
    page.renderBriefing(doc, root, page.briefingView({
      generatedAt: "2026-12-22T07:30:00.000Z", verdict: { text: "Nothing was kept: 18 attempts, all rejected.", tone },
      sections: [{ id: "overnight", title: "Overnight", lines: [{ text: "runs 18", source: src }], card: { checks: { passed: 54, failed: 0, notComputed: 18 }, notComputed: { count: 18, text: "18 checks not computed", detail: "Not computed: static-analysis.", source: src } } }],
    }, new Date(2026, 11, 22, 7, 30)));
    return root;
  };
  for (const tone of ["neutral", "warn"]) {
    const root = render(tone);
    const nodes = everyNode(root);
    assert.equal(nodes.filter((n) => n.dataset.tone === "bad").length, 0, tone);
    assert.equal(nodes.filter((n) => /\b(fail|failed|failure|bad|error|alarm)\b/i.test(n.className)).length, 0, tone);
    assert.ok(nodesWith(root, "pill").every((n) => !/failed/.test(n.own)), tone);
    assert.equal(nodesWith(nodesWith(root, "not-computed")[0], "count")[0].own, "18");
  }
  assert.equal(nodesWith(render("warn"), "headline")[0].dataset.tone, "warn");
  assert.equal(propOf('.headline[data-tone="warn"]', "color"), "var(--warn)");
  assert.equal(propOf('.headline[data-tone="bad"]', "color"), "var(--bad)");
  // A real failure still reads as one.
  assert.equal(nodesWith(render("bad"), "headline")[0].dataset.tone, "bad");
});
