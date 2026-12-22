// The Today screen: the page renders the briefing object and never computes a count.
// No browser is started; the render tests use a tiny fake document, the layout facts are read from the CSS text.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { createWebServer } from "../web/server.mjs";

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
    this.hidden = false;
    this.dataset = {};
    this.attrs = {};
    this.children = [];
    this.own = "";
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.own = String(value); this.children = []; }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join(""); }
}
const fakeDoc = { createElement: (tag) => new FakeNode(tag) };
const walk = (node, visit) => { visit(node); node.children.forEach((child) => walk(child, visit)); };
const render = (briefing) => {
  const root = new FakeNode("div");
  page.renderBriefing(fakeDoc, root, page.briefingView(briefing, new Date(2026, 11, 21, 7, 30)));
  return root;
};
// Every text in document order.
const textsOf = (root) => {
  const out = [];
  walk(root, (node) => { if (node.own !== "") out.push(node.own); });
  return out;
};
test("the page says which night it shows above everything about it, and every request carries the picked night", () => {
  const night = { picked: true, found: true, text: "Showing the night of Saturday 19 December 2026, the one you picked: run r4, 20:21 to 02:21." };
  for (const sections of [[], [{ id: "overnight", title: "Overnight", lines: [{ text: "18 changes made", source: {} }] }]]) {
    const texts = textsOf(render({ generatedAt: "2026-12-21T02:00:00.000Z", verdict: { text: "Nothing was kept.", tone: "neutral" }, sections, unavailable: [], night }));
    assert.equal(texts.indexOf(night.text), texts.indexOf("Nothing was kept.") - 1);
  }
  const inPage = { URLSearchParams, module: { exports: {} } };
  vm.runInNewContext(js, inPage);
  const { pageQuery } = inPage.module.exports;
  assert.equal(pageQuery("Asia/Kolkata", "?night=2026-12-19"), "?tz=Asia%2FKolkata&night=2026-12-19");
  assert.equal(pageQuery("", "?night=2026-12-19"), "?night=2026-12-19");
  assert.equal(pageQuery("UTC", ""), "?tz=UTC");
  assert.equal(pageQuery("", ""), "");
});

const nodesWith = (root, className) => {
  const out = [];
  walk(root, (node) => { if (node.className.split(" ").includes(className)) out.push(node); });
  return out;
};

// ---- a briefing fixture -----------------------------------------------------------------------------
const src = (kind, label, ref) => ({ kind, label, ref });
const fixture = (n = { passed: 12, failed: 1, notComputed: 7 }) => ({
  generatedAt: "2026-12-21T07:30:00.000Z",
  window: "the last night",
  note: "Window: the last session.",
  verdict: { text: "The overnight run was rejected by the gate.", tone: "bad" },
  sections: [
    {
      id: "yourDay",
      title: "Your day",
      lines: [
        { text: "09:30 Standup with design", source: src("calendar", "Calendar", "evt-1") },
        { text: "All day: Release freeze", source: src("calendar", "Calendar", "evt-2") },
        { text: "Dentist, bring the form", source: src("calendar", "Calendar", "evt-3") },
      ],
    },
    { id: "whileYouSlept", title: "While you slept", lines: [{ text: "Two people wrote about the budget", source: src("mail", "Mail", "msg-1") }] },
    { id: "highlights", title: "Highlights", lines: [{ text: "Invoice from the printer", source: src("mail", "Mail", "msg-2") }] },
    {
      id: "overnight",
      title: "Overnight",
      lines: [
        { text: "The agent proposed one change", source: src("run", "Run 2026-12-21", "run-abc") },
        { text: "The chain verified", source: src("chain", "Chain", "attestations.jsonl") },
        { text: "The proposal was rejected", source: src("attestation", "Attestation 9", "9") },
      ],
      card: {
        pullRequest: { number: 41, url: "https://github.com/o/r/pull/41", state: "open", label: "Pull request #41 open", more: 2, source: src("attestation", "Attestation 9", "9") },
        checks: { ...n, total: n.passed + n.failed + n.notComputed, source: src("run", "Run 2026-12-21", "run-abc") },
        notComputed: {
          count: n.notComputed,
          text: `${n.notComputed} checks not computed`,
          detail: "Not computed: sonar, tests. A check that is not computed counts as a refusal.",
          source: src("run", "Run 2026-12-21", "run-abc"),
        },
      },
    },
  ],
  unavailable: [{ kind: "mail", reason: "gmail request failed" }],
});

test("sections render in the briefing's order and every line is followed by its source line", () => {
  const briefing = fixture();
  const root = render(briefing);
  const texts = textsOf(root);
  const titles = nodesWith(root, "section-title").map((node) => node.own);
  assert.deepEqual(titles, ["Your day", "While you slept", "Highlights", "Overnight"]);
  for (const section of briefing.sections) {
    for (const line of section.lines) {
      const text = page.splitTime(line.text).text;
      const at = texts.indexOf(text);
      assert.ok(at >= 0, text);
      assert.equal(texts[at + 1], page.sourceText(line.source), text);
    }
  }
  // The times sit in their own key cell, a line without a time has an empty one.
  const keys = nodesWith(root, "key").map((node) => node.own);
  assert.deepEqual(keys.slice(0, 3), ["09:30", "All day", ""]);
  assert.ok(texts.includes("Mail could not be read: gmail request failed."));
  assert.ok(texts.includes("Window: the last session."));
  const buttons = [];
  walk(root, (node) => { if (node.tag === "button" || node.tag === "a") buttons.push(node.own); });
  assert.deepEqual(buttons, ["Listen", "Open pull request", "See the full report"]);
  const open = nodesWith(root, "button").find((node) => node.tag === "a");
  assert.equal(open.attrs.target, "_blank");
  assert.equal(open.attrs.rel, "noopener");
});

test("a source that is not in the briefing is absent, and a card needs its section", () => {
  const all = fixture();
  const onlyNight = { ...all, unavailable: [], note: null, sections: [{ ...all.sections[3], lines: [{ text: "The agent proposed one change", source: src("run", "Run", "run-abc") }] }] };
  const nightRoot = render(onlyNight);
  const text = textsOf(nightRoot).join("\n");
  // The absent sections are not drawn: no title, no box, no line. One note says nothing was recorded for them.
  assert.deepEqual(nodesWith(nightRoot, "section-title").map((node) => node.own), ["Overnight"]);
  assert.equal(nodesWith(nightRoot, "section").length, 1);
  assert.ok(text.includes("Nothing else is recorded for today beyond the overnight run."));
  assert.doesNotMatch(text, /mail|calendar|google|slack|discord/i);

  const onlyDay = { ...all, sections: [all.sections[0]] };
  const day = render(onlyDay);
  assert.equal(nodesWith(day, "overnight").length, 0);
  assert.equal(nodesWith(day, "pill").length, 0);
  assert.equal(nodesWith(day, "not-computed").length, 0);
  assert.doesNotMatch(textsOf(day).join("\n"), /See the full report|Open pull request/);

  // A card missing from the overnight section: no pills and no buttons except the report one.
  const bare = { ...all, sections: [{ ...all.sections[3], card: undefined }] };
  const root = render(bare);
  assert.equal(nodesWith(root, "pill").length, 0);
  assert.equal(nodesWith(root, "not-computed").length, 0);
  const buttons = [];
  walk(root, (node) => { if (node.tag === "button" || node.tag === "a") buttons.push(node.own); });
  assert.deepEqual(buttons, ["Listen", "See the full report"]);
});

test("a section's summary is its lead line, above the rows and with no source under it", () => {
  const briefing = fixture();
  briefing.unavailable = [];
  briefing.sections[0].lines = [{ text: "Nothing is scheduled in the next 24 hours.", summary: true, source: src("source", "Calendar", "calendar") }];
  briefing.sections[1].lines = [
    { text: "at least 50 messages while you slept.", summary: true, source: src("source", "Mail", "gmail") },
    { text: "Ann: 2 messages", source: src("mail", "Mail", "msg-1") },
  ];
  const root = render(briefing);
  const [day, mail] = nodesWith(root, "section");
  assert.deepEqual(textsOf(day), ["Your day", "Nothing is scheduled in the next 24 hours."]);
  assert.equal(nodesWith(day, "line").length, 0);
  assert.deepEqual(textsOf(mail), ["While you slept", "at least 50 messages while you slept.", "Ann: 2 messages", "Mail \u00b7 message msg-1"]);
  assert.deepEqual(nodesWith(mail, "section-lead").map((node) => node.own), ["at least 50 messages while you slept."]);
  assert.equal(nodesWith(mail, "line").length, 1, "the total is not a row among the senders");
  // It is still read aloud.
  assert.match(page.briefingSpeech(briefing), /Nothing is scheduled in the next 24 hours\. at least 50 messages while you slept\. Ann/);
});

test("a source that was not read gives its reason, and the page does not also say the section is empty", () => {
  const night = fixture().sections[3];
  const draw = (unavailable) => textsOf(render({ ...fixture(), note: null, sections: [night], unavailable })).join("\n");
  const both = draw([{ kind: "calendar", status: "skipped", reason: "not configured" }, { kind: "mail", status: "failed", reason: "request failed" }]);
  assert.match(both, /Calendar was not read: not configured\.\nMail could not be read: request failed\./);
  assert.doesNotMatch(both, /Nothing (?:else )?is recorded|no highlights/);
  const calendarOnly = draw([{ kind: "calendar", status: "skipped", reason: "not configured" }]);
  assert.match(calendarOnly, /Nothing is recorded from while you slept\. There are no highlights to show\./);
  assert.doesNotMatch(calendarOnly, /recorded for your day/);
});

test("the not-computed block shows the briefing's count and words, only when the card has one", () => {
  const root = render(fixture());
  const [block] = nodesWith(root, "not-computed");
  assert.ok(block);
  assert.equal(nodesWith(block, "count")[0].own, "7");
  assert.equal(nodesWith(block, "words")[0].own, "checks not computed");
  assert.match(nodesWith(block, "detail")[0].own, /A check that is not computed counts as a refusal/);
  const pills = nodesWith(root, "pill").map((node) => node.own);
  assert.ok(pills.includes("12 passed, 1 failed, 7 not computed"));
  assert.ok(pills.includes("Pull request #41 open and 2 more"));

  const clean = fixture({ passed: 12, failed: 0, notComputed: 0 });
  delete clean.sections[3].card.notComputed;
  const without = render(clean);
  assert.equal(nodesWith(without, "not-computed").length, 0);
  assert.ok(nodesWith(without, "pill").map((node) => node.own).includes("12 passed"));

  const one = fixture({ passed: 1, failed: 0, notComputed: 1 });
  one.sections[3].card.notComputed.text = "1 check not computed";
  assert.equal(nodesWith(nodesWith(render(one), "not-computed")[0], "words")[0].own, "check not computed");

  const rule = css.match(/\.not-computed\s*\{([^}]*)\}/)[1];
  assert.match(rule, /background:\s*var\(--warn\)/);
  assert.match(rule, /color:\s*var\(--on-warn\)/);
  const countRule = css.match(/\.not-computed \.count\s*\{([^}]*)\}/)[1];
  assert.ok(Number(countRule.match(/font-size:\s*(\d+)px/)[1]) >= 32);
  assert.match(countRule, /font-weight:\s*700/);
});

test("the empty briefing is the greeting, the verdict line and one deliberate empty state", () => {
  const empty = {
    generatedAt: "2026-12-21T07:30:00.000Z",
    window: "the last 7 days",
    note: "Window: ignored here.",
    verdict: { text: "Nothing ran in the last 7 days, and no mail or calendar is connected.", tone: "neutral" },
    sections: [],
    unavailable: [{ kind: "mail", reason: "unreadable" }],
  };
  const view = page.briefingView(empty, new Date(2026, 11, 21, 7, 30));
  assert.equal(view.empty, true);
  const texts = textsOf(render(empty));
  assert.deepEqual(texts, ["Listen", view.day, "Good morning", empty.verdict.text, page.NOTHING_RECORDED, "No run, message or event is recorded in it.", "Mail could not be read: unreadable."]);
  assert.match(empty.verdict.text, /last 7 days/);
});

test("no second source of counts: the numbers are the briefing's, and the script derives none", () => {
  for (const n of [{ passed: 3, failed: 0, notComputed: 3 }, { passed: 11, failed: 2, notComputed: 11 }, { passed: 40, failed: 5, notComputed: 40 }]) {
    const root = render(fixture(n));
    assert.equal(nodesWith(root, "count")[0].own, String(n.notComputed));
    const pills = nodesWith(root, "pill").map((node) => node.own);
    const checks = pills.find((text) => text.includes("passed"));
    assert.equal(checks, `${n.passed} passed${n.failed > 0 ? `, ${n.failed} failed` : ""}, ${n.notComputed} not computed`);
    const numbers = pills.flatMap((text) => text.match(/\d+/g) ?? []).sort();
    const expected = [String(n.passed), String(n.notComputed), "41", "2", ...(n.failed > 0 ? [String(n.failed)] : [])].sort();
    assert.deepEqual(numbers, expected);
  }
  // The script fetches six paths (the report night is /api/reports/ plus an encoded id); /dashboard/ is only linked to.
  const fetched = [...js.matchAll(/fetch\(\s*"([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(fetched)].sort(), ["/api/briefing", "/api/chat", "/api/reading", "/api/reports", "/api/reports/", "/api/status"]);
  const paths = new Set([...js.matchAll(/"(\/(?:api|dashboard)[^"]*)"/g)].map((m) => m[1]));
  for (const p of paths) assert.ok(["/api/briefing", "/api/chat", "/api/reading", "/api/reports", "/api/reports/", "/api/status", "/dashboard/"].includes(p), p);
  // Guard: a number a person reads must be a value of the briefing, never a length or a filtered count.
  assert.doesNotMatch(js, /\b(?:lines|sections)\.length/);
  assert.doesNotMatch(js, /\.filter\([^)]*\)\.length/);
  assert.doesNotMatch(js, /\.length\s*\+\s*["']/);
});

test("splitTime, greetingFor, sourceText and briefingSpeech", () => {
  const split = (line) => ({ ...page.splitTime(line) });
  assert.deepEqual(split("09:30 Standup"), { time: "09:30", text: "Standup" });
  assert.deepEqual(split("All day: Release freeze"), { time: "All day", text: "Release freeze" });
  assert.deepEqual(split("Dentist at 09:30"), { time: "", text: "Dentist at 09:30" });
  const at = (h, m) => new Date(2026, 11, 21, h, m);
  assert.equal(page.greetingFor(at(5, 0)), "Good morning");
  assert.equal(page.greetingFor(at(11, 59)), "Good morning");
  assert.equal(page.greetingFor(at(12, 0)), "Good afternoon");
  assert.equal(page.greetingFor(at(17, 59)), "Good afternoon");
  assert.equal(page.greetingFor(at(18, 0)), "Good evening");
  assert.equal(page.sourceText(src("run", "Run 2026-12-21", "run-abc")), "Run 2026-12-21 \u00b7 run run-abc");
  assert.equal(page.sourceText(src("attestation", "Attestation 9", "9")), "Attestation 9 \u00b7 attestation 9");
  assert.equal(page.sourceText(src("chain", "Chain, 4 records", "0123456789ab")), "Chain, 4 records \u00b7 chain head 0123456789ab");
  assert.equal(page.sourceText(src("chain", "Chain, 4 records", "attestations.jsonl")), "Chain, 4 records \u00b7 attestations.jsonl");
  assert.equal(page.sourceText(src("calendar", "Calendar", "evt-1")), "Calendar \u00b7 event evt-1");
  assert.equal(page.sourceText(src("mail", "Mail", "msg-1")), "Mail \u00b7 message msg-1");
  assert.match(page.formatDay("2026-12-21T12:00:00.000Z"), /21/);

  const briefing = fixture();
  briefing.sections[0].lines[2].text = "Read https://example.com/notes before lunch.";
  const speech = page.briefingSpeech(briefing);
  assert.match(speech, /^The overnight run was rejected by the gate\. 09:30 Standup with design\. /);
  assert.doesNotMatch(speech, /Attestation|Calendar|run-abc|:\/\/|example\.com/);
  assert.match(speech, /Read\s+before lunch$|before lunch\./);
});

test("the CSS facts of the layout", () => {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
  const pillRules = rules.filter((r) => /pill/.test(r.selector));
  assert.ok(pillRules.length >= 1);
  for (const r of pillRules) assert.doesNotMatch(r.body, /height|nowrap|ellipsis|overflow:\s*hidden/, r.selector);
  const pill = rules.find((r) => r.selector === ".pill").body;
  assert.match(pill, /display:\s*inline-flex/);
  assert.match(pill, /padding:/);
  assert.match(pill, /border-radius:/);
  assert.match(pill, /overflow-wrap:\s*anywhere/);
  assert.match(pill, /max-width:\s*100%/);

  assert.match(rules.find((r) => r.selector === ".briefing-grid").body, /grid-template-columns:\s*fit-content\(33%\)/);
  assert.match(rules.find((r) => r.selector === ".line .key").body, /overflow-wrap:\s*anywhere/);
  assert.match(rules.find((r) => r.selector === ".section").body, /grid-template-columns:\s*subgrid/);
  assert.match(css, /@supports not \(grid-template-columns: subgrid\)\s*\{[^}]*\.section[^}]*grid-template-columns:\s*5\.5em/);

  // Bars: 56px on the desktop, 64px (plus the inset) at the bottom of the phone.
  const desktop = css.slice(css.indexOf("@media (min-width: 900px)"));
  assert.match(desktop, /\.bar\s*\{[^}]*height:\s*56px/);
  assert.match(css, /--tabbar-h:\s*calc\(64px \+ env\(safe-area-inset-bottom/);
  assert.match(rules.find((r) => r.selector === ".tabs-bottom").body, /height:\s*64px/);
  assert.match(desktop, /\.tabbar\s*\{\s*display:\s*none/);
  assert.match(desktop, /grid-template-columns:\s*minmax\(0, 1fr\) 380px/);
  assert.match(desktop, /\.pane\s*\{[^}]*border-left:/);
  // The dock sits above the tab bar on the phone.
  assert.match(rules.find((r) => r.selector === ".dock").body, /bottom:\s*var\(--tabbar-h\)/);
  assert.match(rules.find((r) => r.selector === ".tabbar").body, /height:\s*var\(--tabbar-h\)/);
  assert.match(css, /main\s*\{[^}]*var\(--tabbar-h\)/);
  assert.match(css, /\.today\s*\{[^}]*var\(--dock-h/);

  // Both themes define the same variables, and the amber pair for a refusal is readable in each.
  const names = (body) => [...body.matchAll(/(--[a-z-]+)\s*:/g)].map((m) => m[1]).sort();
  const light = rules.find((r) => r.selector === ":root").body;
  const dark = rules.find((r) => r.selector === ':root[data-theme="dark"]').body;
  const system = rules.find((r) => r.selector === ':root:not([data-theme="light"])').body;
  assert.deepEqual(names(dark), names(light));
  assert.deepEqual(names(system), names(light));
  assert.ok(names(light).includes("--warn") && names(light).includes("--on-warn") && !names(light).includes("--alarm"));
  assert.match(css, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/);
  assert.match(css, /:root\[data-theme="light"\]\s*\{\s*color-scheme:\s*light/);
  const value = (body, name) => body.match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})`))[1];
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const body of [light, dark, system]) {
    const [a, b] = [luminance(value(body, "--warn")), luminance(value(body, "--on-warn"))].sort((x, y) => y - x);
    assert.ok((a + 0.05) / (b + 0.05) >= 4.5);
  }
});

test("the HTML facts of the shell", () => {
  assert.equal((html.match(/role="tablist"/g) ?? []).length, 2);
  assert.equal((html.match(/role="tab"/g) ?? []).length, 4);
  const top = html.match(/class="tabs tabs-top"[\s\S]*?<\/div>/)[0];
  const bottom = html.match(/class="tabs tabs-bottom"[\s\S]*?<\/div>/)[0];
  const labels = (block) => [...block.matchAll(/<button[^>]*>(?:<svg[\s\S]*?<\/svg><span>)?([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(labels(top), ["Today", "Reports"]);
  assert.deepEqual(labels(bottom), ["Today", "Reports"]);
  assert.match(bottom, /<svg[\s\S]*<svg/);
  assert.match(html, /<header class="bar">/);
  assert.equal((html.match(/<main>/g) ?? []).length, 1);
  assert.equal((html.match(/<main/g) ?? []).length, 1);
  assert.equal((html.match(/<h1/g) ?? []).length, 1);
  assert.match(html, /<title>DevPal<\/title>/);
  assert.match(html, /id="view-today"/);
  assert.match(html, /id="view-reports"[^>]*hidden/);
  const reports = html.slice(html.indexOf('id="view-reports"'), html.indexOf("</main>"));
  // The Reports view holds a list region and a detail region, and no frame.
  assert.equal((reports.match(/<iframe/g) ?? []).length, 0);
  assert.equal((html.match(/<iframe/g) ?? []).length, 0);
  assert.match(reports, /id="reports-list"/);
  assert.match(reports, /id="reports-detail"/);
  for (const id of ["theme", "today-date", "briefing-refresh", "log", "answer", "chat-form"]) assert.match(html, new RegExp(`id="${id}"`), id);
  // The Listen button is part of the rendered card, so it is created by the script, once.
  assert.match(js, /setAttribute\("id", "listen"\)/);
  assert.doesNotMatch(html, /id="listen"/);
  assert.match(html, />Ask about this morning</);
  assert.ok(html.includes("Answers about the run come from the night report. Nothing here can change your repository, your mail or your calendar."));
  assert.match(html, /<time id="today-date"/);
  for (const [name, text] of [["index.html", html], ["app.js", js], ["app.css", css]]) assert.doesNotMatch(text, /https?:\/\//i, name);
  assert.doesNotMatch(html, /xmlns/);
  assert.doesNotMatch(html, /\sstyle\s*=|\son[a-z]+\s*=|<style|<script(?![^>]*\ssrc=)/i);
});

test("the theme helper and the storage rule", () => {
  assert.equal(page.nextTheme("light"), "dark");
  assert.equal(page.nextTheme("dark"), "light");
  assert.equal(page.nextTheme(undefined), "dark");
  assert.equal(page.tabFromHash("#reports"), "reports");
  assert.equal(page.tabFromHash("#today"), "today");
  assert.equal(page.tabFromHash(""), "today");
  assert.equal(page.tabFromHash("#nonsense"), "today");
  assert.equal(page.tabFromHash("#reports/night-1"), "reports");
  const uses = [...js.matchAll(/localStorage(.{0,40})/g)].map((m) => m[1]);
  assert.ok(uses.length >= 2);
  for (const use of uses) assert.match(use, /^\.(?:get|set)Item\("devpal-theme"[,)]/);
  assert.doesNotMatch(js, /sessionStorage|document\.cookie|indexedDB/);
  assert.match(js, /try \{\s*chosen = localStorage\.getItem/);
});

// ---- the server serves the page and the briefing behind the cookie ---------------------------------------
const TOKEN = ["tok", "t".repeat(30)].join("-");
const COOKIE = { cookie: `ns_k=${TOKEN}` };
const temps = [];
const open = [];
after(async () => {
  for (const close of open) await close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function get(port, target, headers = COOKIE) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: target, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the server serves the page files and /api/briefing with the cookie, and refuses both without it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-today-"));
  temps.push(dir);
  const runs = path.join(dir, "runs");
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, "attestations.jsonl"), "");
  const server = createWebServer({
    repo: ROOT,
    runs,
    env: {},
    fetch: async () => {
      throw new Error("no network in tests");
    },
    now: () => "2026-12-21T07:30:00.000Z",
    log: () => {},
    token: TOKEN,
    outDir: path.join(dir, "dashboard"),
    timeoutMs: 1_000,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();

  for (const [target, body] of [["/", html], ["/app.js", js], ["/app.css", css]]) {
    const ok = await get(port, target);
    assert.equal(ok.status, 200, target);
    assert.equal(ok.text, body, target);
    assert.equal((await get(port, target, {})).status, 401, target);
  }
  const zone = encodeURIComponent("Europe/London");
  const briefing = await get(port, `/api/briefing?tz=${zone}`);
  assert.equal(briefing.status, 200);
  const data = JSON.parse(briefing.text);
  assert.equal(typeof data.verdict.text, "string");
  assert.ok(Array.isArray(data.sections));
  assert.equal((await get(port, `/api/briefing?tz=${zone}`, {})).status, 401);
});
