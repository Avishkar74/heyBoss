import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendAttestation } from "../harness/attest.mjs";
import { buildMorningReport, renderMarkdown, renderPlainText } from "../report/morning.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW = () => "2026-12-18T07:00:00.000Z";
const T0 = "2026-12-17T22:00:00.000Z";
const PASSED = [
  { name: "scope", status: "passed", detail: "M out.txt" },
  { name: "setup", status: "passed", detail: "exit 0" },
  { name: "tests", status: "passed", detail: "exit 0" },
  { name: "static-analysis", status: "passed", detail: "fake gate passed" },
];

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ns-morning-"));
  const runsDir = path.join(root, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  return { root, runsDir, chain: path.join(root, "attest", "chain.jsonl") };
}

const done = (result, attempts = 1) => ({ status: "done", attempts, startedAt: T0, finishedAt: T0, result });

function writeDir(runsDir, name, state, events = []) {
  const dir = path.join(runsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), typeof state === "string" ? state : JSON.stringify(state, null, 2));
  if (events.length) fs.writeFileSync(path.join(dir, "log.ndjson"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return dir;
}

function gateOf(stages) {
  return { pass: stages.every((s) => s.status === "passed"), digest: "0".repeat(64), stages, files: [] };
}

// Writes one run folder; attests it in the real chain unless attest is false.
function makeRun(ws, { runId, decision, reason = "looks fine", stages = PASSED, createdAt = T0, attest = true, chainDecision = decision, extraSteps = {} }) {
  const commit = "c".repeat(40);
  const branch = decision === "accept" ? `nightshift/${runId}` : null;
  const gate = gateOf(stages);
  let entry = null;
  if (attest) {
    entry = appendAttestation(
      ws.chain,
      {
        runId,
        chore: "fake-chore",
        candidate: { id: "c1", key: "k1", family: "f", title: `title of ${runId}` },
        commit,
        branch,
        gate: { pass: gate.pass, digest: gate.digest, stages: stages.map(({ name, status }) => ({ name, status })) },
        decision: chainDecision,
        reason,
      },
      () => createdAt,
    );
  }
  const steps = {
    detect: done([{ id: "c1", title: `title of ${runId}` }]),
    triage: done({ pick: { id: "c1", key: "k1", family: "f", title: `title of ${runId}` }, skipped: [] }),
    worktree: done({ path: "/wt", branch: `nightshift/${runId}`, baseCommit: "b".repeat(40) }),
    setup: done({ ok: true }),
    build: done({ name: "fake-builder", ok: true, attempts: [{ attempt: 1, code: 0 }] }),
    commit: done({ commit }),
    gate: done(gate),
    ...(entry ? { attest: done({ ...entry, decision }) } : {}),
    report: done("report.md"),
    ...extraSteps,
  };
  writeDir(
    ws.runsDir,
    runId,
    { runId, chore: "fake-chore", status: "done", createdAt, resumes: 0, steps, finishedAt: createdAt, summary: { decision, reason } },
    [
      { ts: createdAt, event: "run_start", chore: "fake-chore", runId },
      { ts: createdAt, event: "run_end", status: "done", decision, reason, runId },
    ],
  );
  return entry;
}

const build = (ws, extra = {}) => buildMorningReport({ runsDir: ws.runsDir, attestationsFile: ws.chain, now: NOW, ...extra });
const texts = (items) => items.map((i) => i.text).join("\n");

test("empty runsDir says no runs were recorded, never that nothing went wrong", () => {
  const ws = workspace();
  fs.mkdirSync(path.dirname(ws.chain), { recursive: true });
  fs.writeFileSync(ws.chain, "");
  const report = build(ws);
  assert.equal(report.counts.runs, 0);
  assert.match(report.headline, /no runs recorded in this window/);
  assert.match(report.headline, /chain verified/);
  assert.equal(report.notes.wentWrong, null);
  assert.match(renderMarkdown(report), /no runs recorded in this window/);
  assert.equal(renderPlainText(report), "Nothing was recorded for unbounded to unbounded.\n");
  for (const out of [renderMarkdown(report), renderPlainText(report)]) {
    assert.doesNotMatch(out, /nothing went wrong|nothing recorded as failed/);
  }
});

test("one accepted run: changed, needs merge, attested, accepted listed after what needs a human", () => {
  const ws = workspace();
  const entry = makeRun(ws, { runId: "r1", decision: "accept" });
  const report = build(ws);
  assert.equal(report.counts.accepted, 1);
  assert.equal(report.sections.changed.length, 1);
  assert.match(report.sections.changed[0].text, /c{40}/);
  assert.match(report.sections.changed[0].text, /nightshift\/r1/);
  assert.match(texts(report.sections.needsHuman), /accepted, needs merge/);
  assert.equal(report.sections.changed[0].evidence.attestationHash, entry.hash);
  assert.equal(report.sections.changed[0].evidence.attestationSeq, 0);
  assert.deepEqual(report.integrity.attested, [{ runId: "r1", decision: "accept", inChain: true, chainDecision: "accept", matches: true }]);
  assert.match(report.headline, /chain verified/);
  assert.doesNotMatch(report.headline, /NOT/);
  assert.ok(report.headline.indexOf("need a human") < report.headline.indexOf("accepted"));
  assert.equal(report.notes.wentWrong, "nothing recorded as failed");
  const md = renderMarkdown(report);
  assert.ok(md.includes(entry.hash.slice(0, 12)));
  assert.ok(md.indexOf("Needs a human") < md.indexOf("What changed"));
  assert.match(md, /nothing recorded as failed/);
});

test("a rejected run with a failed stage: gate said no, reason and detail verbatim", () => {
  const ws = workspace();
  const stages = [
    { name: "scope", status: "passed", detail: "M out.txt" },
    { name: "setup", status: "passed", detail: "exit 0" },
    { name: "tests", status: "failed", detail: "exit 1: 3 tests failing" },
    { name: "static-analysis", status: "skipped", detail: "an earlier stage failed" },
  ];
  const reason = "gate red: tests [failed] exit 1: 3 tests failing";
  makeRun(ws, { runId: "r2", decision: "reject", reason, stages });
  const report = build(ws);
  assert.equal(report.counts.rejected, 1);
  const text = report.sections.rejected[0].text;
  assert.match(text, /gate worked and said no/);
  assert.ok(text.includes(reason));
  assert.ok(text.includes("tests [failed]: exit 1: 3 tests failing"));
  assert.doesNotMatch(text, /could not decide/);
  assert.equal(report.sections.changed.length, 0);
  assert.ok(!report.sections.needsHuman.some((i) => i.runId === "r2"));
});

test("a rejected run with an unavailable stage needs a human: the gate could not decide", () => {
  const ws = workspace();
  const stages = [
    { name: "scope", status: "passed", detail: "M out.txt" },
    { name: "static-analysis", status: "unavailable", detail: "Not computed: no numeric value for new_coverage" },
    { name: "chore-checks", status: "skipped", detail: "an earlier stage failed" },
  ];
  makeRun(ws, { runId: "r3", decision: "reject", reason: "gate red: static-analysis [unavailable]", stages });
  const report = build(ws);
  assert.match(report.sections.rejected[0].text, /could not decide/);
  assert.match(report.sections.rejected[0].text, /Not computed: no numeric value for new_coverage/);
  const human = report.sections.needsHuman.filter((i) => i.runId === "r3");
  assert.equal(human.length, 1);
  assert.match(human[0].text, /gate could not decide: stage static-analysis is unavailable/);
});

test("a session with cycles, a thrown cycle and a publish_failed event", () => {
  const ws = workspace();
  makeRun(ws, { runId: "s1-c1", decision: "accept" });
  const t = (m) => `2026-12-17T2${m}:00:00.000Z`;
  const state = {
    runId: "s1",
    chore: "schedule",
    status: "done",
    createdAt: t("1"),
    resumes: 0,
    steps: {
      "cycle-1": done({ cycle: 1, ok: true, summary: { decision: "accept", reason: "looks fine", resumed: false } }),
      "publish-1": done({ error: "remote rejected the push" }),
      "cycle-2": done({ cycle: 2, ok: false, error: "boom in cycle two" }),
      "publish-2": done({ remote: "origin", branch: "b", commit: "d".repeat(40), committed: true }),
    },
    finishedAt: t("3"),
    summary: { cycles: 3, failed: 1 },
  };
  writeDir(ws.runsDir, "s1", state, [
    { ts: t("1"), event: "session_start", cycles: 3, runId: "s1" },
    { ts: t("1"), event: "publish_failed", cycle: 1, message: "remote rejected the push", runId: "s1" },
    { ts: t("2"), event: "cycle_failed", cycle: 2, message: "boom in cycle two", runId: "s1" },
    { ts: t("3"), event: "session_end", cycles: 3, failed: 1, endedAt: t("3"), runId: "s1" },
  ]);
  const report = build(ws);
  assert.deepEqual(report.sessions, [
    { sessionId: "s1", cycles: { planned: 3, recorded: 2, threw: 1 }, started: t("1"), ended: t("3"), hoursElapsed: 2 },
  ]);
  assert.equal(report.counts.runs, 1, "the session itself is not a run");
  const human = texts(report.sections.needsHuman);
  assert.match(human, /publish failed for cycle 1: remote rejected the push/);
  assert.match(human, /session ended with 1 of 3 cycles unfinished/);
  const wrong = texts(report.sections.wentWrong);
  assert.match(wrong, /cycle 2 threw: boom in cycle two/);
  assert.match(wrong, /publish failed for cycle 1/);
  assert.equal(report.notes.wentWrong, null);
});

const ANNOUNCEMENT = "night-shift ran dependency-watch this cycle; docs-drift comes next";
const UNREAD = "no pull request was looked at: the open ones could not be read (GitHub refused the stored token)";

// One rejected run whose log carries the given chore notes.
function notesReport(texts) {
  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "reject", reason: "review rejected: nope" });
  const events = texts.map((text) => JSON.stringify({ ts: T0, event: "chore_note", text, runId: "r1" }));
  fs.appendFileSync(path.join(ws.runsDir, "r1", "log.ndjson"), events.join("\n") + "\n");
  return build(ws);
}

test("a rotation announcement is no item and nobody is needed for it", () => {
  const report = notesReport([ANNOUNCEMENT]);
  assert.deepEqual(report.sections.needsHuman, []);
  assert.match(report.headline, /^0 need a human,/);
  assert.ok(!renderMarkdown(report).includes(ANNOUNCEMENT));
});

test("any other chore note still needs a human", () => {
  const report = notesReport([UNREAD]);
  assert.deepEqual(report.sections.needsHuman.map((i) => i.text), [UNREAD]);
  assert.match(report.headline, /^1 need a human,/);
});

test("a log with an announcement and another note keeps only the other", () => {
  const report = notesReport([ANNOUNCEMENT, UNREAD]);
  assert.deepEqual(report.sections.needsHuman.map((i) => i.text), [UNREAD]);
  assert.match(report.headline, /^1 need a human,/);
});

const REFUSED = "refusing to publish to protected branch main";

// A finished session with one rejected cycle run per message, each followed by a publish_failed event.
function publishSession(ws, messages) {
  const steps = {};
  const events = [{ ts: T0, event: "session_start", cycles: messages.length, runId: "s1" }];
  messages.forEach((message, index) => {
    const cycle = index + 1;
    makeRun(ws, { runId: `s1-c${cycle}`, decision: "reject", reason: "review rejected: nope" });
    steps[`cycle-${cycle}`] = done({ cycle, ok: true, summary: { decision: "reject", resumed: false } });
    steps[`publish-${cycle}`] = done({ error: message });
    events.push({ ts: T0, event: "publish_failed", cycle, message, runId: "s1" });
  });
  events.push({ ts: T0, event: "session_end", cycles: messages.length, failed: 0, endedAt: T0, runId: "s1" });
  writeDir(ws.runsDir, "s1", { runId: "s1", chore: "schedule", status: "done", createdAt: T0, resumes: 0, steps, finishedAt: T0 }, events);
  return build(ws);
}

const sessionTexts = (entries) => entries.filter((i) => i.runId === "s1").map((i) => i.text);

test("protected-branch refusals are one line for a human and nothing gone wrong", () => {
  const report = publishSession(workspace(), [REFUSED, REFUSED, REFUSED]);
  assert.deepEqual(report.sections.wentWrong, []);
  assert.deepEqual(sessionTexts(report.sections.needsHuman), [
    "publish declined for 3 cycles: the publish step was pointed at protected branch main, so nothing was written",
  ]);
  assert.equal(report.sections.needsHuman.length, 1);
  assert.match(report.headline, /^1 need a human, 3 rejected, 0 went wrong,/);
});

test("another publish failure still goes wrong once for each cycle", () => {
  const report = publishSession(workspace(), ["remote rejected the push", "remote rejected the push"]);
  const expected = [
    "publish failed for cycle 1: remote rejected the push",
    "publish failed for cycle 2: remote rejected the push",
  ];
  assert.deepEqual(sessionTexts(report.sections.wentWrong), expected);
  assert.deepEqual(sessionTexts(report.sections.needsHuman), expected);
});

test("the grouped refusal line stays beside other publish failures", () => {
  const report = publishSession(workspace(), [REFUSED, "remote rejected the push", REFUSED]);
  assert.deepEqual(sessionTexts(report.sections.wentWrong), ["publish failed for cycle 2: remote rejected the push"]);
  assert.deepEqual(sessionTexts(report.sections.needsHuman), [
    "publish failed for cycle 2: remote rejected the push",
    "publish declined for 2 cycles: the publish step was pointed at protected branch main, so nothing was written",
  ]);
});

test("a broken chain makes the headline say NOT verified and needs a human", () => {
  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "reject", reason: "review rejected: nope" });
  const text = fs.readFileSync(ws.chain, "utf8");
  fs.writeFileSync(ws.chain, text.replace("review rejected: nope", "review rejected: edited"));
  const report = build(ws);
  assert.equal(report.integrity.chain.ok, false);
  assert.match(report.headline, /chain NOT verified/);
  assert.ok(report.sections.needsHuman.length > 0);
  assert.match(texts(report.sections.needsHuman), /attestation chain NOT verified/);
  assert.notEqual(report.notes.wentWrong, "nothing recorded as failed");
});

test("an attestation decision that differs from state.json is a problem for a human", () => {
  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "accept", chainDecision: "reject" });
  const report = build(ws);
  assert.equal(report.integrity.attested[0].matches, false);
  assert.match(report.integrity.problems.map((p) => p.problem).join("\n"), /does not match/);
  assert.match(texts(report.sections.needsHuman), /attestation decision reject does not match state.json decision accept/);
});

test("a run with no attestation in the chain is a problem for a human", () => {
  const ws = workspace();
  makeRun(ws, { runId: "r0", decision: "reject", reason: "review rejected: nope" });
  makeRun(ws, { runId: "r1", decision: "accept", attest: false });
  const report = build(ws);
  const row = report.integrity.attested.find((a) => a.runId === "r1");
  assert.equal(row.inChain, false);
  assert.match(texts(report.sections.needsHuman), /no attestation for run r1 in the chain/);
  assert.equal(report.integrity.chain.ok, true);
});

test("a malformed state.json is recorded as unreadable and nothing claims nothing failed", () => {
  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "accept" });
  const dir = writeDir(ws.runsDir, "broken", "{ not json");
  const report = build(ws);
  assert.equal(report.integrity.unreadable.length, 1);
  assert.equal(report.integrity.unreadable[0].path, path.join(dir, "state.json"));
  assert.ok(report.sections.wentWrong.length > 0);
  assert.equal(report.notes.wentWrong, null);
  assert.doesNotMatch(renderMarkdown(report), /nothing recorded as failed/);
  assert.doesNotMatch(renderPlainText(report), /nothing recorded as failed/);
});

test("a parse failure reports a fixed reason and quotes nothing from the file", () => {
  // Built at run time so that no secret-shaped literal is committed, then cut in the middle.
  const cut = (prefix, body) => [prefix, body].join("").slice(0, 16);
  const inState = cut("gh" + "p_", "Qz7Xk9Vw3Jm5Nt8Rb2Hd6");
  const inLog = cut("sk" + "-ant-", "Yf4Lc8Gs2Pq6Uz9Ea3Ko7");
  const inChain = cut("xo" + "xb-", "Wn5Di1Bv7Mt3Hx9Jr4Ss8");
  const inAnchor = cut("AK" + "IA", "V6TQ2ZP8LM4XC9RD");

  const assertNoFragment = (report, content) => {
    for (const out of [JSON.stringify(report), renderMarkdown(report)]) {
      for (let i = 0; i + 6 <= content.length; i += 1) {
        assert.ok(!out.includes(content.slice(i, i + 6)), `leaked a fragment at offset ${i}`);
      }
    }
  };

  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "accept" });
  const stateDir = writeDir(ws.runsDir, "bad-state", inState);
  const logDir = writeDir(ws.runsDir, "bad-log", { runId: "bad-log", chore: "fake-chore", status: "done", createdAt: T0, steps: {} });
  fs.writeFileSync(path.join(logDir, "log.ndjson"), `{"event":"run_start"}\n${inLog}\n`);
  const chainText = fs.readFileSync(ws.chain, "utf8");
  fs.writeFileSync(ws.chain, `${chainText}${inChain}\n`);

  const report = build(ws);
  for (const content of [inState, inLog, inChain]) assertNoFragment(report, content);
  assert.deepEqual(report.integrity.unreadable, [
    { path: path.join(logDir, "log.ndjson"), message: "line 2: invalid JSON" },
    { path: path.join(stateDir, "state.json"), message: "invalid JSON" },
  ]);
  assert.equal(report.integrity.chain.problem, `unreadable: invalid JSON in ${ws.chain} line 2`);

  fs.writeFileSync(ws.chain, chainText);
  fs.writeFileSync(`${ws.chain}.head`, inAnchor);
  const anchored = build(ws);
  assertNoFragment(anchored, inAnchor);
  assert.equal(anchored.integrity.chain.problem, `unreadable: invalid JSON in ${ws.chain}.head`);
});

test("demo and omega directories are skipped", () => {
  const ws = workspace();
  writeDir(ws.runsDir, "demo", "{ not json");
  writeDir(ws.runsDir, "omega", "{ not json");
  makeRun(ws, { runId: "r1", decision: "accept" });
  const report = build(ws);
  assert.equal(report.counts.runs, 1);
  assert.deepEqual(report.integrity.unreadable, []);
});

test("only runs created inside [since, until] are reported", () => {
  const ws = workspace();
  makeRun(ws, { runId: "early", decision: "accept", createdAt: "2026-12-16T22:00:00.000Z" });
  makeRun(ws, { runId: "inside", decision: "reject", reason: "review rejected: nope", createdAt: "2026-12-17T22:00:00.000Z" });
  makeRun(ws, { runId: "late", decision: "accept", createdAt: "2026-12-19T22:00:00.000Z" });
  const report = build(ws, { since: "2026-12-17T00:00:00.000Z", until: "2026-12-18T00:00:00.000Z" });
  assert.deepEqual(report.sections.ran.map((i) => i.runId), ["inside"]);
  assert.deepEqual(report.window, { since: "2026-12-17T00:00:00.000Z", until: "2026-12-18T00:00:00.000Z" });
  const sinceOnly = build(ws, { since: "2026-12-17T00:00:00.000Z" });
  assert.deepEqual(sinceOnly.sections.ran.map((i) => i.runId), ["inside", "late"]);
});

test("the report is deterministic for a fixed clock", () => {
  const ws = workspace();
  makeRun(ws, { runId: "r1", decision: "accept" });
  makeRun(ws, { runId: "r2", decision: "reject", reason: "review rejected: nope" });
  const a = build(ws);
  const b = build(ws);
  assert.equal(a.generatedAt, NOW());
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(renderMarkdown(a), renderMarkdown(b));
});

test("renderers lead with the headline, keep section order and invent nothing", () => {
  const ws = workspace();
  const accepted = makeRun(ws, { runId: "r1", decision: "accept" });
  const stages = [{ name: "tests", status: "failed", detail: "exit 1" }];
  makeRun(ws, { runId: "r2", decision: "reject", reason: "gate red: tests [failed] exit 1", stages });
  const report = build(ws);
  const md = renderMarkdown(report);
  const plain = renderPlainText(report);
  assert.equal(md.split("\n")[0], `# ${report.headline}`);
  assert.equal(plain.split("\n")[0], "1 change was accepted and 1 attempt was rejected.");
  const order = ["Needs a human", "What went wrong", "What was rejected and why", "What changed", "What ran"];
  const positions = order.map((h) => md.indexOf(`## ${h}`));
  assert.deepEqual([...positions].sort((x, y) => x - y), positions);
  assert.ok(positions.every((p) => p >= 0));
  for (const key of ["r1", "r2", "gate red: tests [failed] exit 1", accepted.hash.slice(0, 12), "c".repeat(40), "nightshift/r1"]) {
    assert.ok(md.includes(key), `missing ${key}`);
  }
  for (const hidden of [accepted.hash.slice(0, 12), "c".repeat(12), "nightshift/r1"]) assert.ok(!plain.includes(hidden), hidden);
  for (const out of [md, plain]) assert.doesNotMatch(out, /success|great|all green|nothing went wrong/i);
  assert.doesNotMatch(plain, /#/);
  assert.doesNotMatch(plain, /\*\*/);
  assert.doesNotMatch(plain, /`/);
});

test("a night with only rejections reads as a complete report", () => {
  const ws = workspace();
  for (const id of ["a", "b", "c"]) makeRun(ws, { runId: id, decision: "reject", reason: `review rejected: ${id}` });
  const report = build(ws);
  assert.equal(report.counts.rejected, 3);
  assert.equal(report.sections.rejected.length, 3);
  assert.equal(report.sections.changed.length, 0);
  assert.match(report.headline, /^0 need a human, 3 rejected/);
  assert.match(renderPlainText(report), /^Nothing was kept: 3 attempts at 3 candidates, all rejected\.\n/);
  assert.match(renderMarkdown(report), /## What changed \(0\)\nnone/);
});

test("never throws on a nonexistent runsDir or missing inputs", () => {
  const missing = path.join(os.tmpdir(), "ns-morning-does-not-exist", String(process.pid));
  assert.doesNotThrow(() => buildMorningReport({ runsDir: missing, now: NOW }));
  const report = buildMorningReport({ runsDir: missing, now: NOW });
  assert.equal(report.counts.runs, 0);
  assert.match(report.headline, /chain NOT verified/);
  assert.doesNotThrow(() => buildMorningReport());
  assert.doesNotThrow(() => renderMarkdown(buildMorningReport()));
  assert.doesNotThrow(() => renderPlainText({}));
});

test("morning.mjs names no chore", () => {
  const source = fs.readFileSync(path.join(here, "../report/morning.mjs"), "utf8");
  const forbidden = /dependenc|semver|\bnpm\b|package\.json|lockfile|outdated|\bdocs?\b|readme|drift|changelog|flaky/i;
  const hits = source.split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => forbidden.test(l));
  assert.deepEqual(hits, []);
  const choresDir = path.join(here, "../chores");
  const names = fs.readdirSync(choresDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const name of names) assert.ok(!source.includes(name), `names chore ${name}`);
});
