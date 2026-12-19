// The phone answers: built from the report object alone.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ANSWER, UNKNOWN, answerQuestion, toSpeech, topicOf } from "../assistant/answers.mjs";

const item = (runId, chore, title, text) => ({ runId, chore, title, text, evidence: {} });
const HASH = "a1b2c3d4".repeat(5);

function report(overrides = {}) {
  return {
    counts: { runs: 2, accepted: 1, rejected: 1, failed: 0, incomplete: 0 },
    sections: {
      needsHuman: [item("s1-c1", "lint", "Fix lint", `accepted, needs merge: branch nightshift/x at commit ${HASH}`)],
      wentWrong: [item("s1-c2", "deps", null, "build took 2 attempts")],
      rejected: [item("s1-c2", "deps", "Bump", "rejected with no gate stage failing; recorded reason: tests got worse; more")],
      changed: [item("s1-c1", "lint", "Fix unused import in ops/cli.mjs", "accepted")],
    },
    integrity: { chain: { ok: true }, attested: [] },
    sessions: [],
    ...overrides,
  };
}

test("each topic is answered from the report", () => {
  const data = report();
  assert.equal(answerQuestion("What was rejected?", data), "One run was rejected. Deps: tests got worse.");
  assert.equal(answerQuestion("what needs a human", data), "One item needs a human. Lint: accepted, needs merge: branch a file.");
  assert.equal(answerQuestion("What went wrong?", data), "One thing went wrong. Deps: build took two attempts.");
  assert.equal(answerQuestion("what\u2019s changed", data), "One change was accepted. Lint: Fix unused import in a file.");
  assert.equal(answerQuestion("was anything accepted?", data), answerQuestion("what changed", data));
  assert.equal(answerQuestion("is the chain verified?", data), "The integrity chain is verified.");
});

test("the first matching topic wins and anything else is unknown", () => {
  assert.equal(topicOf("rejected and went wrong"), "rejected");
  assert.equal(answerQuestion("what is the weather", report()), UNKNOWN);
  assert.equal(answerQuestion("", report()), "I don't have that.");
});

test("a report with zero runs says so", () => {
  const empty = report({ counts: { runs: 0 }, sections: {} });
  assert.equal(answerQuestion("what was rejected", empty), "There were no runs recorded. Nothing was rejected.");
  assert.equal(answerQuestion("needs me", empty), "There were no runs recorded. Nothing is listed as needing a human.");
  assert.equal(answerQuestion("went wrong", empty), "There were no runs recorded. Nothing is recorded as gone wrong.");
  assert.equal(answerQuestion("accepted", empty), "There were no runs recorded. No accepted changes are recorded.");
});

test("a broken chain is said on every topic", () => {
  const broken = report({ integrity: { chain: { ok: false, problem: "attestations file is missing: D:\\x\\a.jsonl" } } });
  const line = "The integrity chain is NOT verified. Attestations file is missing. This briefing cannot be trusted.";
  assert.equal(answerQuestion("integrity", broken), line);
  assert.ok(answerQuestion("rejected", broken).endsWith(line));
});

test("paths, hashes and run ids become short words", () => {
  const spoken = toSpeech(`run s1-c2 wrote D:\\a\\b.txt at commit ${HASH}, see notes.md [failed] \u2014 \`x\``);
  assert.equal(spoken, "a run wrote a file, see a file, failed - x");
});

test("a long answer is plain ASCII, short, and says how many were left out", () => {
  const many = Array.from({ length: 60 }, (_, i) => item(`s-c${i}`, "lint", null, `**step** caf\u00e9 ${i} ${"word ".repeat(10)}`));
  const answer = answerQuestion("went wrong", report({ sections: { wentWrong: many } }));
  assert.ok(answer.length <= MAX_ANSWER);
  assert.match(answer, /^Sixty things went wrong\..* And [a-z-]+ more\.$/);
  assert.match(answer, /^[\x20-\x7e]+$/);
  assert.ok(!answer.includes("*"));
});
