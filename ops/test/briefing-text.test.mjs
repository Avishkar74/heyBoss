// The wording of the plain-text briefing: nouns, plurals, counts and session ids.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMorningReport, renderPlainText } from "../report/morning.mjs";

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const BAD = /time\(s\)|\(1\)|\d were rejected\.|kinds/;

function lines(report) {
  const out = renderPlainText(report).split("\n");
  for (const line of out) assert.doesNotMatch(line, BAD);
  return out;
}
const starting = (report, start) => lines(report).filter((line) => line.startsWith(start));

// A report built from session folders only.
function sessions(specs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ns-briefing-"));
  temps.push(root);
  for (const { id, resumes = 0, recorded = 0, planned = 0, ended = true } of specs) {
    const steps = {};
    for (let n = 1; n <= recorded; n += 1) steps[`cycle-${n}`] = { status: "done", result: { ok: true } };
    const state = {
      runId: id,
      chore: "schedule",
      status: ended ? "done" : "running",
      createdAt: "2026-12-19T22:00:00.000Z",
      finishedAt: "2026-12-19T23:00:00.000Z",
      resumes,
      steps,
      summary: { cycles: planned },
    };
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, "state.json"), JSON.stringify(state));
  }
  return buildMorningReport({ runsDir: root, attestationsFile: path.join(root, "none.jsonl") });
}

// A hand-built report: one "ran" entry for each decision.
function ranReport(decisions, extra = {}) {
  const ran = decisions.map((decision, i) => ({
    runId: `s-c${i + 1}`,
    chore: "chore",
    title: `candidate ${extra.titles?.[i] ?? 1}`,
    decision,
    text: `decision ${decision}`,
  }));
  const count = (decision) => decisions.filter((d) => d === decision).length;
  return {
    counts: { runs: ran.length, accepted: count("accept"), rejected: count("reject"), incomplete: count("incomplete") },
    sections: { ran, needsHuman: [], wentWrong: extra.wentWrong ?? [], recovered: [] },
  };
}

test("a resumed session is said in words, with no count of one", () => {
  for (const [resumes, words] of [[1, "once"], [2, "twice"], [3, "3 times"]]) {
    const report = sessions([{ id: "night-1", resumes }]);
    assert.deepEqual(starting(report, "Went wrong:"), [`Went wrong: the session was resumed ${words}.`]);
  }
});

test("a repeated collapsed line carries its count", () => {
  const report = sessions([{ id: "night-1", resumes: 1 }, { id: "night-2", resumes: 1 }]);
  assert.deepEqual(starting(report, "Went wrong:"), ["Went wrong: the session was resumed once (x2)."]);
});

test("one rejected attempt among several runs", () => {
  const report = ranReport(["skipped", "skipped", "reject"]);
  assert.equal(lines(report)[0], "Nothing was kept: 1 attempt was rejected.");
});

test("24 rejected and one unfinished", () => {
  const report = ranReport([...Array(3).fill("skipped"), "incomplete", ...Array(24).fill("reject")]);
  assert.equal(lines(report)[0], "Nothing was kept: 24 attempts were rejected, 1 run did not finish (cycle 4).");
});

test("accepted and rejected are each named", () => {
  assert.equal(lines(ranReport(["accept", "reject", "reject"]))[0], "1 change was accepted and 2 attempts were rejected.");
  assert.equal(lines(ranReport(["accept", "accept", "reject"]))[0], "2 changes were accepted and 1 attempt was rejected.");
});

test("collapsed lines past the cap", () => {
  for (const [kinds, more] of [[4, 1], [6, 3]]) {
    const wentWrong = Array.from({ length: kinds }, (_, i) => ({ runId: "s-c1", text: `fault ${"abcdef"[i]}` }));
    const report = ranReport(["reject"], { wentWrong });
    assert.equal(starting(report, "Went wrong:").at(-1), `Went wrong: and ${more} more.`);
  }
});

test("attempt groups past the cap", () => {
  for (const [n, last] of [[6, "and 1 more group"], [7, "and 2 more groups"]]) {
    const titles = Array.from({ length: n }, (_, i) => i);
    assert.equal(starting(ranReport(Array(n).fill("reject"), { titles }), "and ")[0], last);
  }
});

test("two sessions that differ by cycle numbers are told apart by id", () => {
  const report = sessions([
    { id: "night-1", recorded: 1, planned: 18, ended: false },
    { id: "20261219220000-schedule-docs", recorded: 3, planned: 18, ended: false },
  ]);
  assert.deepEqual(starting(report, "Needs you:").filter((line) => line.includes("cycles")).sort(), [
    "Needs you: session 20261219220000-schedule-docs has no recorded end; 3 of 18 cycles recorded.",
    "Needs you: session night-1 has no recorded end; 1 of 18 cycles recorded.",
  ]);
});
