// The Telegram listener. No test reaches the network: every fetch is a fake or goes to a server on
// 127.0.0.1, and the token and ids are fake strings built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { assistantCommand } from "../cli.mjs";
import { NO_KEY, NO_MODEL } from "../assistant/respond.mjs";
import { HELP_TEXT, NOT_TEXT, TelegramError, createAssistant } from "../assistant/telegram-listener.mjs";
import { MAX_MESSAGE } from "../report/adapters/telegram.mjs";
import { buildMorningReport } from "../report/morning.mjs";
import { ENV } from "../report/notify.mjs";

const TOKEN = ["123456", "x".repeat(30)].join(":");
const CHAT = "5".repeat(8);
const OTHER = 9;
const NOW = () => "2026-12-19T07:00:00.000Z";
const ENVIRONMENT = { [ENV.TELEGRAM_TOKEN]: TOKEN };
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-assistant-"));
  temps.push(dir);
  return dir;
}

const update = (id, message = {}) => ({
  update_id: id,
  message: { message_id: id + 1000, chat: { id: Number(CHAT), type: "private" }, from: { id: Number(CHAT) }, text: "/help", ...message },
});

const respond = (status, body) => ({ status, json: async () => body });

// getUpdates honours the offset as Telegram does; onSend may give another answer to a send.
function fakeTelegram(updates, { onSend, onPoll } = {}) {
  const sends = [];
  const polls = [];
  const fetch = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/getUpdates")) {
      polls.push(parsed);
      const other = onPoll?.(polls.length);
      if (other) return other;
      const offset = Number(parsed.searchParams.get("offset"));
      return respond(200, { ok: true, result: updates.filter((u) => u.update_id >= offset) });
    }
    sends.push(JSON.parse(init.body));
    return onSend?.(sends.length) ?? respond(200, { ok: true, result: { message_id: 500 + sends.length } });
  };
  return { fetch, sends, polls };
}

function emptyReport() {
  return buildMorningReport({ runsDir: path.join(tempDir(), "runs"), now: NOW });
}

function setup(updates, { dir = tempDir(), report = () => emptyReport(), env = ENVIRONMENT, gemini, modelTimeoutMs, sleep = async () => {}, ...options } = {}) {
  const telegram = fakeTelegram(updates, options);
  const journalFile = path.join(dir, "journal.jsonl");
  const offsetFile = path.join(dir, "offset.json");
  const logs = [];
  const assistant = createAssistant({
    env,
    chatId: CHAT,
    buildReport: report,
    fetch: (url, init) => (new URL(url).hostname === "generativelanguage.googleapis.com" ? gemini(url, init) : telegram.fetch(url, init)),
    modelTimeoutMs,
    journalFile,
    offsetFile,
    now: NOW,
    sleep,
    log: (line) => logs.push(line),
  });
  const journal = () => (fs.existsSync(journalFile) ? fs.readFileSync(journalFile, "utf8") : "");
  const entries = () => journal().trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const offset = () => (fs.existsSync(offsetFile) ? JSON.parse(fs.readFileSync(offsetFile, "utf8")).offset : null);
  return { ...telegram, dir, assistant, journal, entries, offset, logs };
}

test("a sender that is not the operator's private chat gets nothing and is journalled without text", async () => {
  const secretText = "do not record me";
  const extra = { text: secretText, from: { id: Number(CHAT), username: "someone", first_name: "Nobody" } };
  const t = setup([
    update(1, { ...extra, chat: { id: OTHER, type: "private" } }),
    update(2, { ...extra, from: { id: OTHER } }),
    update(3, { ...extra, chat: { id: Number(CHAT), type: "group" } }),
    update(4, { ...extra, from: undefined }),
  ]);
  assert.deepEqual(await t.assistant.pollOnce(), { received: 4, replied: 0, ignored: 4 });
  assert.equal(t.sends.length, 0);
  assert.deepEqual(t.entries().map((e) => [e.updateId, e.status, e.reason]), [
    [1, "ignored", "wrong_chat"],
    [2, "ignored", "wrong_sender"],
    [3, "ignored", "not_private_chat"],
    [4, "ignored", "missing_sender"],
  ]);
  assert.doesNotMatch(t.journal(), /do not record|someone|Nobody/);
  assert.equal(t.offset(), 5);
});

test("an answered update is not replayed after a restart", async () => {
  const updates = [update(7)];
  const first = setup(updates);
  await first.assistant.pollOnce();
  const second = setup(updates, { dir: first.dir });
  assert.equal((await second.assistant.pollOnce()).received, 0);
  assert.equal(second.sends.length, 0);
  assert.equal(second.polls[0].searchParams.get("offset"), "8");
  assert.equal(second.polls[0].searchParams.get("timeout"), "25");
  assert.equal(second.polls[0].searchParams.get("allowed_updates"), '["message"]');
});

test("help, a question and a non-text message are replies with no parse_mode", async () => {
  const t = setup([update(1), update(2, { text: "what was rejected?" }), update(3, { text: undefined, sticker: {} })]);
  await t.assistant.pollOnce();
  assert.deepEqual(t.sends.map((s) => s.text), [HELP_TEXT, NO_KEY, NOT_TEXT]);
  for (const [index, send] of t.sends.entries()) {
    assert.equal(send.reply_to_message_id, 1001 + index);
    assert.equal(send.disable_web_page_preview, true);
    assert.equal("parse_mode" in send, false);
  }
  assert.deepEqual(t.entries().map((e) => [e.topic, e.messageId, e.outboundIds, e.status]), [
    ["help", 1001, [501], "replied"],
    ["unknown", 1002, [502], "replied"],
    ["non_text", 1003, [503], "replied"],
  ]);
  assert.doesNotMatch(t.journal(), /what was rejected/);
  assert.deepEqual(t.entries().map((e) => e.model), [undefined, "absent", undefined]);
});

test("a greeting and an open question are answered by the model, never with the briefing text", async () => {
  const env = { ...ENVIRONMENT, GEMINI_API_KEY: ["fake", "gemini", "k".repeat(24)].join("-"), GEMINI_MODEL: "test-model" };
  const gemini = async () => respond(200, { candidates: [{ content: { parts: [{ text: "Hello. Nothing ran." }] }, finishReason: "STOP" }] });
  const t = setup([update(1, { text: "hi" }), update(2, { text: "Tell me in simple words" })], { env, gemini });
  await t.assistant.pollOnce();
  assert.deepEqual(t.sends.map((s) => s.text), ["Hello. Nothing ran.", "Hello. Nothing ran."]);
  assert.deepEqual(t.entries().map((e) => [e.topic, e.model, e.status]), [["model", "answered", "replied"], ["model", "answered", "replied"]]);
});

test("the listener remembers the conversation, in memory only", async () => {
  const env = { ...ENVIRONMENT, GEMINI_API_KEY: ["fake", "gemini", "k".repeat(24)].join("-"), GEMINI_MODEL: "test-model" };
  const bodies = [];
  const gemini = async (url, init) => {
    bodies.push(JSON.parse(init.body).contents.map((c) => c.parts[0].text));
    const reply = bodies.length === 1 ? "Nice to meet you, Sam." : "Your name is Sam.";
    return respond(200, { candidates: [{ content: { parts: [{ text: JSON.stringify({ about_run: false, reply }) }] }, finishReason: "STOP" }] });
  };
  const t = setup([update(1, { text: "My name is Sam" }), update(2, { text: "what's my name?" })], { env, gemini });
  await t.assistant.pollOnce();
  assert.deepEqual(bodies, [["My name is Sam"], ["My name is Sam", "Nice to meet you, Sam.", "what's my name?"]]);
  assert.deepEqual(t.sends.map((s) => s.text), ["Nice to meet you, Sam.", "Your name is Sam."]);
  assert.doesNotMatch(t.journal(), /Sam/);
});

test("without a key a question gets one line saying so", async () => {
  const t = setup([update(1, { text: "asdf" })]);
  await t.assistant.pollOnce();
  assert.equal(t.sends[0].text, NO_KEY);
  assert.match(HELP_TEXT, /what happened\?/);
  assert.match(HELP_TEXT, /why was it rejected\?/);
  assert.deepEqual(t.entries().map((e) => [e.topic, e.outboundIds, e.status, e.model]), [["unknown", [501], "replied", "absent"]]);
});

test("a model call that never settles says the model could not be reached, and a late reply changes nothing", { timeout: 2_000 }, async () => {
  const env = { ...ENVIRONMENT, GEMINI_API_KEY: ["fake", "gemini", "k".repeat(24)].join("-") };
  const list = respond(200, { models: [{ name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }] });
  const reply = respond(200, { candidates: [{ content: { parts: [{ text: "No." }] }, finishReason: "STOP" }] });
  let answerLate;
  const gemini = async (url) => (String(url).includes(":generateContent") ? new Promise((resolve) => (answerLate = resolve)) : list);
  const t = setup([update(1, { text: "asdf" })], { env, gemini, modelTimeoutMs: 50 });
  await t.assistant.pollOnce();
  const journalled = t.journal();
  answerLate(reply);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(t.sends.map((s) => s.text), [NO_MODEL]);
  assert.equal(t.journal(), journalled);
  assert.deepEqual(
    t.entries().map((e) => [e.model, e.modelReason, e.modelName, e.status]),
    [["failed", "timeout", "gemini-3.5-flash-lite", "replied"]],
  );
  const listHangs = setup([update(1, { text: "asdf" })], { env, gemini: () => new Promise(() => {}), modelTimeoutMs: 50 });
  await listHangs.assistant.pollOnce();
  assert.equal(listHangs.sends.length, 1);
  assert.deepEqual(listHangs.entries().map((e) => [e.model, e.modelReason, "modelName" in e]), [["failed", "timeout", false]]);
});

test("/report sends the whole report in pieces", async () => {
  // The briefing is short by design, so the long text comes through the one-line test message path.
  const long = () => ({ testMessage: Array.from({ length: 200 }, () => "y".repeat(60)).join("\n") });
  const t = setup([update(1, { text: "/report" })], { report: long });
  await t.assistant.pollOnce();
  assert.ok(t.sends.length > 1);
  assert.ok(t.sends.every((s) => s.text.length <= MAX_MESSAGE && s.reply_to_message_id === 1001));
  assert.equal(t.entries()[0].outboundIds.length, t.sends.length);
});

test("409 and 401 stop the loop with the status and description, never the token", async () => {
  for (const [status, description] of [[409, "Conflict: terminated by other getUpdates request"], [401, `Unauthorized ${TOKEN}`]]) {
    const t = setup([], { onPoll: () => respond(status, { ok: false, description }) });
    await assert.rejects(t.assistant.run(), (error) => {
      assert.match(error.message, new RegExp(`status ${status}: (Conflict|Unauthorized)`));
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes("http"));
      assert.ok(!error.message.includes("\n"));
      return true;
    });
    assert.equal(t.polls.length, 1);
  }
});

test("a network error is retried, and its log line holds no token", async () => {
  const onPoll = (n) => {
    if (n < 3) throw new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getUpdates`);
    return respond(409, { ok: false, description: "stop" });
  };
  const t = setup([], { onPoll });
  await assert.rejects(t.assistant.run(), /status 409/);
  assert.equal(t.logs.length, 2);
  assert.match(t.logs[1], /retrying in 2s/);
  assert.ok(!t.logs.join("").includes(TOKEN));
});

// Runs the loop until the poll after the scripted answers, and returns the pauses it asked for.
async function pausesFor(answers, options = {}) {
  const stop = new AbortController();
  const pauses = [];
  const onPoll = (n) => {
    if (n > answers.length) stop.abort();
    return answers[n - 1];
  };
  const t = setup([], { ...options, onPoll, sleep: async (ms) => pauses.push(ms) });
  await t.assistant.run({ signal: stop.signal });
  return { ...t, pauses };
}

test("a 502 and a 503 are retried with a growing pause, and polling goes on", async () => {
  const dir = tempDir();
  const offsetFile = path.join(dir, "offset.json");
  fs.writeFileSync(offsetFile, '{"offset":41}\n');
  const down = (status, description) => respond(status, { ok: false, description });
  const t = await pausesFor([down(502, "Bad Gateway"), down(503, "Service Unavailable")], { dir });
  assert.deepEqual(t.logs, [
    "assistant: telegram getUpdates failed with status 502: Bad Gateway; retrying in 1s",
    "assistant: telegram getUpdates failed with status 503: Service Unavailable; retrying in 2s",
  ]);
  assert.deepEqual(t.pauses, [1000, 2000]);
  assert.equal(t.polls.length, 3);
  assert.equal(fs.readFileSync(offsetFile, "utf8"), '{"offset":41}\n');
  assert.equal(t.journal(), "");
});

test("a 429 waits at least as long as a usable retry_after", async () => {
  const limited = (retry_after) => respond(429, { ok: false, description: "Too Many Requests", parameters: { retry_after } });
  const t = await pausesFor([limited(7)]);
  assert.deepEqual(t.pauses, [7000]);
  assert.match(t.logs[0], /status 429: Too Many Requests; retrying in 7s$/);
  for (const unusable of [undefined, 0, 61, 1.5, "7"]) {
    assert.deepEqual((await pausesFor([limited(unusable)])).pauses, [1000], String(unusable));
  }
  assert.deepEqual((await pausesFor([limited(1), limited(1)])).pauses, [1000, 2000]);
});

test("any other refusal still stops the loop as a Telegram error", async () => {
  for (const [status, description] of [[200, "not ok"], [400, "Bad Request"], [401, "Unauthorized"], [403, "Forbidden"], [404, "Not Found"], [409, "Conflict"]]) {
    const t = setup([], { onPoll: () => respond(status, { ok: false, description }) });
    await assert.rejects(t.assistant.run(), {
      constructor: TelegramError,
      message: `telegram getUpdates failed with status ${status}: ${description}`,
    });
    assert.equal(t.polls.length, 1);
    assert.deepEqual(t.logs, []);
  }
});

test("the log line for a 502 holds no token", async () => {
  const token = ["654321", "z".repeat(30)].join(":");
  const description = `Bad Gateway for /bot${token}/getUpdates`;
  const t = await pausesFor([respond(502, { ok: false, description })], { env: { [ENV.TELEGRAM_TOKEN]: token } });
  assert.match(t.logs[0], /status 502: Bad Gateway/);
  assert.ok(!t.logs.join("").includes(token));
});

test("a send that gets a 5xx is journalled as failed, leaves the offset and is tried again", async () => {
  const stop = new AbortController();
  const onSend = (n) => (n === 1 ? respond(502, undefined) : undefined);
  const onPoll = (n) => {
    if (n === 3) stop.abort();
  };
  const t = setup([update(1)], { onSend, onPoll, sleep: async () => assert.equal(t.offset(), null) });
  await t.assistant.run({ signal: stop.signal });
  assert.deepEqual(t.logs, ["assistant: telegram sendMessage failed with status 502: no description; retrying in 1s"]);
  assert.deepEqual(t.entries().map((e) => [e.updateId, e.status, e.outboundIds]), [
    [1, "failed", []],
    [1, "replied", [502]],
  ]);
  assert.equal(t.offset(), 2);
});

test("the listener survives real 502 pages over HTTP, then answers", { timeout: 10_000 }, async () => {
  const stop = new AbortController();
  const sends = [];
  let polls = 0;
  const json = (response, result) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result }));
  };
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    if (pathname.endsWith("/sendMessage")) {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        sends.push({ pathname, body: JSON.parse(body) });
        json(response, { message_id: 900 });
      });
      return;
    }
    polls += 1;
    if (polls <= 2) {
      response.writeHead(502, { "content-type": "text/html" });
      response.end("<html>Bad Gateway</html>");
    } else if (polls === 3) json(response, []);
    else if (polls === 4) json(response, [update(1)]);
    else stop.abort(); // left unanswered: the abort ends the request and the loop
  });
  const realFetch = globalThis.fetch;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    globalThis.fetch = (url, init) => realFetch(String(url).replace(/^https:\/\/api\.telegram\.org/, origin), init);
    const dir = tempDir();
    const journalFile = path.join(dir, "journal.jsonl");
    const offsetFile = path.join(dir, "offset.json");
    const logs = [];
    const pauses = [];
    const assistant = createAssistant({
      env: ENVIRONMENT,
      chatId: CHAT,
      buildReport: emptyReport,
      journalFile,
      offsetFile,
      now: NOW,
      sleep: async (ms) => pauses.push(ms),
      log: (line) => logs.push(line),
    });
    await assistant.run({ signal: stop.signal });
    assert.deepEqual(pauses, [1000, 2000]);
    assert.equal(logs.length, 2);
    assert.ok(logs.every((line) => /getUpdates failed with status 502: no description; retrying in [12]s$/.test(line)));
    assert.deepEqual(sends.map((s) => [s.pathname, s.body.text]), [[`/bot${TOKEN}/sendMessage`, HELP_TEXT]]);
    assert.equal(JSON.parse(fs.readFileSync(journalFile, "utf8")).status, "replied");
    assert.equal(JSON.parse(fs.readFileSync(offsetFile, "utf8")).offset, 2);
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a failed send is journalled and does not move the offset", async () => {
  const refused = () => respond(400, { ok: false, description: `bad ${TOKEN}` });
  const t = setup([update(1), update(2)], { onSend: refused });
  await assert.rejects(t.assistant.pollOnce(), /sendMessage failed with status 400/);
  assert.equal(t.sends.length, 1);
  assert.equal(t.offset(), null);
  assert.deepEqual(t.entries().map((e) => [e.updateId, e.status]), [[1, "failed"]]);
  assert.ok(!t.journal().includes(TOKEN));
});

function command({ env = ENVIRONMENT, chatId = CHAT, updates = [update(1)], onSend, git } = {}) {
  const repo = tempDir();
  const telegram = fakeTelegram(updates, { onSend });
  const lines = [];
  const run = () =>
    assistantCommand(
      { flags: { once: true }, repo, runsDir: path.join(repo, "runs") },
      { env, config: { telegram: { chatId } }, fetch: telegram.fetch, now: NOW, log: (line) => lines.push(line), run: git },
    );
  return { ...telegram, run, lines, repo };
}

test("assistant refuses to start without a token or a chat id", async () => {
  for (const [options, expected] of [[{ env: {} }, /missing NIGHTSHIFT_TELEGRAM_TOKEN$/], [{ chatId: null }, /missing telegram\.chatId/]]) {
    const t = command(options);
    assert.equal(await t.run(), 1);
    assert.equal(t.lines.length, 1);
    assert.match(t.lines[0], expected);
    assert.equal(t.polls.length, 0);
  }
});

test("assistant --once handles what is pending and exits", async () => {
  const t = command({ updates: [update(1), update(2, { text: "what went wrong" })] });
  assert.equal(await t.run(), 0);
  assert.equal(t.sends.length, 2);
  assert.equal(t.polls.length, 1);
  assert.equal(t.lines[0], `assistant: listening for chat id ending ${CHAT.slice(-4)}`);
  assert.ok(!t.lines.join("").includes(CHAT));
  assert.ok(fs.existsSync(path.join(t.repo, "runs", "assistant", "journal.jsonl")));
});

test("assistant says once which code it runs, after the model line", async () => {
  const sha = "0123456789abcdef".repeat(3).slice(0, 40);
  const calls = [];
  const git = async (...args) => {
    calls.push(args);
    return { code: 0, stdout: `${sha}\n`, stderr: "" };
  };
  const t = command({ git });
  assert.equal(await t.run(), 0);
  assert.deepEqual(t.lines.slice(1, 3), ["assistant: model path off (no key)", `assistant: code 0123456789ab started ${NOW()}`]);
  assert.equal(t.lines.filter((line) => line.startsWith("assistant: code ")).length, 1);
  assert.deepEqual(calls, [["git", ["rev-parse", "HEAD"], { cwd: t.repo, timeoutMs: 5_000 }]]);
});

test("assistant reports unknown code when git is missing, has no commit or times out", async () => {
  const failures = [
    { code: -1, stdout: "", stderr: "spawn git ENOENT" },
    { code: 128, stdout: "HEAD\n", stderr: "fatal: ambiguous argument 'HEAD'" },
    { code: -2, stdout: "", stderr: "", timedOut: true },
  ];
  for (const failure of failures) {
    const t = command({ git: async () => failure });
    assert.equal(await t.run(), 0);
    assert.deepEqual(t.lines.filter((line) => line.startsWith("assistant: code ")), [`assistant: code unknown started ${NOW()}`]);
    assert.equal(t.lines[2], `assistant: code unknown started ${NOW()}`);
  }
});

test("assistant --once reports a Telegram error in one line and exits 1", async () => {
  const t = command({ onSend: () => respond(401, { ok: false, description: `no ${TOKEN}` }) });
  assert.equal(await t.run(), 1);
  assert.match(t.lines[3], /^assistant: stopped: telegram sendMessage failed with status 401/);
  assert.ok(!t.lines.join("").includes(TOKEN));
});
