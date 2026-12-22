// The structured briefing: sections, sources, the highlight rule, dropped lines, the r4 night and the scan.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendAttestation } from "../harness/attest.mjs";
import { HIGHLIGHT_WORDS, buildBriefing, renderBriefingText } from "../report/briefing.mjs";
import { buildMorningReport, renderPlainText } from "../report/morning.mjs";
import { generate } from "../dashboard/generate.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const T0 = "2026-12-19T22:00:00.000Z";
const WINDOW = { since: "2026-12-19T22:00:00.000Z", until: "2026-12-20T07:00:00.000Z" };
const HEAD = `ab12cd34ef56${"0".repeat(52)}`;
const KINDS = ["run", "attestation", "chain", "calendar", "mail", "source"];
const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

// ---- the shared checker: decides whether a ref resolves without using briefing.mjs ----------------

function resolves(line, fx) {
  const { kind, ref } = line.source;
  if (kind === "run") return fx.runIds.has(ref);
  if (kind === "attestation") return fx.seqs.some((seq) => String(seq) === ref);
  if (kind === "chain") return ref === (fx.head ? fx.head.slice(0, 12) : "attestations.jsonl");
  if (kind === "calendar") return fx.calendarIds.has(ref);
  if (kind === "mail") return fx.mailIds.has(ref);
  // A summary is about a source that was read, and only a summary may say so.
  if (kind === "source") return line.summary === true && fx.okSources.has(ref);
  return false;
}

const BUILT = [];
function check(briefing, fx) {
  for (const section of briefing.sections) {
    assert.ok(section.lines.length > 0, `section ${section.id} is empty`);
    for (const line of section.lines) {
      assert.ok(KINDS.includes(line.source.kind), `kind ${line.source.kind}`);
      assert.ok(typeof line.source.label === "string" && line.source.label !== "", `label of "${line.text}"`);
      assert.ok(resolves(line, fx), `ref ${line.source.kind}:${line.source.ref} of "${line.text}"`);
    }
    for (const [name, member] of Object.entries(section.card ?? {})) {
      if (member === null) continue;
      assert.equal(section.id, "overnight", "only the overnight section carries a card");
      assert.ok(KINDS.includes(member.source.kind) && member.source.label !== "", `card ${name} source`);
      assert.ok(resolves({ source: member.source }, fx), `card ${name} ref ${member.source.kind}:${member.source.ref}`);
    }
  }
}

// ---- hand-built fixtures -----------------------------------------------------------------------

function handReport({ decisions = ["reject"], window = WINDOW, chain = { ok: true, entries: 3, head: HEAD, problem: null } } = {}) {
  const ran = decisions.map((decision, i) => ({
    runId: `s-c${i + 1}`,
    chore: "chore",
    title: "candidate 1",
    decision,
    text: `decision ${decision}`,
    evidence: { attestationSeq: i, proposal: null },
  }));
  const count = (decision) => decisions.filter((d) => d === decision).length;
  return {
    generatedAt: "2026-12-20T07:00:00.000Z",
    window,
    counts: { runs: ran.length, accepted: count("accept"), rejected: count("reject") },
    sections: { ran, needsHuman: [], wentWrong: [], recovered: [] },
    integrity: { chain, attested: ran.map((r) => ({ runId: r.runId, matches: true })), unreadable: [] },
    sessions: [],
  };
}

const emptyReport = (window = WINDOW) =>
  handReport({ decisions: [], window, chain: { ok: true, entries: 0, head: null, problem: null } });

const result = (source, items, status = "ok", reason = null) => ({ source, status, reason, items });
const cal = (id, at, text, who = "") => ({ at, who, text, ref: id === null ? undefined : `calendar:${id}` });
const mail = (id, at, who, text) => ({ at, who, text, ref: id === null ? undefined : `gmail:${id}` });
const minute = (n) => new Date(Date.parse("2026-12-20T00:00:00.000Z") + n * 60_000).toISOString();

function factsOf(report, sources = []) {
  const items = (name) => sources.find((s) => s.source === name)?.items ?? [];
  const after = (prefix) => (item) => (typeof item.ref === "string" && item.ref.startsWith(prefix) ? item.ref.slice(prefix.length) : null);
  const ran = report.sections.ran;
  return {
    runIds: new Set([...ran.map((r) => r.runId), ...(report.sessions ?? []).map((s) => s.sessionId)]),
    seqs: ran.map((r) => r.evidence?.attestationSeq).filter(Number.isInteger),
    head: report.integrity.chain.head,
    calendarIds: new Set(items("calendar").map(after("calendar:")).filter(Boolean)),
    mailIds: new Set(items("gmail").map(after("gmail:")).filter(Boolean)),
    okSources: new Set(sources.filter((s) => s.status === "ok").map((s) => s.source)),
  };
}

function brief(report, sources, options = {}) {
  const briefing = buildBriefing({ report, sources, timeZone: "UTC", ...options });
  const fx = options.fx ?? factsOf(report, sources);
  check(briefing, fx);
  BUILT.push([briefing, fx]);
  return briefing;
}
const ids = (briefing) => briefing.sections.map((s) => s.id);
const sectionOf = (briefing, id) => briefing.sections.find((s) => s.id === id);
const textsOf = (briefing, id) => sectionOf(briefing, id)?.lines.map((l) => l.text);

// ---- fixtures built on a real chain ------------------------------------------------------------

const done = (result) => ({ status: "done", attempts: 1, result });

function chainFacts(file) {
  const entries = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { seqs: entries.map((e) => e.seq), head: entries.length ? entries.at(-1).hash : null };
}

function night(specs) {
  const root = tmp("ns-briefing-night-");
  const runsDir = path.join(root, "runs");
  const chain = path.join(root, "chain.jsonl");
  fs.mkdirSync(runsDir);
  fs.writeFileSync(chain, "");
  specs.forEach((spec, index) => {
    const n = index + 1;
    const runId = `night-20261219-r9-c${n}`;
    const title = "Tidy 3 stale entries in notes/list.txt";
    const createdAt = new Date(Date.parse(T0) + n * 60_000).toISOString();
    const stages = [
      { name: "scope", status: "passed", detail: "ok" },
      { name: "static-analysis", status: "unavailable", detail: `no SonarQube Cloud analysis exists for nightshift/${runId}: none` },
    ];
    const fields = { runId, chore: "fake-chore", candidate: { title }, commit: "ab".repeat(20), branch: `nightshift/${runId}`, gate: { stages }, decision: "reject", reason: "gate red" };
    if (spec.proposal) fields.proposal = spec.proposal;
    const entry = appendAttestation(chain, fields, () => createdAt);
    const steps = { triage: done({ pick: { title } }), build: done({ ok: true, attempts: [{ attempt: 1, code: 0 }] }), gate: done({ stages }), attest: done({ ...entry }) };
    fs.mkdirSync(path.join(runsDir, runId));
    fs.writeFileSync(path.join(runsDir, runId, "state.json"), JSON.stringify({ runId, chore: "fake-chore", status: "done", createdAt, steps, summary: { decision: "reject" } }));
  });
  const report = buildMorningReport({ runsDir, attestationsFile: chain, now: () => T0 });
  const facts = chainFacts(chain);
  const fx = { runIds: new Set(fs.readdirSync(runsDir)), seqs: facts.seqs, head: facts.head, calendarIds: new Set(), mailIds: new Set() };
  return { report, fx, runsDir, chain };
}

// ---- 1 and 2: sources and absent sections --------------------------------------------------------

test("every line of every briefing has a known kind, a label and a ref that resolves", () => {
  const report = handReport({ decisions: ["reject", "reject"] });
  const sources = [
    result("calendar", [cal("e1", "2026-12-20T09:00:00.000Z", "Standup", "boss@x.org")]),
    result("gmail", [mail("m1", minute(60), "Boss <boss@x.org>", "Urgent — now"), mail("m2", minute(30), "Ann <ann@x.org>", "Hi — there")]),
  ];
  const briefing = brief(report, sources);
  assert.deepEqual(ids(briefing), ["yourDay", "whileYouSlept", "highlights", "overnight"]);
  const labels = new Set(briefing.sections.flatMap((s) => s.lines.map((l) => l.source.label)));
  assert.ok(labels.has("Calendar") && labels.has("Mail") && labels.has("Night report, 20 Dec") && labels.has("Chain, 3 records"));
  const { report: nightReport, fx } = night([{}, {}]);
  assert.ok(brief(nightReport, [], { fx }).sections.length > 0);
  // Every briefing built anywhere in this file, checked again by the one shared checker.
  assert.ok(BUILT.length >= 2);
});

test("a source that was read and is empty says so; one that was skipped or failed has no section and gives its reason", () => {
  const report = handReport();
  const base = brief(report, []);
  assert.deepEqual(ids(base), ["overnight"]);
  assert.deepEqual(base.unavailable, []);

  const empty = brief(report, [result("calendar", []), result("gmail", [])]);
  assert.deepEqual(ids(empty), ["yourDay", "whileYouSlept", "overnight"]);
  assert.deepEqual(textsOf(empty, "yourDay"), ["Nothing is scheduled in the next 24 hours."]);
  assert.deepEqual(textsOf(empty, "whileYouSlept"), ["No messages arrived while you slept."]);
  assert.deepEqual(sectionOf(empty, "yourDay").lines[0], { text: "Nothing is scheduled in the next 24 hours.", summary: true, source: { kind: "source", label: "Calendar", ref: "calendar" } });
  assert.deepEqual(empty.unavailable, []);
  // The same with no run in the window: the sources were still read.
  assert.deepEqual(ids(brief(emptyReport(), [result("calendar", []), result("gmail", [])])), ["yourDay", "whileYouSlept"]);

  const skipped = brief(report, [result("calendar", [], "skipped", "not set up"), result("gmail", [], "skipped", "not set up")]);
  assert.deepEqual(ids(skipped), ["overnight"]);
  assert.deepEqual(skipped.unavailable, [
    { kind: "calendar", status: "skipped", reason: "not set up" },
    { kind: "mail", status: "skipped", reason: "not set up" },
  ]);
  assert.ok(renderBriefingText(skipped).includes("Calendar was not read: not set up.\nMail was not read: not set up.\n"));
  const nothing = renderBriefingText(brief(emptyReport(), [result("calendar", [], "skipped", "not set up")]));
  assert.match(nothing, /^Nothing was recorded for .*\nCalendar was not read: not set up\.\n$/);

  const failed = brief(report, [
    result("calendar", [], "failed", "calendar is down"),
    result("gmail", [mail("m1", minute(1), "Ann <a@x.org>", "Urgent — x")], "failed", "mail is down"),
  ]);
  assert.deepEqual(ids(failed), ["overnight"]);
  assert.deepEqual(failed.unavailable, [
    { kind: "calendar", status: "failed", reason: "calendar is down" },
    { kind: "mail", status: "failed", reason: "mail is down" },
  ]);
  const text = renderBriefingText(failed);
  assert.ok(text.includes("Calendar could not be read: calendar is down.\nMail could not be read: mail is down.\n"));
});

// ---- 3: calendar-only and mail-only ---------------------------------------------------------------

test("calendar only: your day, then overnight when there are runs; times follow the time zone", () => {
  const sources = [
    result("calendar", [cal("e1", "2026-12-20T09:00:00.000Z", "Standup"), cal("e2", "2026-12-21", "Offsite")]),
  ];
  const utc = brief(handReport(), sources, { timeZone: "UTC" });
  assert.deepEqual(ids(utc), ["yourDay", "overnight"]);
  assert.deepEqual(textsOf(utc, "yourDay"), ["09:00 Standup", "All day: Offsite"]);
  const india = brief(handReport(), sources, { timeZone: "Asia/Kolkata" });
  assert.deepEqual(textsOf(india, "yourDay"), ["14:30 Standup", "All day: Offsite"]);
  const noRuns = brief(emptyReport(), sources);
  assert.deepEqual(ids(noRuns), ["yourDay"]);
  assert.ok(!ids(utc).some((id) => ["whileYouSlept", "highlights"].includes(id)));
});

test("mail only: while you slept, highlights when the rule matches, and no your day", () => {
  const plain = [
    result("gmail", [
      mail("m1", minute(300), "Ann <ann@x.org>", "Hello — hi"),
      mail("m2", minute(200), "Ann <ann@x.org>", "Again — hi"),
      mail("m3", minute(100), '"Bob" <bob@x.org>', "Lunch — maybe"),
    ]),
  ];
  const quiet = brief(emptyReport(), plain);
  assert.deepEqual(ids(quiet), ["whileYouSlept"]);
  assert.deepEqual(textsOf(quiet, "whileYouSlept"), ["3 messages while you slept.", "Ann: 2 messages", "Bob: 1 message"]);
  // The total is a summary about the mailbox, not a message; the sender rows are not summaries.
  assert.deepEqual(sectionOf(quiet, "whileYouSlept").lines.map((l) => [l.summary === true, l.source.kind, l.source.ref]), [[true, "source", "gmail"], [false, "mail", "m1"], [false, "mail", "m3"]]);
  const capped = brief(emptyReport(), [{ ...plain[0], reason: "3 shown; 4 more not shown" }]);
  assert.equal(textsOf(capped, "whileYouSlept")[0], "at least 3 messages while you slept.");
  assert.equal(sectionOf(capped, "whileYouSlept").lines[0].summary, true);

  const loud = brief(emptyReport(), [result("gmail", [mail("m9", minute(5), "Pay <p@x.org>", "Invoice 7 — due friday")])]);
  assert.deepEqual(ids(loud), ["whileYouSlept", "highlights"]);
});

// ---- 4: the highlight rule ---------------------------------------------------------------------

test("highlights: words in the subject or the snippet, newest first", () => {
  const messages = [
    mail("a", minute(10), "Ops <ops@x.org>", "Security alert — new sign-in"),
    mail("b", minute(70), "Pay <pay@x.org>", "Invoice 42 — please pay"),
    mail("c", minute(40), "HR <hr@x.org>", "Schedule — your INTERVIEW is tomorrow"),
    mail("d", minute(50), "Ann <ann@x.org>", "Lunch — maybe"),
  ];
  const briefing = brief(emptyReport(), [result("gmail", messages)]);
  assert.deepEqual(textsOf(briefing, "highlights"), ["Pay: Invoice 42", "HR: Schedule", "Ops: Security alert"]);
  assert.deepEqual(sectionOf(briefing, "highlights").lines.map((l) => l.source.ref), ["b", "c", "a"]);
  assert.ok(Object.isFrozen(HIGHLIGHT_WORDS));
  for (const word of ["urgent", "invoice", "security alert", "interview", "due"]) assert.ok(HIGHLIGHT_WORDS.includes(word));
});

test("highlights: a sender equal to a calendar organizer; whole words only; nothing without a rule", () => {
  const calendar = result("calendar", [cal("e1", "2026-12-20T09:00:00.000Z", "Review", "Boss@X.org")]);
  const gmail = result("gmail", [
    mail("m1", minute(30), "The Boss <boss@x.org>", "Notes — nothing special"),
    mail("m2", minute(20), "Duel <duel@x.org>", "dueling banjos — undue offers, verifying nothing"),
    mail("m3", minute(10), "Ann <ann@x.org>", "Lunch — maybe"),
  ]);
  const briefing = brief(emptyReport(), [calendar, gmail]);
  assert.deepEqual(textsOf(briefing, "highlights"), ["The Boss: Notes"]);
  const none = brief(emptyReport(), [gmail]);
  assert.equal(sectionOf(none, "highlights"), undefined);
  const due = brief(emptyReport(), [result("gmail", [mail("m4", minute(1), "Ann <ann@x.org>", "Rent — Due tomorrow")])]);
  assert.deepEqual(textsOf(due, "highlights"), ["Ann: Rent"]);
});

test("highlights: at most five, newest first", () => {
  const words = ["urgent", "asap", "deadline", "overdue", "payment", "verify", "expires"];
  const messages = words.map((word, i) => mail(`m${i + 1}`, minute(i + 1), `S${i + 1} <s${i + 1}@x.org>`, `Note ${word} — body`));
  const briefing = brief(emptyReport(), [result("gmail", messages)]);
  assert.deepEqual(sectionOf(briefing, "highlights").lines.map((l) => l.source.ref), ["m7", "m6", "m5", "m4", "m3"]);
});

// ---- 5: dropped lines ----------------------------------------------------------------------------

test("a calendar item or message without a ref is dropped and the counts exclude it", () => {
  const events = [cal("e1", "2026-12-20T09:00:00.000Z", "Standup")];
  const mails = [mail("m1", minute(2), "Ann <a@x.org>", "Hi — x"), mail("m2", minute(1), "Ann <a@x.org>", "Hi — y")];
  const clean = brief(handReport(), [result("calendar", events), result("gmail", mails)]);
  const dirty = brief(handReport(), [
    result("calendar", [...events, cal(null, "2026-12-20T10:00:00.000Z", "Ghost meeting")]),
    result("gmail", [...mails, mail(null, minute(3), "Zed <z@x.org>", "Urgent — ghost")]),
  ]);
  assert.deepEqual(dirty, clean);
  assert.equal(textsOf(dirty, "whileYouSlept")[0], "2 messages while you slept.");
  assert.equal(sectionOf(dirty, "highlights"), undefined);
});

test("a run item with an unknown run id is dropped and nothing else changes", () => {
  const clean = handReport({ decisions: ["reject", "reject"] });
  const ghost = structuredClone(clean);
  ghost.sections.wentWrong.push({ runId: "ghost-c9", text: "step build failed after 1 attempt(s): boom" });
  ghost.sections.needsHuman.push({ runId: "ghost-c9", text: "run is incomplete: nothing recorded" }, { runId: null, text: "orphan" });
  ghost.sections.recovered.push({ runId: "ghost-c9", text: "build took 2 attempts" });
  const withGhost = brief(ghost, []);
  const without = brief(clean, []);
  assert.deepEqual(withGhost, without);
  assert.ok(!JSON.stringify(withGhost).includes("ghost-c9"));
  // A known run's item is kept.
  const known = structuredClone(clean);
  known.sections.wentWrong.push({ runId: "s-c1", text: "step build failed after 1 attempt(s): boom" });
  assert.ok(textsOf(brief(known, []), "overnight").some((line) => line.startsWith("Went wrong:")));
});

// ---- 6: the empty case -----------------------------------------------------------------------------

test("nothing recorded is one line that names the window", () => {
  const bounded = brief(emptyReport(), []);
  assert.deepEqual(bounded.sections, []);
  assert.deepEqual(bounded.verdict, { text: "Nothing was recorded for 2026-12-19 22:00 UTC to 2026-12-20 07:00 UTC.", tone: "neutral" });
  assert.equal(renderBriefingText(bounded), "Nothing was recorded for 2026-12-19 22:00 UTC to 2026-12-20 07:00 UTC.\n");

  const open = brief(emptyReport({ since: null, until: null }), []);
  assert.equal(open.verdict.text, "Nothing was recorded for unbounded to unbounded.");
  assert.deepEqual(open.sections, []);
  assert.equal(open.verdict.tone, "neutral");
  assert.equal(renderBriefingText(open), "Nothing was recorded for unbounded to unbounded.\n");
  assert.ok(!renderBriefingText(open).includes("Ask me"));
});

// ---- 7: the pull request line ------------------------------------------------------------------------

test("the pull request line, open and closed, from the attestation's proposal", () => {
  const open = { number: 7, url: "https://github.com/o/r/pull/7", closed: false, branchDeleted: false };
  const closed = { number: 8, url: "https://github.com/o/r/pull/8", closed: true, branchDeleted: true };
  const prLines = (briefing) => sectionOf(briefing, "overnight").lines.filter((l) => l.source.kind === "attestation");

  const a = night([{ proposal: open }]);
  const [line] = prLines(brief(a.report, [], { fx: a.fx }));
  assert.equal(line.text, "Pull request #7 is open for you to review and merge: https://github.com/o/r/pull/7");
  assert.deepEqual(line.source, { kind: "attestation", label: "Attestation 0", ref: String(chainFacts(a.chain).seqs[0]) });

  const b = night([{ proposal: closed }]);
  const lines = prLines(brief(b.report, [], { fx: b.fx }));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, "Pull request #8 was opened to get an analysis and closed: https://github.com/o/r/pull/8");

  const c = night([{}]);
  assert.equal(prLines(brief(c.report, [], { fx: c.fx })).length, 0);

  const d = night([{ proposal: open }, { proposal: open }]);
  const grouped = prLines(brief(d.report, [], { fx: d.fx }));
  assert.equal(grouped.length, 1);
  assert.ok(grouped[0].text.endsWith("(x2)"));
});

// ---- 7b: the card ---------------------------------------------------------------------------------------

test("the card: an open pull request, a closed one, and none", () => {
  const open = { number: 7, url: "https://github.com/o/r/pull/7", closed: false, branchDeleted: false };
  const closed = { number: 8, url: "https://github.com/o/r/pull/8", closed: true, branchDeleted: true };

  const a = night([{ proposal: open }]);
  const cardA = sectionOf(brief(a.report, [], { fx: a.fx }), "overnight").card;
  const seqA = String(chainFacts(a.chain).seqs[0]);
  assert.deepEqual(cardA.pullRequest, {
    number: 7,
    url: open.url,
    state: "open",
    label: "Pull request #7 open",
    more: 0,
    source: { kind: "attestation", label: `Attestation ${seqA}`, ref: seqA },
  });

  const b = night([{ proposal: closed }]);
  const cardB = sectionOf(brief(b.report, [], { fx: b.fx }), "overnight").card.pullRequest;
  assert.equal(cardB.state, "closed");
  assert.equal(cardB.label, "Pull request #8 closed");

  // Several proposals: the highest attestation seq wins and the others are counted.
  const c = night([{ proposal: open }, { proposal: closed }, {}]);
  const cardC = sectionOf(brief(c.report, [], { fx: c.fx }), "overnight").card.pullRequest;
  const seqs = chainFacts(c.chain).seqs;
  assert.equal(cardC.number, 8);
  assert.equal(cardC.more, 1);
  assert.equal(cardC.source.ref, String(seqs[1]));

  const d = night([{}]);
  assert.equal(sectionOf(brief(d.report, [], { fx: d.fx }), "overnight").card.pullRequest, null);

  // A url that is not https, or holds whitespace, makes the whole pull request null.
  for (const url of ["http://github.com/o/r/pull/9", "https://github.com/o/r/pull/9 x", "javascript:alert(1)"]) {
    const e = night([{ proposal: { number: 9, url, closed: false } }]);
    assert.equal(sectionOf(brief(e.report, [], { fx: e.fx }), "overnight").card.pullRequest, null, url);
  }
});

test("the card: check counts from the gate stages, and what was not computed", () => {
  const two = night([{}, {}]);
  const briefing = brief(two.report, [], { fx: two.fx });
  const { card } = sectionOf(briefing, "overnight");
  const label = sectionOf(briefing, "overnight").lines[0].source.label;
  assert.deepEqual(card.checks, {
    passed: 2,
    failed: 0,
    notComputed: 2,
    total: 4,
    source: { kind: "run", label, ref: "night-20261219-r9-c1" },
  });
  assert.deepEqual(card.notComputed, {
    count: 2,
    text: "2 checks not computed",
    detail: "Not computed: static-analysis. A check that is not computed counts as a refusal.",
    source: { kind: "run", label, ref: "night-20261219-r9-c1" },
  });

  const one = night([{}]);
  assert.equal(sectionOf(brief(one.report, [], { fx: one.fx }), "overnight").card.notComputed.text, "1 check not computed");

  // Failed, passed, skipped and two different unavailable stages, in first-seen order.
  const mixed = handReport({ decisions: ["reject", "reject"] });
  mixed.sections.ran[0].evidence.gateStages = [
    { name: "tests", status: "passed" },
    { name: "lint", status: "failed" },
    { name: "static-analysis", status: "unavailable" },
    { name: "coverage", status: "skipped" },
  ];
  mixed.sections.ran[1].evidence.gateStages = [{ name: "build", status: "unavailable" }, { name: "static-analysis", status: "unavailable" }];
  const mixedCard = sectionOf(brief(mixed, []), "overnight").card;
  assert.deepEqual([mixedCard.checks.passed, mixedCard.checks.failed, mixedCard.checks.notComputed, mixedCard.checks.total], [1, 1, 3, 5]);
  assert.equal(mixedCard.notComputed.detail, "Not computed: static-analysis, build. A check that is not computed counts as a refusal.");
  assert.equal(mixedCard.checks.source.ref, "s-c1");

  // Every stage passed: counts, and no notComputed.
  const green = handReport({ decisions: ["accept"] });
  green.sections.ran[0].evidence.gateStages = [{ name: "tests", status: "passed" }, { name: "lint", status: "passed" }];
  const greenCard = sectionOf(brief(green, []), "overnight").card;
  assert.equal(greenCard.checks.total, 2);
  assert.equal(greenCard.notComputed, null);
  assert.equal(greenCard.pullRequest, null);

  // No stages at all: no card.
  assert.equal("card" in sectionOf(brief(handReport(), []), "overnight"), false);
});

test("the card is not shown for a night without a known run, and a run without an id adds nothing", () => {
  const report = handReport({ decisions: [] });
  report.sections.ran.push({
    runId: null,
    decision: "reject",
    text: "decision reject",
    evidence: { attestationSeq: 99, proposal: { number: 5, url: "https://github.com/o/r/pull/5", closed: false }, gateStages: [{ name: "x", status: "unavailable" }] },
  });
  const briefing = buildBriefing({ report, sources: [], timeZone: "UTC" });
  assert.ok(!JSON.stringify(briefing).includes("pull/5"));
  assert.ok(briefing.sections.every((section) => !("card" in section)));
});

// ---- 8: the r4 night -------------------------------------------------------------------------------

// runs/attestations.jsonl is committed; the per-run folders of the r4 night are NOT. Each run's
// state.json is rebuilt here from its chain entry, so only what the entry records is used.
test("the r4 night, rebuilt from the committed chain", () => {
  const source = path.join(repoRoot, "runs", "attestations.jsonl");
  const entries = fs.readFileSync(source, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const r4 = entries.filter((e) => /^night-20261219-r4-c\d+$/.test(e.runId));
  assert.equal(r4.length, 18);
  assert.equal(entries.length, 33);

  const root = tmp("ns-briefing-r4-");
  const chain = path.join(root, "attestations.jsonl");
  fs.copyFileSync(source, chain);
  if (fs.existsSync(`${source}.head`)) fs.copyFileSync(`${source}.head`, `${chain}.head`);
  const runsDir = path.join(root, "runs");
  fs.mkdirSync(runsDir);
  for (const entry of r4) {
    const steps = { triage: done({ pick: { title: entry.candidate.title } }), gate: done({ stages: entry.gate.stages }), attest: done(entry) };
    fs.mkdirSync(path.join(runsDir, entry.runId));
    fs.writeFileSync(
      path.join(runsDir, entry.runId, "state.json"),
      JSON.stringify({ runId: entry.runId, chore: entry.chore, status: "done", createdAt: entry.ts, steps }),
    );
  }
  const report = buildMorningReport({ runsDir, attestationsFile: chain, since: "2026-12-19T14:00:00.000Z", until: "2026-12-19T21:00:00.000Z", now: () => "2026-12-20T07:00:00.000Z" });
  const facts = chainFacts(chain);
  const fx = { runIds: new Set(fs.readdirSync(runsDir)), seqs: facts.seqs, head: facts.head, calendarIds: new Set(), mailIds: new Set() };
  const briefing = brief(report, [], { fx });

  const overnight = textsOf(briefing, "overnight");
  assert.ok(overnight, "an overnight section exists");
  assert.equal(briefing.verdict.text, renderPlainText(report).split("\n")[0]);
  assert.ok(briefing.verdict.text.startsWith("Nothing was kept: 18 attempts"), briefing.verdict.text);
  assert.ok(overnight.includes("runs 18, accepted 0, rejected 18."));
  assert.ok(overnight.some((line) => line.startsWith("Chain verified: 33 entries")), overnight.join("\n"));
});

// ---- 9: the text -------------------------------------------------------------------------------------

test("an overnight-only briefing prints exactly what renderPlainText prints; with more it prints titles", () => {
  const { report, fx } = night([{}, {}]);
  const briefing = brief(report, [], { fx });
  assert.deepEqual(ids(briefing), ["overnight"]);
  const text = renderBriefingText(briefing);
  assert.equal(text, renderPlainText(report));
  const lines = text.split("\n");
  assert.equal(lines[0], 'Nothing was kept: 2 attempts at one candidate, "Tidy 3 stale entries in notes/list.txt", all rejected.');
  assert.equal(lines[1], "runs 2, accepted 0, rejected 2.");
  assert.ok(!lines.includes("Overnight"));

  const full = renderBriefingText(
    brief(handReport(), [
      result("calendar", [cal("e1", "2026-12-20T09:00:00.000Z", "Standup", "boss@x.org")]),
      result("gmail", [mail("m1", minute(5), "Boss <boss@x.org>", "Urgent — now")]),
    ]),
  ).split("\n");
  const at = ["Your day", "While you slept", "Highlights", "Overnight"].map((title) => full.indexOf(title));
  assert.ok(at.every((i) => i >= 0), at.join(","));
  assert.deepEqual([...at].sort((x, y) => x - y), at);
});

test("the card never changes the text: every briefing built here prints the same with its card removed", () => {
  const withCard = BUILT.filter(([briefing]) => briefing.sections.some((section) => section.card));
  assert.ok(withCard.length >= 3, "fixtures with a card");
  for (const [briefing] of BUILT) {
    const bare = { ...briefing, sections: briefing.sections.map(({ card, ...rest }) => rest) };
    assert.equal(renderBriefingText(briefing), renderBriefingText(bare));
  }
  const { report, fx } = night([{ proposal: { number: 7, url: "https://github.com/o/r/pull/7", closed: false } }]);
  const briefing = brief(report, [], { fx });
  assert.ok(sectionOf(briefing, "overnight").card);
  assert.equal(renderBriefingText(briefing), renderPlainText(report));
});

// ---- the dashboard title ----------------------------------------------------------------------------------

test("the generated dashboard pages are titled DevPal", () => {
  const fixtures = path.join(here, "fixtures", "dashboard");
  const out = tmp("ns-briefing-dash-");
  const written = generate({
    root: repoRoot,
    runsDir: fixtures,
    attestationsFile: path.join(fixtures, "synthetic-attestations.jsonl"),
    out,
  }).written.filter((file) => file.endsWith(".html"));
  assert.ok(written.length > 0);
  for (const file of written) {
    const html = fs.readFileSync(file, "utf8");
    assert.match(html, /<title>DevPal · night of [^<]+<\/title>/);
    assert.doesNotMatch(html, /<title>Nightshift/);
  }
});

// ---- 10: the scan --------------------------------------------------------------------------------------------

test("briefing.mjs has no network, process or model call", () => {
  const source = fs.readFileSync(path.join(repoRoot, "ops", "report", "briefing.mjs"), "utf8");
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /node:(?:http|https|net|child_process)|["']https?["']|child_process/);
  const specifiers = [...source.matchAll(/\bimport\b[^"';]*?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1] ?? m[2]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) assert.doesNotMatch(specifier, /agents|node:(?:http|https|net|child_process)/);
  assert.doesNotMatch(source, /askModel|gemini|anthropic|openai/i);
});

test("the verdict tone: a refusal is warn, a failure is bad, and a night of not-computed checks is never bad", () => {
  // A real night whose checks were not computed: the card has the count, the tone is not a failure.
  const refused = night([{}, {}]);
  const briefing = brief(refused.report, [], { fx: refused.fx });
  assert.ok(sectionOf(briefing, "overnight").card.notComputed.count > 0);
  assert.notEqual(briefing.verdict.tone, "bad");
  assert.ok(["neutral", "good", "warn"].includes(briefing.verdict.tone));
  // A run that did not finish is a refusal, not a failure.
  assert.equal(brief(handReport({ decisions: ["reject"] }), []).verdict.tone, "neutral");
  const incomplete = handReport({ decisions: ["reject", "incomplete"] });
  incomplete.counts.incomplete = 1;
  assert.equal(brief(incomplete, []).verdict.tone, "warn");
  // A run that failed, or a chain that does not verify, is the only bad.
  const failed = handReport({ decisions: ["reject", "failed"] });
  failed.counts.failed = 1;
  assert.equal(brief(failed, []).verdict.tone, "bad");
  assert.equal(brief(handReport({ chain: { ok: false, entries: 3, head: HEAD, problem: "broken" } }), []).verdict.tone, "bad");
  failed.counts.incomplete = 1;
  assert.equal(brief(failed, []).verdict.tone, "bad", "a failure outranks a refusal");
});
