// Repeated outcomes are told once, with a count, in the briefing, the Markdown and the answers.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_ANSWER, answerQuestion, topicOf } from "../assistant/answers.mjs";
import { groupRepeats, normalizeText, rangeLabel } from "../report/collapse.mjs";
import { buildMorningReport, renderMarkdown, renderPlainText } from "../report/morning.mjs";
import { redactReport } from "../report/notify.mjs";
import { appendAttestation } from "../harness/attest.mjs";

const T0 = "2026-12-19T22:00:00.000Z";
const TITLE = "Tidy 3 stale entries in notes/list.txt";
const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const commitOf = (n) => `${String(n).padStart(2, "0")}ab`.repeat(10);
const done = (result) => ({ status: "done", attempts: 1, result });

// Each spec is one run; every run is attested in a real chain.
function night(specs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ns-collapse-"));
  temps.push(root);
  const runsDir = path.join(root, "runs");
  const chain = path.join(root, "chain.jsonl");
  fs.mkdirSync(runsDir);
  fs.writeFileSync(chain, "");
  specs.forEach((spec, index) => {
    const n = index + 1;
    const runId = `night-20261219-r4-c${n}`;
    const { decision = "reject", title = TITLE, attempts = [{ attempt: 1, code: 0 }] } = spec;
    const stages = [
      { name: "scope", status: "passed", detail: "ok" },
      decision === "accept"
        ? { name: "static-analysis", status: "passed", detail: "ok" }
        : { name: "static-analysis", status: "unavailable", detail: `no SonarQube Cloud analysis exists for nightshift/${runId}: none` },
    ];
    const reason = spec.reason ?? (decision === "accept" ? "fine" : "gate red: static-analysis [unavailable] ".repeat(5));
    const commit = commitOf(n);
    const createdAt = new Date(Date.parse(T0) + n * 60_000).toISOString();
    const steps = {
      triage: done({ pick: { title } }),
      build: done({ ok: true, attempts }),
      commit: done({ commit }),
      gate: done({ stages }),
    };
    if (decision !== "failed") {
      const entry = appendAttestation(
        chain,
        { runId, chore: "fake-chore", candidate: { title }, commit, branch: `nightshift/${runId}`, gate: { stages }, decision, reason },
        () => createdAt,
      );
      steps.attest = done({ ...entry });
    }
    fs.mkdirSync(path.join(runsDir, runId));
    fs.writeFileSync(
      path.join(runsDir, runId, "state.json"),
      JSON.stringify({ runId, chore: "fake-chore", status: decision === "failed" ? "aborted" : "done", createdAt, steps, summary: { decision, reason } }),
    );
  });
  return buildMorningReport({ runsDir, attestationsFile: chain, now: () => T0 });
}

const same = (n, spec = {}) => Array.from({ length: n }, () => spec);
const linesStarting = (text, start) => text.split("\n").filter((line) => line.startsWith(start));

test("groupRepeats keeps first-seen order and counts", () => {
  const groups = groupRepeats(["b1", "a1", "b2", "b3"], (item) => item[0]);
  assert.deepEqual(groups.map((g) => [g.key, g.count, g.first, g.last]), [["b", 3, "b1", "b3"], ["a", 1, "a1", "a1"]]);
  assert.deepEqual(groups[0].items, ["b1", "b2", "b3"]);
});

test("normalizeText equates ids and keeps unlike texts apart", () => {
  const text = (id, n) => `cycle ${n} run ${id} on nightshift/${id}: commit ${commitOf(n)}, attestation seq ${n}.`;
  assert.equal(normalizeText(text("night-20261219-r4-c1", 1)), normalizeText(text("night-20261219-r4-c12", 12)));
  assert.notEqual(normalizeText("build attempt 1 exited with code 1"), normalizeText("build attempt 1 exited with code 2"));
  assert.notEqual(normalizeText("tests failed"), normalizeText("setup failed"));
});

test("rangeLabel", () => {
  const ids = (...ns) => ns.map((n) => `s-c${n}`);
  assert.equal(rangeLabel(ids(...Array.from({ length: 18 }, (_, i) => 18 - i))), "cycles 1-18");
  assert.equal(rangeLabel(ids(1, 2, 3, 4, 6)), "cycles 1-4, 6");
  assert.equal(rangeLabel(ids(5)), "cycle 5");
  assert.equal(rangeLabel(["a", "b", "c", "d", "e"]), "a, b, c and 2 more");
  assert.equal(rangeLabel(["s-c1", "t-c1"]), "s-c1, t-c1");
  assert.equal(rangeLabel([null]), "");
});

test("18 identical rejections make a short briefing", () => {
  const report = night(same(18));
  const text = renderPlainText(report);
  const lines = text.split("\n");
  assert.ok(text.length < 900, `${text.length} characters`);
  assert.match(text, /^[\x20-\x7e\n]+$/);
  assert.equal(lines[0], `Nothing was kept: 18 attempts at one candidate, "${TITLE}", all rejected.`);
  assert.doesNotMatch(text, /[0-9a-f]{12}|nightshift\/|Went wrong|Needs you|Note:/);
});

const PHRASE = "Sonar had no pull request to analyse, and a missing analysis counts as a refusal";
const ASK = "Ask me why it was rejected, what needs a human, or what went wrong, for the evidence.";
const RETRIED = [{ attempt: 1, code: 1 }, { attempt: 2, code: 0 }];

test("the whole briefing for 18 identical rejections with one retry", () => {
  const report = night(Array.from({ length: 18 }, (_, i) => (i === 4 ? { attempts: RETRIED } : {})));
  const text = renderPlainText(report);
  assert.deepEqual(text.split("\n"), [
    `Nothing was kept: 18 attempts at one candidate, "${TITLE}", all rejected.`,
    "runs 18, accepted 0, rejected 18.",
    "Chain verified: 18 entries, 18 attested runs checked, 18 matching, 0 unreadable.",
    `- ${TITLE}: rejected 18 times (${PHRASE}), cycles 1-18`,
    "Note: 1 build needed a second attempt (cycle 5) and then went through.",
    ASK,
    "",
  ]);
  assert.doesNotMatch(text, /analyser|attestation|chore-checks|hash/i);
  assert.deepEqual(report.sections.wentWrong, []);
  assert.equal(report.counts.failed, 0);
  assert.match(report.headline, /^0 need a human, 18 rejected, 0 went wrong/);
  // Eighteen refusals are not "nothing": the answers agree with the counts and say what a refusal means.
  const needs = answerQuestion("what needs a human", report);
  assert.match(needs, /^Nothing needs you\. The gate refused 18 changes and kept none/);
  assert.match(needs, /would need you; no run failed, none was left unfinished/);
  const wrong = answerQuestion("what went wrong", report);
  assert.match(wrong, /^No run failed and none was left unfinished, but the gate refused 18 changes and no change was kept:/);
  assert.doesNotMatch(wrong, /^Nothing went wrong/);
  assert.match(answerQuestion("what changed", report), /^No change was kept: the gate rejected all 18 changes\./);
});

test("a session that did not finish still needs you", () => {
  const report = night(same(2));
  const text = "session has no recorded end; 1 of 18 cycles recorded";
  report.sections.needsHuman.push({ runId: "night", chore: "schedule", title: "session", text, evidence: {} });
  report.sessions.push({ sessionId: "night" }); // a line's run id has to be one the report knows
  assert.deepEqual(linesStarting(renderPlainText(report), "Needs you:"), ["Needs you: session night has no recorded end; 1 of 18 cycles recorded."]);
});

test("a run that does not match the chain is said on the chain line", () => {
  const report = night(same(2));
  report.integrity.attested[1].matches = false;
  assert.match(
    renderPlainText(report).split("\n")[2],
    /2 attested runs checked, 1 matching, 0 unreadable\. 1 run does not match the chain \(cycle 2\)/,
  );
});

test("Markdown lists a rejected run once", () => {
  const md = renderMarkdown(night([{ attempts: RETRIED }]));
  assert.match(md, /## Needs a human \(0\)\nnone/);
  assert.match(md, /## What ran \(0\)\nnone besides the accepted and rejected runs/);
  assert.equal(md.match(/evidence: /g).length, 1);
});

test("two candidates make two groups; accepted and rejected are both counted; no runs", () => {
  const two = renderPlainText(night([{}, { title: "Other thing" }]));
  assert.equal(linesStarting(two, "- ").length, 2);
  const mixed = renderPlainText(night([{ decision: "accept" }, {}, {}]));
  assert.match(mixed, /^1 change was accepted and 2 attempts were rejected\.\nruns 3, accepted 1, rejected 2\./);
  // No runs and an empty chain: nothing to point a counts line at, so the briefing is the one line.
  assert.equal(renderPlainText(night([])), "Nothing was recorded for unbounded to unbounded.\n");
});

test("a failed run is named in the verdict", () => {
  const text = renderPlainText(night([{}, { decision: "failed", reason: "boom" }]));
  assert.match(text.split("\n")[0], /1 run failed \(cycle 2\)/);
  assert.match(text, /\nWent wrong: run ended aborted: /);
});

test("a build retried and then passed is recovered, not wrong", () => {
  const report = night([{}, { attempts: RETRIED }]);
  assert.equal(report.counts.recovered, 1);
  assert.deepEqual(report.sections.wentWrong, []);
  assert.equal(report.sections.recovered.length, 1);
  const text = renderPlainText(report);
  assert.match(text, /Note: 1 build needed a second attempt \(cycle 2\) and then went through\./);
  assert.doesNotMatch(text, /Went wrong/);
  assert.match(renderMarkdown(report), /## Recovered on its own \(1\)/);
});

test("Markdown has one entry per group with first and last evidence", () => {
  const md = renderMarkdown(night(same(18)));
  const rejected = md.split("## What was rejected and why (18)\n")[1].split("\n##")[0];
  assert.equal(linesStarting(rejected, "- ").length, 1);
  assert.match(rejected, /^- 18 times, cycles 1-18: /);
  assert.ok(rejected.includes(commitOf(1)) && rejected.includes(commitOf(18)));
  assert.ok(!rejected.includes(commitOf(9)));
  assert.match(rejected, /the 16 in between are identical/);
});

test("why gives the reason and the evidence once; rejected is one group line", () => {
  const report = night(same(18));
  for (const question of ["why was it rejected", "why did it fail", "why"]) assert.equal(topicOf(question), "why");
  const answer = answerQuestion("why was it rejected?", report);
  assert.ok(answer.length <= MAX_ANSWER);
  assert.match(answer, /^[\x20-\x7e]+$/);
  assert.equal(answer.match(/because/g).length, 1);
  assert.equal(answer.match(/Gate stages:/g).length, 1);
  assert.ok(answer.includes(`because ${PHRASE}.`));
  assert.match(answer, /scope passed, static-analysis unavailable/);
  assert.match(answer, /Attestations 0 to 17\./);
  assert.ok(answer.includes(`First commit ${commitOf(1).slice(0, 12)}, last commit ${commitOf(18).slice(0, 12)}.`));
  assert.match(answer, /Chain verified\.$/);
  assert.equal(answerQuestion("what was rejected?", report), `18 rejected: ${TITLE}, cycles 1-18, because ${PHRASE}.`);
});

test("an 18-run identical-rejection night is answered with digits and real file names", () => {
  const title = "Fix 3 drifted references in docs/api.md";
  const report = night(same(18, { title }));
  const chainText = "Chain verified: 18 entries, 18 attested runs checked, 18 matching, 0 unreadable.";
  const rejected = answerQuestion("what was rejected?", report);
  assert.equal(rejected, `18 rejected: ${title}, cycles 1-18, because ${PHRASE}.`);
  assert.doesNotMatch(rejected, /unavailable|static-analysis/);
  const why = answerQuestion("why was it rejected?", report);
  assert.ok(why.startsWith(`${title} was rejected 18 times, cycles 1-18, because ${PHRASE}.`));
  const chain = answerQuestion("is the chain verified?", report);
  assert.equal(chain, chainText);
  assert.equal(chain, renderPlainText(report).split("\n")[2]);
  for (const answer of [rejected, why, chain]) {
    assert.ok(answer.length <= MAX_ANSWER);
    assert.doesNotMatch(answer, /a file|\b(?:one|two|three|fifteen|sixteen|seventeen|eighteen|thirty)\b/i);
  }
});

test("a run that does not match the chain is said in the chain and why answers", () => {
  const report = night(same(2));
  report.integrity.attested[1].matches = false;
  for (const question of ["is the chain verified?", "why"]) {
    assert.match(answerQuestion(question, report), /1 matching, 0 unreadable\. 1 run does not match the chain \(cycle 2\)/);
  }
});

test("a secret-shaped string is redacted before the briefing and the answers", () => {
  const token = ["xoxb", "2".repeat(12), "b".repeat(12)].join("-");
  const report = redactReport(night([{ title: `title ${token}` }]), { env: {} });
  for (const out of [renderPlainText(report), renderMarkdown(report), answerQuestion("why", report)]) {
    assert.ok(!out.includes(token));
  }
  assert.match(renderPlainText(report), /\[redacted/);
});
