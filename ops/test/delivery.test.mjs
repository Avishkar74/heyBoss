// Slack, Discord and Telegram delivery, and the --test send. No test reaches the network: every
// fetch is a fake that records its calls, and every token and id is a fake string built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportCommand } from "../cli.mjs";
import { buildMorningReport } from "../report/morning.mjs";
import { ENV, deliver, reportIdOf } from "../report/notify.mjs";
import { slack, SLACK_MAX_MESSAGE, SLACK_URL } from "../report/adapters/slack.mjs";
import { discord, DISCORD_MAX_MESSAGE } from "../report/adapters/discord.mjs";
import { telegram } from "../report/adapters/telegram.mjs";

const TOKEN = `fake-${"x".repeat(30)}`;
const SHAPED = `xoxb-${"1".repeat(12)}-${"a".repeat(12)}`;
const CHANNEL = "x".repeat(6);
const NOW = () => "2026-12-18T07:00:00.000Z";
const ENVIRONMENT = { [ENV.SLACK_TOKEN]: TOKEN, [ENV.DISCORD_TOKEN]: TOKEN, [ENV.TELEGRAM_TOKEN]: TOKEN };
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-delivery-"));
  temps.push(dir);
  return dir;
}

function makeReport({ items = 0 } = {}) {
  const report = buildMorningReport({ runsDir: path.join(tempDir(), "runs"), attestationsFile: undefined, now: NOW });
  for (let i = 0; i < items; i += 1) {
    report.sections.ran.push({ runId: `run-${i}`, chore: "fake", title: null, text: "y".repeat(60), evidence: null });
  }
  return report;
}

// answer(url, index) gives { status, body } for each call.
function fakeFetch(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body = {} } = answer(url, calls.length - 1);
    return { status, json: async () => body };
  };
  return { fetch, calls };
}

function providers(url, index) {
  if (url === SLACK_URL) return { body: { ok: true, ts: `100.${index}`, channel: CHANNEL } };
  if (url.startsWith("https://discord.com/")) return { body: { id: `200${index}` } };
  return { body: { ok: true, result: { message_id: 300 + index } } };
}

async function deliverOne(notifier, fetch, options = {}) {
  const [result] = await deliver(makeReport(), [notifier], { env: ENVIRONMENT, fetch, now: NOW, ...options });
  return result;
}

test("slack success returns the ts and puts the token only in the header", async () => {
  const { fetch, calls } = fakeFetch(providers);
  const notifier = slack({ channelId: CHANNEL });
  const outcome = await notifier.send(notifier.payload(makeReport()), { fetch, env: ENVIRONMENT });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.id, "100.0");
  assert.equal(outcome.channel, CHANNEL);
  const [{ url, init }] = calls;
  assert.equal(url, SLACK_URL);
  assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(init.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(JSON.parse(init.body).channel, CHANNEL);
  assert.ok(!init.body.includes(TOKEN));
});

test("slack ok:false with missing_scope returns the needed and provided scopes", async () => {
  const body = { ok: false, error: "missing_scope", needed: "chat:write", provided: "channels:read" };
  const { fetch } = fakeFetch(() => ({ body }));
  const notifier = slack({ channelId: CHANNEL });
  const outcome = await notifier.send(notifier.payload(makeReport()), { fetch, env: ENVIRONMENT });
  assert.deepEqual(
    [outcome.ok, outcome.status, outcome.error, outcome.needed, outcome.provided],
    [false, 200, "missing_scope", "chat:write", "channels:read"],
  );
  const result = await deliverOne(notifier, fetch);
  assert.equal(result.status, "failed");
  assert.match(result.error, /missing_scope; needed: chat:write; provided: channels:read/);
});

test("discord success returns the id and uses the Bot prefix", async () => {
  const { fetch, calls } = fakeFetch(providers);
  const result = await deliverOne(discord({ channelId: CHANNEL }), fetch);
  assert.equal(result.status, "sent");
  assert.deepEqual(result.ids, ["2000"]);
  assert.equal(calls[0].url, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  assert.equal(calls[0].init.headers.authorization, `Bot ${TOKEN}`);
  assert.equal(calls[0].init.headers["user-agent"], "DiscordBot (nightshift, 1)");
});

test("discord 403 returns the status and code", async () => {
  const { fetch } = fakeFetch(() => ({ status: 403, body: { message: "Missing Access", code: 50001 } }));
  const result = await deliverOne(discord({ channelId: CHANNEL }), fetch);
  assert.equal(result.status, "failed");
  assert.equal(result.httpStatus, 403);
  assert.match(result.error, /Missing Access; code: 50001/);
});

test("discord 429 reports retry_after and does not retry", async () => {
  const { fetch, calls } = fakeFetch(() => ({ status: 429, body: { message: "rate limited", retry_after: 1.5 } }));
  const result = await deliverOne(discord({ channelId: CHANNEL }), fetch);
  assert.equal(result.httpStatus, 429);
  assert.match(result.error, /retry_after: 1\.5/);
  assert.equal(calls.length, 1);
});

test("telegram success returns the message ids, and an error its description", async () => {
  const ok = fakeFetch(providers);
  const sent = await deliverOne(telegram({ chatId: CHANNEL }), ok.fetch);
  assert.deepEqual(sent.ids, ["300"]);

  const bad = fakeFetch(() => ({ status: 400, body: { ok: false, error_code: 400, description: "chat not found" } }));
  const failed = await deliverOne(telegram({ chatId: CHANNEL }), bad.fetch);
  assert.equal(failed.httpStatus, 400);
  assert.match(failed.error, /chat not found; error_code: 400/);
});

test("a token-shaped value in a provider error never reaches the result or the journal", async () => {
  const journal = path.join(tempDir(), "deliveries.jsonl");
  const { fetch } = fakeFetch(() => ({ status: 401, body: { ok: false, error: `bad ${SHAPED} ${TOKEN}`, message: SHAPED } }));
  const notifiers = [slack({ channelId: CHANNEL }), discord({ channelId: CHANNEL })];
  const results = await deliver(makeReport(), notifiers, { env: ENVIRONMENT, fetch, now: NOW, journal });
  const written = `${JSON.stringify(results)}${fs.readFileSync(journal, "utf8")}`;
  assert.ok(!written.includes(SHAPED));
  assert.ok(!written.includes(TOKEN));
  assert.match(written, /redacted/);
});

test("long text splits into several sends and reports every id", async () => {
  for (const [make, max, field] of [
    [slack, SLACK_MAX_MESSAGE, "text"],
    [discord, DISCORD_MAX_MESSAGE, "content"],
  ]) {
    const { fetch, calls } = fakeFetch(providers);
    const [result] = await deliver(makeReport({ items: 200 }), [make({ channelId: CHANNEL })], { env: ENVIRONMENT, fetch, now: NOW });
    assert.ok(calls.length > 1);
    assert.equal(result.ids.length, calls.length);
    assert.ok(calls.every((call) => JSON.parse(call.init.body)[field].length <= max));
  }
});

test("one failing notifier does not stop the others, and a failure is retried next time", async () => {
  const journal = path.join(tempDir(), "deliveries.jsonl");
  const report = makeReport();
  const { fetch } = fakeFetch((url, index) => (url === SLACK_URL ? { body: { ok: false, error: "not_in_channel" } } : providers(url, index)));
  const notifiers = [slack({ channelId: CHANNEL }), discord({ channelId: CHANNEL })];
  const options = { env: ENVIRONMENT, fetch, now: NOW, journal };
  const first = await deliver(report, notifiers, options);
  assert.deepEqual(first.map((r) => r.status), ["failed", "sent"]);
  const second = await deliver(report, notifiers, options);
  assert.deepEqual(second.map((r) => r.status), ["failed", "skipped"]);
});

function command(flags, { env = ENVIRONMENT, answer = providers } = {}) {
  const repo = tempDir();
  const runsDir = path.join(repo, "runs");
  const { fetch, calls } = fakeFetch(answer);
  const lines = [];
  const config = { telegram: { chatId: CHANNEL }, slack: { channelId: CHANNEL }, discord: { channelId: null } };
  const run = () =>
    reportCommand({ flags, repo, runsDir }, { env, config, fetch, now: NOW, log: (line) => lines.push(line) });
  return { run, calls, lines, journal: path.join(runsDir, "morning", "deliveries.jsonl") };
}

test("unconfigured targets are reported as such and do not fail the command", async () => {
  const { run, calls, lines } = command({ to: "slack,discord", test: true }, { env: {} });
  assert.equal(await run(), 0);
  assert.equal(calls.length, 0);
  assert.match(lines.join("\n"), /deliver slack: not configured, missing NIGHTSHIFT_SLACK_TOKEN/);
  assert.match(lines.join("\n"), /deliver discord: not configured, missing NIGHTSHIFT_DISCORD_TOKEN, config:discord\.channelId/);
});

test("a configured target that fails gives exit code 1", async () => {
  const { run, lines } = command({ to: "slack", test: true }, { answer: () => ({ body: { ok: false, error: "invalid_auth" } }) });
  assert.equal(await run(), 1);
  assert.match(lines.join("\n"), /deliver slack: failed ids=- status=200 error=invalid_auth/);
});

test("--test sends the test line, not a report, under its own journal id", async () => {
  const { run, calls, lines, journal } = command({ to: "slack,discord,telegram", test: true });
  assert.equal(await run(), 0);
  const texts = calls.map((call) => JSON.parse(call.init.body).text);
  const line = `Nightshift delivery test ${NOW()}. This is a test message from the harness, not a report.`;
  assert.deepEqual(texts, [line, line]);
  assert.match(lines.join("\n"), /deliver slack: ok ids=100\.0 status=200/);

  const entries = fs.readFileSync(journal, "utf8").trim().split("\n").map((entry) => JSON.parse(entry));
  assert.ok(entries.every((entry) => entry.reportId.startsWith("test-")));
  const report = makeReport();
  assert.notEqual(reportIdOf(report), entries[0].reportId);
  const { fetch } = fakeFetch(providers);
  const real = await deliverOne(slack({ channelId: CHANNEL }), fetch, { journal });
  assert.equal(real.status, "sent");
});
