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
  assert.equal(answerQuestion("What was rejected?", data), "1 rejected: Bump, cycle 2, because no check failed, so ask me why.");
  assert.equal(
    answerQuestion("what needs a human", data),
    "1 thing needs you: Lint: accepted, needs merge: branch nightshift/x at commit a1b2c3d4a1b2.",
  );
  assert.equal(answerQuestion("What went wrong?", data), "1 thing went wrong: Deps: build took 2 attempts.");
  assert.equal(answerQuestion("what\u2019s changed", data), "1 change was accepted. Lint: Fix unused import in ops/cli.mjs.");
  assert.equal(answerQuestion("was anything accepted?", data), answerQuestion("what changed", data));
  assert.equal(
    answerQuestion("is the chain verified?", data),
    "Chain verified: 0 entries, 0 attested runs checked, 0 matching, 0 unreadable.",
  );
});

test("the first matching topic wins and anything else is unknown", () => {
  assert.equal(topicOf("rejected and went wrong"), "rejected");
  assert.equal(answerQuestion("what is the weather", report()), UNKNOWN);
  assert.equal(answerQuestion("", report()), "I don't have that.");
});

test("a report with zero runs says so", () => {
  const empty = report({ counts: { runs: 0 }, sections: {} });
  assert.equal(answerQuestion("what was rejected", empty), "There were no runs recorded. Nothing was rejected.");
  assert.equal(answerQuestion("needs me", empty), "There were no runs recorded. Nothing needs you.");
  assert.equal(answerQuestion("went wrong", empty), "There were no runs recorded. Nothing went wrong.");
  assert.equal(answerQuestion("accepted", empty), "There were no runs recorded. No accepted changes are recorded.");
});

test("a broken chain is said on every topic", () => {
  const broken = report({ integrity: { chain: { ok: false, problem: "attestations file is missing: D:\\x\\a.jsonl" } } });
  const line =
    "Chain NOT verified (attestations file is missing), so do not trust this report. " +
    "0 attested runs checked, 0 matching, 0 unreadable.";
  assert.equal(answerQuestion("integrity", broken), line);
  assert.ok(answerQuestion("rejected", broken).endsWith(line));
});

test("paths stay as written, long hashes are cut and run ids become short words", () => {
  const spoken = toSpeech(`run s1-c2 wrote D:\\a\\b.txt at commit ${HASH}, see notes.md [failed] \u2014 \`x\``);
  assert.equal(spoken, "a run wrote D:\\a\\b.txt at commit a1b2c3d4a1b2, see notes.md, failed - x");
  assert.equal(toSpeech("__init__.py and app/[id]/page.js, 1,200 lines"), "__init__.py and app/[id]/page.js, 1,200 lines");
});

test("a long answer is plain ASCII, short, and says how many were left out", () => {
  const many = Array.from({ length: 60 }, (_, i) => item(`s-c${i}`, "lint", null, `**step** caf\u00e9 ${i} ${"word ".repeat(10)}`));
  const answer = answerQuestion("went wrong", report({ sections: { wentWrong: many } }));
  assert.ok(answer.length <= MAX_ANSWER);
  assert.match(answer, /^60 things went wrong:.* And \d+ more\.$/);
  assert.match(answer, /^[\x20-\x7e]+$/);
  assert.ok(!answer.includes("*"));
});
