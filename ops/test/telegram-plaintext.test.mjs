// The Telegram send is plain text, and the --test send. No test reaches the network: every fetch is a
// fake that records its calls, and every token and id is a fake string built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportCommand } from "../cli.mjs";
import { buildMorningReport } from "../report/morning.mjs";
import { ENV, deliver, reportIdOf } from "../report/notify.mjs";
import { telegram } from "../report/adapters/telegram.mjs";
import { dryRun } from "../report/adapters/dry-run.mjs";

const CHAT = "x".repeat(6);
const NOW = () => "2026-12-18T07:00:00.000Z";
const ENVIRONMENT = { [ENV.TELEGRAM_TOKEN]: `fake-${"x".repeat(30)}` };
const TEST_LINE = `Nightshift delivery test ${NOW()}. This is a test message from the harness, not a report.`;
const MARKUP = '[click](http://evil.example) <a href="http://evil.example">x</a> *bold* @everyone';
const HOSTILE = `${MARKUP} \u202Egnp.exe\u202C\u2066!\u2069\u200F\u061C\u0000\u0007\u001B\u009B`;
const SHOWN = `${MARKUP} gnp.exe!`;
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-plaintext-"));
  temps.push(dir);
  return dir;
}

function hostileReport() {
  const report = buildMorningReport({ runsDir: path.join(tempDir(), "runs"), attestationsFile: undefined, now: NOW });
  report.sections.ran.push({ runId: "run-0", chore: "fake", title: null, text: HOSTILE, evidence: null });
  return report;
}

function fakeFetch() {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  return { fetch, calls };
}

test("markup is sent character for character, without parse_mode, minus control and bidi characters", async () => {
  const { fetch, calls } = fakeFetch();
  await deliver(hostileReport(), [telegram({ chatId: CHAT })], { env: ENVIRONMENT, fetch, now: NOW });
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.ok(!Object.hasOwn(body, "parse_mode"));
  assert.equal(body.disable_web_page_preview, true);
  assert.ok(body.text.split("\n").includes(`- run-0: ${SHOWN}`), body.text);
  assert.doesNotMatch(body.text, /(?!\n)[\p{Cc}\p{Bidi_Control}]/u);
});

test("the dry-run payload shows the same text that would be sent", async () => {
  const outDir = tempDir();
  const report = hostileReport();
  await deliver(report, [dryRun(telegram({ chatId: CHAT }), { outDir })], { env: {}, now: NOW });
  const base = path.join(outDir, `${reportIdOf(report)}.telegram`);
  const [request] = JSON.parse(fs.readFileSync(`${base}.json`, "utf8")).payload;
  assert.ok(!Object.hasOwn(request.body, "parse_mode"));
  assert.ok(request.body.text.split("\n").includes(`- run-0: ${SHOWN}`), request.body.text);
  assert.equal(fs.readFileSync(`${base}.txt`, "utf8").trimEnd(), request.body.text);
});

function command(flags, { env = ENVIRONMENT } = {}) {
  const repo = tempDir();
  const runsDir = path.join(repo, "runs");
  const { fetch, calls } = fakeFetch();
  const lines = [];
  const config = { telegram: { chatId: null }, slack: { channelId: null }, discord: { channelId: null } };
  const run = () =>
    reportCommand({ flags, repo, runsDir }, { env, config, fetch, now: NOW, log: (line) => lines.push(line) });
  return { run, calls, lines, outDir: path.join(runsDir, "morning") };
}

test("--test to telegram with no chat id says so and exits 0", async () => {
  const { run, calls, lines } = command({ to: "telegram", test: true });
  assert.equal(await run(), 0);
  assert.equal(calls.length, 0);
  assert.match(lines.join("\n"), /telegram: not configured, missing chat id/);
});

test("--test to dry-run writes the exact payload and sends nothing", async () => {
  const { run, calls, outDir } = command({ to: "dry-run", test: true }, { env: {} });
  assert.equal(await run(), 0);
  assert.equal(calls.length, 0);
  const file = fs.readdirSync(outDir).find((name) => name.startsWith("test-") && name.endsWith(".telegram.json"));
  const written = JSON.parse(fs.readFileSync(path.join(outDir, file), "utf8"));
  assert.deepEqual(written.payload, telegram().payload({ testMessage: TEST_LINE }));
  assert.equal(written.payload[0].body.text, TEST_LINE);
});
