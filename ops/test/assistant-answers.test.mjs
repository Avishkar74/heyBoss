// The phone answers: built from the report object alone.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ANSWER, UNKNOWN, answerQuestion, toSpeech, topicOf } from "../assistant/answers.mjs";
import { renderPlainText } from "../report/morning.mjs";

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

test("greetings and open questions are the summary topic", () => {
  const phrases = [
    "hi", "Hello!", "hey", "status", "summary", "summarise", "summarize", "overview", "report", "update",
    "what happened?", "how did it go", "how did last night go?", "how was the night", "what's the news",
    "what\u2019s the news", "morning", "Good  morning", "tell me everything",
  ];
  for (const phrase of phrases) assert.equal(topicOf(phrase), "summary", phrase);
  for (const text of ["asdf", "this", "they", "updated", "reporter"]) assert.equal(topicOf(text), null, text);
  assert.equal(answerQuestion("what happened?", report()), renderPlainText(report()));
  assert.equal(answerQuestion("asdf", report()), "I don't have that.");
});

test("requests for a plain explanation are the summary topic", () => {
  const phrases = [
    "Tell me in simple words", "tell me in simple words", "tell me in simple words.", "tell me in simple words?",
    "Tell me in simple words.", "in simple words", "in plain words", "in plain english", "plain english",
    "tell me in plain english", "simply", "explain", "explain it", "explain that", "explain this to me", "in short",
    "short version", "tldr", "tl;dr", "what does that mean", "what does this mean", "what does it mean",
    "in a nutshell", "give me the gist", "the gist", "so what", "so what happened",
  ];
  for (const phrase of phrases) assert.equal(topicOf(phrase), "summary", phrase);
  for (const text of ["explained", "explanation", "also whatever"]) assert.equal(topicOf(text), null, text);
  const cases = [
    ["explain why it was rejected", "why"],
    ["in short, what needs a human?", "needsHuman"],
    ["explain the chain", "chain"],
    ["tell me in simple words what was rejected", "rejected"],
    ["tldr what went wrong", "wentWrong"],
    ["so what changed", "changed"],
    ["simply, what has changed", "changed"],
  ];
  for (const [question, topic] of cases) assert.equal(topicOf(question), topic, question);
});

test("a named topic wins over summary", () => {
  const cases = [
    ["hi, why?", "why"],
    ["report what was rejected", "rejected"],
    ["status: what needs me", "needsHuman"],
    ["hey, what went wrong", "wentWrong"],
    ["morning, what changed", "changed"],
    ["what was the status of the chain", "chain"],
  ];
  for (const [question, topic] of cases) assert.equal(topicOf(question), topic, question);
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

test("answers agree with the counts: a night of refusals is never 'nothing', and a quiet night still says why", () => {
  const entry = (n) => ({ runId: `s-c${n}`, chore: "docs-drift", title: "Fix a doc", text: "rejected: a missing analysis counts as a refusal", evidence: {} });
  const refused = report({
    counts: { runs: 3, accepted: 0, rejected: 3, failed: 0, incomplete: 0 },
    sections: { rejected: [1, 2, 3].map(entry), needsHuman: [1, 2, 3].map((n) => ({ ...entry(n), absorbed: true })), wentWrong: [], changed: [] },
  });
  const says = (q) => answerQuestion(q, refused).split("\n\n")[0];
  assert.match(says("what went wrong"), /^No run failed and none was left unfinished, but the gate refused 3 changes and no change was kept: /);
  assert.match(says("what needs a human"), /^Nothing needs you\. The gate refused 3 changes and kept none/);
  assert.match(says("what needs a human"), /A run that failed or did not finish, or a chain that does not verify, would need you; no run failed/);
  assert.equal(says("what changed"), "No change was kept: the gate rejected all 3 changes.");
  assert.match(says("what was rejected"), /^3 rejected/);
  for (const q of ["what went wrong", "what needs a human", "what changed"]) assert.doesNotMatch(says(q), /^(Nothing went wrong|No accepted changes)/, q);
  // A real failure still outranks the refusals.
  const failed = report({ counts: { runs: 3, accepted: 0, rejected: 2, failed: 1, incomplete: 0 }, sections: { rejected: [1, 2].map(entry), needsHuman: [], wentWrong: [], changed: [] } });
  assert.match(answerQuestion("what went wrong", failed), /1 failed run/);
  // A genuinely quiet night: nothing refused, nothing failed. It still says what would have needed a person.
  const quiet = report({ counts: { runs: 2, accepted: 2, rejected: 0, failed: 0, incomplete: 0 }, sections: { rejected: [], needsHuman: [], wentWrong: [], changed: [] } });
  assert.equal(answerQuestion("what went wrong", quiet).split("\n\n")[0], "Nothing went wrong.");
  assert.match(answerQuestion("what needs a human", quiet), /^Nothing needs you\. A run that failed or did not finish.* would need you; no run failed/);
});
