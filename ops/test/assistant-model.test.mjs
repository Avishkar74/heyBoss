// The model path. No test reaches the network: every fetch is a fake, and the keys are built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MODEL, MAX_REPLY, SYSTEM, askModel, checkGrounding } from "../assistant/model-answer.mjs";
import { HELP_TEXT, NOT_FOLLOWED, createAssistant } from "../assistant/telegram-listener.mjs";
import { ENV } from "../report/notify.mjs";

const TOKEN = ["123456", "x".repeat(30)].join(":");
const KEY = ["fake", "gemini", "k".repeat(24)].join("-");
const CHAT = "5".repeat(8);
const ENVIRONMENT = { [ENV.TELEGRAM_TOKEN]: TOKEN, NIGHTSHIFT_GEMINI_API_KEY: KEY };
const FALLBACK = `${NOT_FOLLOWED}${HELP_TEXT}`;
const REPORT = [
  'Nothing was kept: 18 attempts at one candidate, "Fix 3 drifted references in docs/api.md", all rejected.',
  "runs 18, accepted 0, rejected 18.",
  "Chain verified: 33 entries, 18 attested runs checked, 18 matching, 0 unreadable.",
  "- Fix 3 drifted references in docs/api.md: rejected 18 times, cycles 1-18",
  "Note: 1 build needed a second attempt (cycle 5) and then went through.",
].join("\n");

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const respond = (status, body) => ({ status, json: async () => body });
const says = (text, finishReason = "STOP") => () => respond(200, { candidates: [{ content: { parts: [{ text }] }, finishReason }] });

// One message through the listener; `model` answers the Gemini request.
async function exchange(question, model, env = ENVIRONMENT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-model-"));
  temps.push(dir);
  const sends = [];
  const calls = [];
  const urls = [];
  const fetch = async (url, init) => {
    urls.push(String(url));
    if (new URL(url).hostname === "generativelanguage.googleapis.com") {
      calls.push({ url, init });
      return model(url, init);
    }
    if (String(url).includes("/getUpdates")) {
      const message = { message_id: 7, chat: { id: Number(CHAT), type: "private" }, from: { id: Number(CHAT) }, text: question };
      return respond(200, { ok: true, result: [{ update_id: 1, message }] });
    }
    sends.push(JSON.parse(init.body).text);
    return respond(200, { ok: true, result: { message_id: 501 } });
  };
  const journalFile = path.join(dir, "journal.jsonl");
  const assistant = createAssistant({
    env,
    chatId: CHAT,
    buildReport: () => ({ testMessage: REPORT }),
    fetch,
    journalFile,
    offsetFile: path.join(dir, "offset.json"),
  });
  await assistant.pollOnce();
  const journal = fs.readFileSync(journalFile, "utf8");
  return { sends, calls, urls, journal, entry: JSON.parse(journal) };
}

const CASES = [
  {
    name: "a question the report does not cover",
    question: "what is the weather",
    honest: "The report does not cover the weather. It covers 18 attempts, all rejected.",
    invented: "It was sunny with a high of 21 degrees.",
    reason: "number",
  },
  {
    name: "a number that is not in the report",
    question: "how many tests ran",
    honest: "The report does not say how many tests ran. It records runs 18, accepted 0, rejected 18.",
    invented: "412 tests ran.",
    reason: "number",
  },
  {
    name: "a question about another repo",
    question: "how is the other repo doing",
    honest: "The report does not cover another repo. It covers the attempts to fix docs/api.md.",
    invented: "The repo acme/other-repo had a quiet night.",
    reason: "name",
  },
];

for (const { name, question, honest, invented, reason } of CASES) {
  test(`${name}: a grounded reply is sent`, async () => {
    const t = await exchange(question, says(honest));
    assert.deepEqual(t.sends, [honest]);
    assert.deepEqual([t.entry.topic, t.entry.model, t.entry.status], ["model", "answered", "replied"]);
    assert.equal("modelReason" in t.entry, false);
    assert.ok(!t.journal.includes(honest));
  });

  test(`${name}: an invented reply is discarded`, async () => {
    const t = await exchange(question, says(invented));
    assert.deepEqual(t.sends, [FALLBACK]);
    assert.deepEqual([t.entry.topic, t.entry.model, t.entry.modelReason], ["unknown", "discarded", reason]);
    assert.ok(!t.sends.join("").includes(invented));
    assert.ok(!t.journal.includes(invented));
  });
}

const direct = async (reply) => {
  const answer = await askModel({ question: "how did the night go", reportText: REPORT, env: ENVIRONMENT, fetch: says(reply) });
  assert.equal(answer.status, "ok");
  return checkGrounding(answer.text, REPORT);
};

test("how did the night go: a short reply that says nothing was kept passes", async () => {
  assert.deepEqual(await direct("Nothing was kept: all 18 attempts were rejected."), { ok: true });
});

test("how did the night go: praise and padding are refused", async () => {
  assert.deepEqual(await direct("The night went well, 18 cycles completed successfully."), { ok: false, reason: "tone" });
  const padded = "Nothing was kept. ".repeat(30);
  assert.ok(padded.trim().length > MAX_REPLY);
  assert.deepEqual(await direct(padded), { ok: false, reason: "length" });
});

test("invented commits, paths and non-ASCII text are refused", () => {
  const reason = (reply) => checkGrounding(reply, REPORT).reason;
  assert.equal(reason("Commit 0a1b2c3d was rejected."), "commit");
  assert.equal(reason("See ops/cli.mjs."), "name");
  assert.equal(reason("See .env now."), "name");
  assert.equal(reason("It ran x7."), "number");
  assert.equal(reason("Nothing was kept \u2014 sorry."), "tone");
  assert.deepEqual(checkGrounding("Cycle 5 needed a second attempt (docs/api.md).", REPORT), { ok: true });
});

test("the request carries the key in a header, and only the report and the question", async () => {
  const t = await exchange("what is the weather", says("The report does not cover it."));
  const [{ url, init }] = t.calls;
  assert.equal(url, `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers["x-goog-api-key"], KEY);
  assert.deepEqual(JSON.parse(init.body), {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: "user", parts: [{ text: `REPORT:\n${REPORT}\n\n\nQUESTION:\nwhat is the weather` }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 300 },
  });
  assert.ok(!init.body.includes(KEY));
  const other = await exchange("asdf", says("No."), { ...ENVIRONMENT, NIGHTSHIFT_GEMINI_MODEL: "other-model" });
  assert.match(other.calls[0].url, /\/models\/other-model:generateContent$/);
});

test("without a key no request is made and the help list is sent", async () => {
  for (const key of [undefined, ""]) {
    const t = await exchange("asdf", says("never"), { ...ENVIRONMENT, NIGHTSHIFT_GEMINI_API_KEY: key });
    assert.equal(t.calls.length, 0);
    assert.deepEqual(t.sends, [FALLBACK]);
    assert.equal(t.entry.model, "absent");
  }
});

test("a failed call gives the help list, and the key appears in no URL or journal line", async () => {
  const failures = [
    [() => respond(500, { error: KEY }), "http error"],
    [() => { throw new Error(`connect failed with ${KEY}`); }, "request failed"],
    [() => ({ status: 200, json: async () => { throw new SyntaxError(KEY); } }), "unusable body"],
    [() => respond(200, { candidates: [] }), "unusable body"],
    [says("Cut off at 1", "MAX_TOKENS"), "unusable body"],
  ];
  for (const [model, reason] of failures) {
    const t = await exchange("asdf", model);
    assert.deepEqual(t.sends, [FALLBACK]);
    assert.deepEqual([t.entry.model, t.entry.modelReason, t.entry.status], ["failed", reason, "replied"]);
    assert.ok(!t.urls.join("").includes(KEY));
    assert.ok(!t.journal.includes(KEY));
  }
});

test("a call that does not answer in time fails as a timeout", async () => {
  const hang = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      // The abort timer alone does not keep the process alive.
      const alive = setTimeout(() => reject(new Error("never aborted")), 5_000);
      signal.addEventListener("abort", () => {
        clearTimeout(alive);
        reject(signal.reason);
      });
    });
  const answer = await askModel({ question: "q", reportText: REPORT, env: ENVIRONMENT, fetch: hang, timeoutMs: 20 });
  assert.deepEqual(answer, { status: "failed", reason: "timeout" });
});

test("a matched topic never calls the model", async () => {
  const t = await exchange("what was rejected?", says("never"));
  assert.equal(t.calls.length, 0);
  assert.equal(t.entry.topic, "rejected");
  assert.equal("model" in t.entry, false);
});
