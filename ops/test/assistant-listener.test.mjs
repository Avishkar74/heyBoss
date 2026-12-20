// The Telegram listener. No test reaches the network: every fetch is a fake, and the token and ids are
// fake strings built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assistantCommand } from "../cli.mjs";
import { HELP_TEXT, NOT_TEXT, createAssistant } from "../assistant/telegram-listener.mjs";
import { MAX_MESSAGE, splitMessage } from "../report/adapters/telegram.mjs";
import { buildMorningReport, renderPlainText } from "../report/morning.mjs";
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

function setup(updates, { dir = tempDir(), report = () => emptyReport(), env = ENVIRONMENT, gemini, modelTimeoutMs, ...options } = {}) {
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
    sleep: async () => {},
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
  assert.deepEqual(t.sends.map((s) => s.text), [HELP_TEXT, t.sends[1].text, NOT_TEXT]);
  assert.match(t.sends[1].text, /^There were no runs recorded\. Nothing was rejected\./);
  for (const [index, send] of t.sends.entries()) {
    assert.equal(send.reply_to_message_id, 1001 + index);
    assert.equal(send.disable_web_page_preview, true);
    assert.equal("parse_mode" in send, false);
  }
  assert.deepEqual(t.entries().map((e) => [e.topic, e.messageId, e.outboundIds, e.status]), [
    ["help", 1001, [501], "replied"],
    ["rejected", 1002, [502], "replied"],
    ["non_text", 1003, [503], "replied"],
  ]);
  assert.doesNotMatch(t.journal(), /what was rejected/);
  assert.ok(t.entries().every((e) => !("model" in e)));
});

test("a greeting or an open question gets the briefing", async () => {
  const report = emptyReport();
  const t = setup([update(1, { text: "hi" }), update(2, { text: "what happened?" })], { report: () => report });
  await t.assistant.pollOnce();
  const briefing = splitMessage(renderPlainText(report));
  assert.deepEqual(t.sends.map((s) => s.text), [...briefing, ...briefing]);
  assert.deepEqual(t.entries().map((e) => [e.topic, e.outboundIds, e.status]), [
    ["summary", [501], "replied"],
    ["summary", [502], "replied"],
  ]);
});

test("a request to tell it in simple words gets the briefing", async () => {
  const report = emptyReport();
  const t = setup([update(1, { text: "Tell me in simple words" })], { report: () => report });
  await t.assistant.pollOnce();
  assert.deepEqual(t.sends.map((s) => s.text), splitMessage(renderPlainText(report)));
  assert.deepEqual(t.entries().map((e) => [e.topic, e.outboundIds, e.status]), [["summary", [501], "replied"]]);
});

test("text that matches nothing gets the help list", async () => {
  const t = setup([update(1, { text: "asdf" })]);
  await t.assistant.pollOnce();
  assert.equal(t.sends[0].text, `I did not follow that. ${HELP_TEXT}`);
  assert.match(HELP_TEXT, /what happened\?/);
  assert.match(HELP_TEXT, /why was it rejected\?/);
  assert.deepEqual(t.entries().map((e) => [e.topic, e.outboundIds, e.status, e.model]), [["unknown", [501], "replied", "absent"]]);
});

test("a model call that never settles gets the help list, and a late reply changes nothing", { timeout: 2_000 }, async () => {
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
  assert.deepEqual(t.sends.map((s) => s.text), [`I did not follow that. ${HELP_TEXT}`]);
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
