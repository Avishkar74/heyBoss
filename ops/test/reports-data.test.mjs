// The Reports data: reportList / reportDetail are pure functions of the collect() model. Logs are built in temp
// directories with appendAttestation (real hashes); no network.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appendAttestation } from "../harness/attest.mjs";
import { collect, NOT_RECORDED, isRecorded } from "../dashboard/collect.mjs";
import { renderNight, verdictSentence, notProvenSentence } from "../dashboard/render.mjs";
import { changeKey, reportDetail, reportList } from "../dashboard/reports.mjs";

const FIXTURES = fileURLToPath(new URL("./fixtures/dashboard/", import.meta.url));
const NOW = "2026-12-20T13:00:00.000Z";
const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-reports-"));
  temps.push(dir);
  return { runs: dir, file: path.join(dir, "attestations.jsonl") };
}

const stage = (name, status, detail) => ({ name, status, ...(detail === undefined ? {} : { detail }) });
const PASSES = [stage("scope", "passed"), stage("tests", "passed")];
let counter = 0;
function fields(over = {}) {
  counter += 1;
  return {
    runId: `run-${counter}`,
    chore: "other",
    candidate: { id: `cand-${counter}`, title: `Change ${counter}` },
    baseCommit: "a".repeat(40),
    decision: "accept",
    reason: "the gate passed on every condition and the change was kept",
    gate: { pass: true, digest: "d".repeat(64), stages: PASSES },
    builder: { name: "builder-x", attempts: 1 },
    ...over,
  };
}
const append = (file, over, ts) => appendAttestation(file, fields(over), () => ts);
const model = ({ runs, file }) => collect({ runsDir: runs, attestationsFile: file });
const writeRun = (runs, runId, files) => {
  fs.mkdirSync(path.join(runs, runId), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(runs, runId, name), text);
};
const patchOf = (file) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`;

// A night in a session: four cycles, mixed results.
function sessionNight() {
  const ws = workspace();
  writeRun(ws.runs, "night-x", { "state.json": JSON.stringify({ status: "done", createdAt: "2026-12-19T18:00:00.000Z", steps: {} }) });
  writeRun(ws.runs, "night-x-c1", { "change.patch": patchOf("docs/a.md") });
  writeRun(ws.runs, "night-x-c3", { "change.patch": patchOf("package.json") });
  append(ws.file, {
    runId: "night-x-c1",
    chore: "docs-drift",
    patch: { files: ["docs/a.md"], added: 1, removed: 1 },
    gate: { pass: true, digest: "d".repeat(64), stages: [...PASSES, stage("static-analysis", "unavailable", "no analysis exists"), stage("chore-checks", "skipped")] },
  }, "2026-12-19T19:00:00.000Z");
  append(ws.file, {
    runId: "night-x-c2",
    chore: "dependency-watch",
    decision: "reject",
    reason: "gate red: tests [failed]",
    gate: { pass: false, digest: "d".repeat(64), stages: [stage("scope", "passed"), stage("tests", "failed"), stage("static-analysis", "skipped"), stage("chore-checks", "skipped")] },
  }, "2026-12-19T19:30:00.000Z");
  append(ws.file, {
    runId: "night-x-c3",
    patch: { files: ["package.json"], added: 2, removed: 0 },
    gate: { pass: true, digest: "d".repeat(64), stages: [...PASSES, stage("sonar", "unavailable"), stage("chore-checks", "passed")] },
  }, "2026-12-19T20:00:00.000Z");
  append(ws.file, {
    runId: "night-x-c4",
    decision: "all-skipped",
    reason: "triage skipped every candidate",
    candidate: undefined,
    gate: null,
    skipped: [{ id: "s-1", reason: "rejected earlier" }],
  }, "2026-12-19T20:30:00.000Z");
  return { ...ws, model: model(ws) };
}

test("a night in a session: verdict, tiles, changes, checks, attention order, passed names and proof facts", () => {
  const { model: m } = sessionNight();
  const night = m.nights[0];
  const detail = reportDetail(m, "night-x", { now: NOW });
  assert.equal(detail.id, "night-x");
  assert.equal(detail.date, night.date);
  assert.equal(detail.verdict.text, verdictSentence(night));
  assert.equal(detail.verdict.tone, "bad", "a check ran and failed in this night");
  assert.equal(detail.empty, false);
  assert.deepEqual(detail.tiles, { kept: night.counts.kept, discarded: night.counts.discarded, notProven: night.counts.notProven, notProvenText: notProvenSentence(night.counts) });
  assert.deepEqual([detail.tiles.kept, detail.tiles.discarded, detail.tiles.notProven], [2, 1, 2]);
  assert.equal(detail.durationMs, 2.5 * 3600000);

  assert.deepEqual(detail.changes.map((c) => [c.seq, c.key, c.outcome]), [[0, "DOC", "kept"], [1, "DEPENDENCY", "discarded"], [2, "PACKAGE", "kept"], [3, "SKIPPED", "skipped"]]);
  assert.equal(detail.changes[0].title, `Kept: ${night.rows[0].entries[0].title}`);
  assert.equal(detail.changes[3].title, "1 candidate examined and skipped");
  assert.equal(detail.changes[3].size, null);
  assert.match(detail.changes[0].size, /^1 file · \+1 −1$/);
  assert.equal(detail.changes[3].reason, "rejected earlier");

  const { checks } = detail;
  assert.deepEqual([checks.passed, checks.failed, checks.notComputed, checks.skipped], [6, 1, 2, 3]);
  assert.deepEqual(checks.attention.map((a) => [a.result, a.name]), [
    ["NOT COMPUTED", "static-analysis"], ["NOT COMPUTED", "sonar"], ["FAIL", "tests"],
    ["SKIPPED", "chore-checks"], ["SKIPPED", "static-analysis"], ["SKIPPED", "chore-checks"],
  ]);
  assert.equal(checks.attention[0].evidence, "no analysis exists");
  assert.equal(checks.attention[1].evidence, null);
  assert.deepEqual(checks.passedNames, ["scope", "tests", "scope", "scope", "tests", "chore-checks"]);
  assert.equal(checks.passedNames.length, checks.passed);
  assert.equal(checks.passed + checks.failed + checks.notComputed + checks.skipped, night.counts.conditions);

  const facts = Object.fromEntries(detail.proof.facts.map((f) => [f.key, f.value]));
  assert.deepEqual(detail.proof.facts.map((f) => f.key), ["Repository", "Base commit", "Builder", "Agent version", "Policy", "Run", "First record", "Last record", "Root fingerprint", "Anchor"]);
  assert.equal(facts.Repository, null);
  assert.equal(facts["Agent version"], null);
  assert.equal(facts.Policy, null);
  // appendAttestation keeps the anchor file beside the log, so this chain is anchored.
  assert.match(facts.Anchor, /^4 records ending [0-9a-f]{64}; matches the root fingerprint$/);
  assert.equal(facts["Base commit"], "a".repeat(40));
  assert.equal(facts.Builder, "builder-x");
  assert.equal(facts.Run, "night-x");
  assert.equal(facts["Root fingerprint"], m.chain.at(-1).hash);
  assert.match(detail.proof.proves, /^When the check passes, each record still matches the fingerprint taken when it was written\. Record 0 was recorded at /);
  assert.match(detail.proof.doesNotProve, /^That the run was right\./);

  assert.deepEqual(detail.chain, { state: "verified", records: 4, text: "Chain verified · 4 records" });
  assert.deepEqual(detail.notComputed, {
    count: 2,
    text: "2 checks not computed",
    detail: "Not computed: static-analysis, sonar. A check that is not computed counts as a refusal.",
  });

  const list = reportList(m, { now: NOW });
  assert.equal(list.generatedAt, NOW);
  assert.deepEqual(list.nights[0], { id: "night-x", date: night.date, start: night.start, kind: "test", kindLabel: "Test run", durationMs: 9000000, verdict: verdictSentence(night), kept: 2, discarded: 1, notComputed: 2, pullRequest: null });
  assert.equal(reportDetail(m, "nope"), null);
  assert.equal(reportDetail(m, "../x"), null);
});

test("the chain state follows the anchor and the records", () => {
  const ws = sessionNight();
  const head = ws.model.chain.at(-1).hash;
  fs.rmSync(`${ws.file}.head`);
  assert.deepEqual(reportDetail(model(ws), "night-x").chain, { state: "unanchored", records: 4, text: "Chain verifies, no anchor file · 4 records" });
  assert.equal(reportDetail(model(ws), "night-x").proof.facts.find((f) => f.key === "Anchor").value, null);
  fs.writeFileSync(`${ws.file}.head`, JSON.stringify({ length: 4, head }));
  const anchored = model(ws);
  assert.deepEqual(reportDetail(anchored, "night-x").chain, { state: "verified", records: 4, text: "Chain verified · 4 records" });
  assert.match(reportDetail(anchored, "night-x").proof.facts.find((f) => f.key === "Anchor").value, /^4 records ending [0-9a-f]{64}; matches the root fingerprint$/);
  fs.writeFileSync(`${ws.file}.head`, JSON.stringify({ length: 5, head }));
  const behind = reportDetail(model(ws), "night-x").chain;
  assert.equal(behind.state, "broken");
  assert.match(behind.text, /The chain broke at record 4\./);
  fs.rmSync(`${ws.file}.head`);
  const lines = fs.readFileSync(ws.file, "utf8").split("\n");
  lines[1] = lines[1].replace("gate red", "gate RED");
  fs.writeFileSync(ws.file, lines.join("\n"));
  const edited = reportDetail(model(ws), "night-x").chain;
  assert.equal(edited.state, "broken");
  assert.match(edited.text, /Record 1's content no longer matches its own fingerprint/);
});

test("a single run outside a session is a complete night; its duration needs the run's state.json", () => {
  const withState = workspace();
  writeRun(withState.runs, "20261219-single", { "state.json": JSON.stringify({ status: "done", createdAt: "2026-12-19T18:00:00.000Z" }) });
  append(withState.file, { runId: "20261219-single" }, "2026-12-19T19:00:00.000Z");
  const m = model(withState);
  assert.equal(m.entries[0].startedAt, "2026-12-19T18:00:00.000Z");
  const detail = reportDetail(m, m.nights[0].id);
  assert.equal(detail.durationMs, 3600000);
  assert.equal(detail.empty, false);
  assert.deepEqual([detail.tiles.kept, detail.tiles.discarded], [1, 0]);
  assert.equal(detail.changes.length, 1);
  assert.equal(detail.changes[0].key, "CHANGE");
  assert.equal(detail.proof.facts.find((f) => f.key === "Run").value, "manual runs");
  assert.equal(reportList(m, { now: NOW }).nights[0].durationMs, 3600000);

  const without = workspace();
  append(without.file, { runId: "20261219-single" }, "2026-12-19T19:00:00.000Z");
  const bare = model(without);
  assert.equal(bare.entries[0].startedAt, NOT_RECORDED);
  assert.equal(reportDetail(bare, bare.nights[0].id).durationMs, null);
  assert.equal(reportList(bare, { now: NOW }).nights[0].durationMs, null);

  // Never zero, never negative: a start at or after the record, or an unreadable one.
  const late = workspace();
  writeRun(late.runs, "20261219-single", { "state.json": JSON.stringify({ status: "done", createdAt: "2026-12-19T19:00:00.000Z" }) });
  append(late.file, { runId: "20261219-single" }, "2026-12-19T19:00:00.000Z");
  assert.equal(reportList(model(late), { now: NOW }).nights[0].durationMs, null);
  const odd = workspace();
  writeRun(odd.runs, "20261219-single", { "state.json": JSON.stringify({ status: "done", createdAt: "not a time" }) });
  append(odd.file, { runId: "20261219-single" }, "2026-12-19T19:00:00.000Z");
  assert.equal(reportList(model(odd), { now: NOW }).nights[0].durationMs, null);
});

function prOf(overs, texts = {}) {
  const ws = workspace();
  overs.forEach((over, i) => append(ws.file, { ...over, ...(texts[i] ?? {}) }, `2026-12-19T19:0${i}:00.000Z`));
  const m = model(ws);
  const detail = reportDetail(m, m.nights[0].id);
  assert.deepEqual(reportList(m, { now: NOW }).nights[0].pullRequest, detail.pullRequest);
  return detail.pullRequest;
}

test("pullRequest: from the recorded proposal, else from the old text, else null; the highest seq wins", () => {
  const url = "https://github.com/o/r/pull/12";
  assert.deepEqual(prOf([{ proposal: { number: 12, url, closed: false, branchDeleted: false } }]), { number: 12, url, state: "open", text: "Pull request #12 open" });
  assert.deepEqual(prOf([{ proposal: { number: 12, url, closed: true, branchDeleted: true } }]), { number: 12, url, state: "closed", text: "Pull request #12 closed" });
  assert.deepEqual(
    prOf([{ proposal: { number: 12, url, closed: false } }, { proposal: { number: 14, url: "https://github.com/o/r/pull/14", closed: true } }, {}]),
    { number: 14, url: "https://github.com/o/r/pull/14", state: "closed", text: "Pull request #14 closed" },
  );
  assert.equal(prOf([{ proposal: { number: 3, url: "http://example.test/pull/3", closed: false } }]).url, null);
  assert.equal(prOf([{ proposal: { number: 3, url: "https://example.test/a b", closed: false } }]).url, null);
  assert.equal(prOf([{ proposal: { number: 3, closed: false } }]).url, null);
  // A proposal without a whole number is not a proposal.
  assert.equal(prOf([{ proposal: { number: "3", url, closed: false } }]), null);

  const old = { number: 7, url: null, state: "unknown", text: "Pull request #7" };
  assert.deepEqual(prOf([{ reason: "kept; opened pull request #7 for review" }]), old);
  assert.deepEqual(prOf([{ gate: { pass: true, digest: "d".repeat(64), stages: [stage("scope", "passed"), stage("sonar", "unavailable", "no analysis on /pull/7")] } }]), old);
  assert.equal(prOf([{ reason: "see pull request #5" }, { reason: "see pull request #8" }]).number, 8);
  assert.equal(prOf([{ reason: "see pull request #5" }, {}]).number, 5);
  // The recorded proposal beats text, even when the text is newer.
  assert.equal(prOf([{ proposal: { number: 1, url, closed: false } }, { reason: "see pull request #9" }]).number, 1);
  assert.equal(prOf([{}]), null);
});

test("notComputed has the count and the sentence only when a check was not computed", () => {
  const some = workspace();
  append(some.file, { gate: { pass: true, digest: "d".repeat(64), stages: [...PASSES, stage("sonar", "unavailable"), stage("sonar", "unavailable"), stage("lint", "unavailable")] } }, "2026-12-19T19:00:00.000Z");
  const detail = reportDetail(model(some), model(some).nights[0].id);
  assert.deepEqual(detail.notComputed, { count: 3, text: "3 checks not computed", detail: "Not computed: sonar, lint. A check that is not computed counts as a refusal." });
  assert.equal(detail.verdict.tone, "warn", "not computed is a refusal, not a failure");

  const one = workspace();
  append(one.file, { gate: { pass: true, digest: "d".repeat(64), stages: [...PASSES, stage("sonar", "unavailable")] } }, "2026-12-19T19:00:00.000Z");
  assert.equal(reportDetail(model(one), model(one).nights[0].id).notComputed.text, "1 check not computed");

  const none = workspace();
  append(none.file, {}, "2026-12-19T19:00:00.000Z");
  const clean = reportDetail(model(none), model(none).nights[0].id);
  assert.equal(clean.notComputed, null);
  assert.deepEqual(clean.checks.attention, []);
  assert.deepEqual([clean.checks.passed, clean.checks.failed, clean.checks.notComputed, clean.checks.skipped], [2, 0, 0, 0]);
  assert.deepEqual(clean.checks.passedNames, ["scope", "tests"]);
  assert.equal(clean.verdict.tone, "good");
});

test("an all-skipped night is empty with its verdict sentence; an empty log has no nights", () => {
  const ws = workspace();
  append(ws.file, { decision: "all-skipped", reason: "triage skipped every candidate", candidate: undefined, gate: null, skipped: [{ id: "a", reason: "rejected earlier" }, { id: "b", reason: "rejected earlier" }] }, "2026-12-19T19:00:00.000Z");
  const m = model(ws);
  const detail = reportDetail(m, m.nights[0].id);
  assert.equal(detail.empty, true);
  assert.equal(detail.verdict.text, verdictSentence(m.nights[0]));
  assert.match(detail.verdict.text, /^Nothing was changed: 2 candidates examined and skipped/);
  assert.equal(detail.verdict.tone, "neutral");
  assert.deepEqual(detail.tiles, { kept: 0, discarded: 0, notProven: 0, notProvenText: notProvenSentence(m.nights[0].counts) });
  assert.equal(detail.pullRequest, null);
  assert.equal(detail.notComputed, null);
  assert.deepEqual([detail.checks.passed, detail.checks.failed, detail.checks.notComputed, detail.checks.skipped], [0, 0, 0, 0]);
  assert.equal(reportList(m, { now: NOW }).nights[0].verdict, detail.verdict.text);

  const blank = workspace();
  fs.writeFileSync(blank.file, "");
  assert.deepEqual(reportList(model(blank), { now: NOW }), { generatedAt: NOW, nights: [] });
});

test("the list is newest night first", () => {
  const ws = workspace();
  append(ws.file, { runId: "early-c1" }, "2026-12-18T19:00:00.000Z");
  append(ws.file, { runId: "late-c1" }, "2026-12-19T19:00:00.000Z");
  append(ws.file, { runId: "mid-c1" }, "2026-12-18T22:00:00.000Z");
  const ids = reportList(model(ws), { now: NOW }).nights.map((n) => n.id);
  assert.deepEqual(ids, ["late", "mid", "early"]);
});

test("the dashboard output is the same with and without the new entry fields", () => {
  const m = collect({ runsDir: FIXTURES, attestationsFile: path.join(FIXTURES, "synthetic-attestations.jsonl") });
  for (const entry of m.entries) {
    assert.ok(Object.hasOwn(entry, "proposal") && Object.hasOwn(entry, "startedAt"));
    assert.ok(!Object.keys(entry).includes("proposal") && !Object.keys(entry).includes("startedAt"));
    assert.ok(!JSON.stringify(entry).includes("proposal") && !JSON.stringify(entry).includes("startedAt"));
  }
  const before = m.nights.map((night) => renderNight(m, night));
  for (const entry of m.entries) {
    delete entry.proposal;
    delete entry.startedAt;
  }
  assert.deepEqual(m.nights.map((night) => renderNight(m, night)), before);
});

test("the entry fields: proposal and startedAt are read from the record and the run folder", () => {
  const ws = workspace();
  writeRun(ws.runs, "r-1", { "state.json": JSON.stringify({ createdAt: "2026-12-19T18:00:00.000Z" }) });
  append(ws.file, { runId: "r-1", proposal: { number: 4, url: "https://h.test/pull/4", closed: true, branchDeleted: true } }, "2026-12-19T19:00:00.000Z");
  append(ws.file, { runId: "r-2", proposal: { number: 4, url: "https://h.test/a b" } }, "2026-12-19T19:01:00.000Z");
  append(ws.file, { runId: "r-3" }, "2026-12-19T19:02:00.000Z");
  const [a, b, c] = model(ws).entries;
  assert.deepEqual(a.proposal, { number: 4, url: "https://h.test/pull/4", closed: true, branchDeleted: true });
  assert.equal(a.startedAt, "2026-12-19T18:00:00.000Z");
  assert.deepEqual(b.proposal, { number: 4, url: null, closed: false, branchDeleted: false });
  assert.equal(b.startedAt, NOT_RECORDED);
  assert.equal(c.proposal, NOT_RECORDED);
  assert.ok(!isRecorded(c.proposal));
});

test("the change keys: chore, then the first file of the diff, then CHANGE", () => {
  const ws = workspace();
  const make = (runId, extra) => {
    if (extra.diff) writeRun(ws.runs, runId, { "change.patch": extra.diff });
    append(ws.file, { runId, chore: extra.chore ?? "other", patch: { files: ["x"], added: 1, removed: 0 } }, "2026-12-19T19:00:00.000Z");
  };
  make("k-1", { chore: "docs-drift" });
  make("k-2", { chore: "dependency-watch", diff: patchOf("src/a.mjs") });
  make("k-3", { diff: patchOf("package.json") });
  make("k-4", { diff: patchOf("ops/ci/workflow.yml") });
  make("k-5", { diff: patchOf("src/thing.zzz") });
  make("k-6", { diff: patchOf("package-lock.json") });
  make("k-7", { diff: patchOf("README.md") });
  make("k-8", { diff: patchOf("ops/test/a.test.mjs") });
  make("k-9", { diff: patchOf("conf/.env.local") });
  make("k-10", { diff: `diff --git a/lib/x.toml b/lib/x.toml\n${patchOf("lib/x.toml")}` });
  make("k-11", {});
  const m = model(ws);
  const keys = reportDetail(m, m.nights[0].id).changes.map((c) => c.key);
  assert.deepEqual(keys, ["DOC", "DEPENDENCY", "PACKAGE", "CONFIG", "CODE", "PACKAGE", "DOC", "TEST", "CONFIG", "CONFIG", "CHANGE"]);
  assert.equal(changeKey({ kind: "skipped", entries: [] }), "SKIPPED");
});

test("a hostile string in a record is plain data: the endpoint's clean handles it, the data layer does not execute it", () => {
  const ws = workspace();
  append(ws.file, { reason: "<script>alert(1)</script> & \"quotes\" 'single'" }, "2026-12-19T19:00:00.000Z");
  const m = model(ws);
  const detail = reportDetail(m, m.nights[0].id);
  // The dashboard escapes for HTML; the reports data is text for the page's textContent, so it is unescaped back.
  assert.equal(detail.changes[0].reason, "<script>alert(1)</script> & \"quotes\" 'single'");
});
