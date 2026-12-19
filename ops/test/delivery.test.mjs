// Telegram delivery and the --test send. No test reaches the network: every fetch is a fake that
// records its calls, and every token and id is a fake string built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportCommand } from "../cli.mjs";
import { buildMorningReport } from "../report/morning.mjs";
import { ENV, deliver, reportIdOf } from "../report/notify.mjs";
import { MAX_MESSAGE, telegram } from "../report/adapters/telegram.mjs";
import { dryRun } from "../report/adapters/dry-run.mjs";

const TOKEN = `fake-${"x".repeat(30)}`;
const SHAPED = `xoxb-${"1".repeat(12)}-${"a".repeat(12)}`;
const CHAT = "x".repeat(6);
const NOW = () => "2026-12-18T07:00:00.000Z";
const ENVIRONMENT = { [ENV.TELEGRAM_TOKEN]: TOKEN };
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-delivery-"));
  temps.push(dir);
  return dir;
}

// The briefing is short by design, so long text goes through the one-line test message path.
function makeReport({ items = 0 } = {}) {
  if (items > 0) return { testMessage: Array.from({ length: items }, () => "y".repeat(60)).join("\n") };
  return buildMorningReport({ runsDir: path.join(tempDir(), "runs"), attestationsFile: undefined, now: NOW });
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

const accepted = (url, index) => ({ body: { ok: true, result: { message_id: 300 + index } } });
const refused = () => ({ status: 400, body: { ok: false, error_code: 400, description: "chat not found" } });

async function deliverOne(notifier, fetch, options = {}) {
  const [result] = await deliver(makeReport(), [notifier], { env: ENVIRONMENT, fetch, now: NOW, ...options });
  return result;
}

test("telegram success returns the message ids, and an error its description", async () => {
  const ok = fakeFetch(accepted);
  const sent = await deliverOne(telegram({ chatId: CHAT }), ok.fetch);
  assert.deepEqual(sent.ids, ["300"]);

  const bad = fakeFetch(refused);
  const failed = await deliverOne(telegram({ chatId: CHAT }), bad.fetch);
  assert.equal(failed.httpStatus, 400);
  assert.match(failed.error, /chat not found; error_code: 400/);
});

test("a token-shaped value in a provider error never reaches the result or the journal", async () => {
  const journal = path.join(tempDir(), "deliveries.jsonl");
  const { fetch } = fakeFetch(() => ({ status: 401, body: { ok: false, description: `bad ${SHAPED} ${TOKEN}` } }));
  const results = await deliver(makeReport(), [telegram({ chatId: CHAT })], { env: ENVIRONMENT, fetch, now: NOW, journal });
  const written = `${JSON.stringify(results)}${fs.readFileSync(journal, "utf8")}`;
  assert.ok(!written.includes(SHAPED));
  assert.ok(!written.includes(TOKEN));
  assert.match(written, /redacted/);
});

test("long text splits into several sends and reports every id", async () => {
  const { fetch, calls } = fakeFetch(accepted);
  const [result] = await deliver(makeReport({ items: 200 }), [telegram({ chatId: CHAT })], { env: ENVIRONMENT, fetch, now: NOW });
  assert.ok(calls.length > 1);
  assert.equal(result.ids.length, calls.length);
  assert.ok(calls.every((call) => JSON.parse(call.init.body).text.length <= MAX_MESSAGE));
});

test("one failing notifier does not stop the others, and a failure is retried next time", async () => {
  const journal = path.join(tempDir(), "deliveries.jsonl");
  const report = makeReport();
  const { fetch } = fakeFetch(refused);
  const notifiers = [telegram({ chatId: CHAT }), dryRun(telegram({ chatId: CHAT }), { outDir: tempDir() })];
  const options = { env: ENVIRONMENT, fetch, now: NOW, journal };
  const first = await deliver(report, notifiers, options);
  assert.deepEqual(first.map((r) => r.status), ["failed", "sent"]);
  const second = await deliver(report, notifiers, options);
  assert.deepEqual(second.map((r) => r.status), ["failed", "skipped"]);
});

function command(flags, { env = ENVIRONMENT, answer = accepted } = {}) {
  const repo = tempDir();
  const runsDir = path.join(repo, "runs");
  const { fetch, calls } = fakeFetch(answer);
  const lines = [];
  const config = { telegram: { chatId: CHAT } };
  const run = () =>
    reportCommand({ flags, repo, runsDir }, { env, config, fetch, now: NOW, log: (line) => lines.push(line) });
  return { run, calls, lines, journal: path.join(runsDir, "morning", "deliveries.jsonl") };
}

test("an unconfigured target is reported as such and does not fail the command", async () => {
  const { run, calls, lines } = command({ to: "telegram", test: true }, { env: {} });
  assert.equal(await run(), 0);
  assert.equal(calls.length, 0);
  assert.match(lines.join("\n"), /deliver telegram: not configured, missing NIGHTSHIFT_TELEGRAM_TOKEN/);
});

test("a configured target that fails gives exit code 1", async () => {
  const { run, lines } = command({ to: "telegram", test: true }, { answer: refused });
  assert.equal(await run(), 1);
  assert.match(lines.join("\n"), /deliver telegram: failed ids=- status=400 error=chat not found; error_code: 400/);
});

test("slack and discord are not delivery targets", async () => {
  for (const to of ["slack", "discord", "telegram,slack"]) {
    const { run, calls } = command({ to, test: true });
    await assert.rejects(run(), /--to takes a comma-separated list of: dry-run, telegram$/);
    assert.equal(calls.length, 0);
  }
});

test("--json writes the report that was delivered and leaves the sent-once guard alone", async () => {
  const file = path.join(tempDir(), "deep", "er", "report.json");
  const { run, calls, lines, journal } = command({ to: "telegram", json: file });
  assert.equal(await run(), 0);
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const [entry] = fs.readFileSync(journal, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(reportIdOf(written), entry.reportId, "the file carries the delivered report's id");

  const sends = calls.length;
  assert.equal(await run(), 0);
  assert.equal(calls.length, sends, "not sent twice");
  assert.match(lines.join("\n"), /already sent report/);
});

test("--json works with the default dry-run target", async () => {
  const file = path.join(tempDir(), "report.json");
  const { run, calls } = command({ json: file });
  assert.equal(await run(), 0);
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).generatedAt, NOW());
});

test("--json refuses a directory before anything is built or sent", async () => {
  const dir = tempDir();
  const { run, calls, journal } = command({ to: "telegram", json: dir });
  await assert.rejects(run(), /--json needs a file path, not a directory/);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(journal), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("--json writes nothing with --test", async () => {
  const file = path.join(tempDir(), "report.json");
  const { run } = command({ to: "telegram", test: true, json: file });
  assert.equal(await run(), 0);
  assert.equal(fs.existsSync(file), false);
});

test("--test sends the test line, not a report, under its own journal id", async () => {
  const { run, calls, lines, journal } = command({ to: "telegram", test: true });
  assert.equal(await run(), 0);
  const texts = calls.map((call) => JSON.parse(call.init.body).text);
  const line = `Nightshift delivery test ${NOW()}. This is a test message from the harness, not a report.`;
  assert.deepEqual(texts, [line]);
  assert.match(lines.join("\n"), /deliver telegram: ok ids=300 status=200/);

  const entries = fs.readFileSync(journal, "utf8").trim().split("\n").map((entry) => JSON.parse(entry));
  assert.ok(entries.every((entry) => entry.reportId.startsWith("test-")));
  const report = makeReport();
  assert.notEqual(reportIdOf(report), entries[0].reportId);
  const { fetch } = fakeFetch(accepted);
  const real = await deliverOne(telegram({ chatId: CHAT }), fetch, { journal });
  assert.equal(real.status, "sent");
});
