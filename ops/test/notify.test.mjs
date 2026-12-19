// Notifiers, delivery and the env file loader. No test reaches the network: every fetch is a fake
// that records its calls. Every token and chat id here is an obviously fake string built in the test.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../harness/util.mjs";
import { buildMorningReport, renderPlainText } from "../report/morning.mjs";
import { ENV, createRegistry, deliver, loadReportConfig, reportIdOf } from "../report/notify.mjs";
import { loadEnvFile } from "../report/envfile.mjs";
import { telegram, splitMessage, MESSAGE_PATH, MAX_MESSAGE } from "../report/adapters/telegram.mjs";
import { dryRun } from "../report/adapters/dry-run.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const TOKEN = `${"x".repeat(9)}:${"x".repeat(35)}`;
const CHAT = "x".repeat(6);
const NOW = () => "2026-12-18T07:00:00.000Z";
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir(prefix = "ns-notify-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeReport({ items = 0, width = 60 } = {}) {
  // The briefing is short by design, so long text goes through the one-line test message path.
  if (items > 0) return { testMessage: Array.from({ length: items }, () => "y".repeat(width)).join("\n") };
  return buildMorningReport({ runsDir: path.join(tempDir(), "runs"), attestationsFile: undefined, now: NOW });
}

function fakeFetch({ status = 200, throwWith = null } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (throwWith) throw new Error(throwWith);
    return { status, ok: status >= 200 && status < 300, text: async () => "" };
  };
  return { fetch, calls };
}

const configuredEnv = () => ({ [ENV.TELEGRAM_TOKEN]: TOKEN });

function failingNotifier(name = "broken") {
  return {
    name,
    check: () => ({ ok: true, missing: [] }),
    payload: () => ({ hello: "world" }),
    send: async () => {
      throw new Error(`boom with ${TOKEN}`);
    },
  };
}

// ---- telegram --------------------------------------------------------------------------------

test("telegram payload splits at 4000 on line boundaries and carries no token", () => {
  const report = makeReport({ items: 300 });
  const payload = telegram({ chatId: CHAT }).payload(report);
  assert.ok(Array.isArray(payload));
  assert.ok(payload.length > 1, "a long report needs several messages");
  for (const request of payload) {
    assert.equal(request.path, MESSAGE_PATH);
    assert.equal(request.path, "/bot<token>/sendMessage");
    assert.ok(request.body.text.length <= MAX_MESSAGE);
    assert.equal(request.body.chat_id, CHAT);
    assert.equal(request.body.disable_web_page_preview, true);
  }
  // Nothing lost or reordered: the chunks are the plain text, split between lines.
  assert.equal(payload.map((r) => r.body.text).join("\n"), renderPlainText(report).trimEnd());
  // Built with a token in env, the payload still has none: payload() never sees env.
  assert.ok(!JSON.stringify(payload).includes(TOKEN));
});

test("splitMessage cuts a line longer than the limit", () => {
  const chunks = splitMessage(`a\n${"z".repeat(9000)}\nb`, 4000);
  assert.ok(chunks.every((c) => c.length <= 4000));
  assert.equal(chunks.join("\n").replace(/\n/g, ""), `a${"z".repeat(9000)}b`);
});

test("telegram send substitutes the token only in the URL passed to fetch", async () => {
  const notifier = telegram({ chatId: CHAT });
  const payload = notifier.payload(makeReport({ items: 300 }));
  const { fetch, calls } = fakeFetch();
  const result = await notifier.send(payload, { fetch, env: configuredEnv() });
  assert.equal(calls.length, payload.length);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
    assert.equal(call.init.method, "POST");
    assert.ok(!call.init.body.includes(TOKEN));
    assert.ok(!JSON.stringify(call.init.headers).includes(TOKEN));
    assert.deepEqual(JSON.parse(call.init.body), payload[i].body);
  }
  assert.ok(!JSON.stringify(result).includes(TOKEN));
  // The payload was not mutated by the substitution.
  assert.ok(payload.every((r) => r.path === MESSAGE_PATH));
});

test("telegram check names the missing token and chat id; blank counts as missing", () => {
  assert.deepEqual(telegram({ chatId: null }).check({}), { ok: false, missing: [ENV.TELEGRAM_TOKEN, ENV.TELEGRAM_CHAT_ID] });
  assert.deepEqual(telegram({ chatId: "  " }).check({ [ENV.TELEGRAM_TOKEN]: "   " }), {
    ok: false,
    missing: ["NIGHTSHIFT_TELEGRAM_TOKEN", "config:telegram.chatId"],
  });
  assert.deepEqual(telegram({ chatId: CHAT }).check(configuredEnv()), { ok: true, missing: [] });
});

// ---- deliver ---------------------------------------------------------------------------------

test("missing env gives skipped and no fetch call", async () => {
  const { fetch, calls } = fakeFetch();
  const [result] = await deliver(makeReport(), [telegram({ chatId: CHAT })], { env: {}, fetch, now: NOW });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /NIGHTSHIFT_TELEGRAM_TOKEN/);
  assert.match(result.payloadHash, /^[0-9a-f]{64}$/);
  assert.equal(calls.length, 0);
});

test("missing chat id in config gives skipped even with a token", async () => {
  const { fetch, calls } = fakeFetch();
  const [result] = await deliver(makeReport(), [telegram({ chatId: null })], { env: configuredEnv(), fetch, now: NOW });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /config:telegram\.chatId/);
  assert.equal(calls.length, 0);
});

test("a fetch error holding the token gives failed with the token redacted", async () => {
  const { fetch, calls } = fakeFetch({ throwWith: `request to https://api.telegram.org/bot${TOKEN}/sendMessage failed` });
  const [result] = await deliver(makeReport(), [telegram({ chatId: CHAT })], { env: configuredEnv(), fetch, now: NOW });
  assert.equal(calls.length, 1);
  assert.equal(result.status, "failed");
  assert.ok(!result.reason.includes(TOKEN));
  assert.match(result.reason, /\[redacted\]/);
});

test("a non-2xx response gives failed", async () => {
  const { fetch } = fakeFetch({ status: 401 });
  const [result] = await deliver(makeReport(), [telegram({ chatId: CHAT })], { env: configuredEnv(), fetch, now: NOW });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /401/);
  assert.ok(!result.reason.includes(TOKEN));
});

test("a notifier returning a non-2xx status is failed", async () => {
  const notifier = { ...failingNotifier("status"), send: async () => ({ status: 500 }) };
  const [result] = await deliver(makeReport(), [notifier], { env: {}, now: NOW });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /500/);
});

test("one failing notifier does not stop another", async () => {
  const { fetch, calls } = fakeFetch();
  const results = await deliver(makeReport(), [failingNotifier(), telegram({ chatId: CHAT })], { env: configuredEnv(), fetch, now: NOW });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [["broken", "failed"], ["telegram", "sent"]]);
  assert.ok(!results[0].reason.includes(TOKEN));
  assert.equal(calls.length, 1);
});

test("the journal prevents a second send of the same report", async () => {
  const journal = path.join(tempDir(), "deep", "deliveries.jsonl");
  const report = makeReport();
  const { fetch, calls } = fakeFetch();
  const options = { env: configuredEnv(), fetch, now: NOW, journal };
  const [first] = await deliver(report, [telegram({ chatId: CHAT })], options);
  const [second] = await deliver(report, [telegram({ chatId: CHAT })], options);
  assert.equal(first.status, "sent");
  assert.equal(second.status, "skipped");
  assert.match(second.reason, /already sent/);
  assert.equal(calls.length, 1);
  assert.ok(!fs.readFileSync(journal, "utf8").includes(TOKEN));
  // A different report is a different id and is sent.
  const [third] = await deliver(makeReport({ items: 1 }), [telegram({ chatId: CHAT })], options);
  assert.equal(third.status, "sent");
  assert.equal(calls.length, 2);
});

function reportWithDecision(decision, generatedAt) {
  const report = makeReport();
  report.generatedAt = generatedAt;
  report.sections.ran.push({ runId: "run-0", chore: "fake", title: null, text: `decision ${decision}; candidate (none picked)`, evidence: null });
  return report;
}

test("the report id ignores generatedAt, so a rebuilt report of the same night is not sent twice", async () => {
  const early = reportWithDecision("accept", "2026-12-18T07:00:00.000Z");
  const late = reportWithDecision("accept", "2026-12-18T09:30:00.000Z");
  assert.notEqual(early.generatedAt, late.generatedAt);
  assert.equal(reportIdOf(early), reportIdOf(late));

  const journal = path.join(tempDir(), "deliveries.jsonl");
  const { fetch, calls } = fakeFetch();
  const options = { env: configuredEnv(), fetch, now: NOW, journal };
  const [first] = await deliver(early, [telegram({ chatId: CHAT })], options);
  const [second] = await deliver(late, [telegram({ chatId: CHAT })], options);
  assert.equal(first.status, "sent");
  assert.equal(second.status, "skipped");
  assert.match(second.reason, /already sent/);
  assert.equal(calls.length, 1);
});

test("changing one decision changes the report id", () => {
  const accepted = reportWithDecision("accept", "2026-12-18T07:00:00.000Z");
  const rejected = reportWithDecision("reject", "2026-12-18T07:00:00.000Z");
  assert.notEqual(reportIdOf(accepted), reportIdOf(rejected));
});

// ---- dry-run ---------------------------------------------------------------------------------

test("dry-run writes exactly the payload and the text, with zero fetch calls", async () => {
  const outDir = path.join(tempDir(), "out", "morning");
  const report = makeReport({ items: 3 });
  const inner = telegram({ chatId: null });
  const sink = dryRun(inner, { outDir });
  assert.deepEqual(sink.check({}), { ok: true, missing: [] });
  const { fetch, calls } = fakeFetch();
  const [result] = await deliver(report, [sink], { env: {}, fetch, now: NOW });
  assert.equal(result.status, "sent");
  assert.equal(calls.length, 0);

  const id = reportIdOf(report);
  const written = JSON.parse(fs.readFileSync(path.join(outDir, `${id}.telegram.json`), "utf8"));
  assert.deepEqual(written.payload, inner.payload(report));
  assert.equal(written.notifier, "telegram");
  assert.equal(written.at, NOW());
  assert.equal(fs.readFileSync(path.join(outDir, `${id}.telegram.txt`), "utf8"), renderPlainText(report));
});

// ---- registry --------------------------------------------------------------------------------

test("registry registers, gets and lists, and refuses duplicates and malformed notifiers", () => {
  const registry = createRegistry();
  const t = registry.register(telegram({ chatId: CHAT }));
  registry.register(failingNotifier());
  assert.equal(registry.get("telegram"), t);
  assert.equal(registry.get("nope"), undefined);
  assert.deepEqual(registry.list().map((n) => n.name), ["telegram", "broken"]);
  assert.throws(() => registry.register(telegram()), /already registered/);
  assert.throws(() => registry.register({ name: "half", check() {} }), /payload/);
});

// ---- config and env file ---------------------------------------------------------------------

test("loadReportConfig reads identifiers and gives null for missing ones", () => {
  const dir = tempDir();
  const file = path.join(dir, "report.json");
  fs.writeFileSync(file, JSON.stringify({ telegram: { chatId: null }, slack: { channelId: CHAT } }));
  assert.deepEqual(loadReportConfig(file), { telegram: { chatId: null }, slack: { channelId: CHAT }, discord: { channelId: null } });
  assert.deepEqual(loadReportConfig(path.join(dir, "missing.json")), {
    telegram: { chatId: null },
    slack: { channelId: null },
    discord: { channelId: null },
  });
});

test("loadEnvFile: comments, quotes, no override, empty values unset", () => {
  const file = path.join(tempDir(), ".env.local");
  fs.writeFileSync(
    file,
    [
      "# a comment",
      "",
      "  # indented comment",
      `NIGHTSHIFT_TELEGRAM_TOKEN="${TOKEN}"`,
      "SINGLE='one two'",
      "PLAIN=a=b # not a comment",
      "EMPTY=",
      "BLANK=   ",
      "KEEP=from-file",
      "REF=$KEEP",
      "not a line",
    ].join("\r\n"),
  );
  const base = { KEEP: "from-base", EMPTY_BASE: "" };
  const env = loadEnvFile(file, base);
  assert.notEqual(env, base);
  assert.deepEqual(base, { KEEP: "from-base", EMPTY_BASE: "" }, "the base env is not mutated");
  assert.equal(env.NIGHTSHIFT_TELEGRAM_TOKEN, TOKEN);
  assert.equal(env.SINGLE, "one two");
  assert.equal(env.PLAIN, "a=b # not a comment");
  assert.equal(env.KEEP, "from-base");
  assert.equal(env.REF, "$KEEP");
  assert.equal(env.EMPTY, undefined);
  assert.equal(env.BLANK, undefined);
  // An empty value counts as unset for a notifier.
  assert.equal(telegram({ chatId: CHAT }).check(loadEnvFile(file, { [ENV.TELEGRAM_TOKEN]: "" })).ok, true);
  assert.equal(telegram({ chatId: CHAT }).check({ ...env, [ENV.TELEGRAM_TOKEN]: " " }).ok, false);
});

test("loadEnvFile treats a missing file as empty", () => {
  const env = loadEnvFile(path.join(tempDir(), "absent.env"), { A: "1" });
  assert.deepEqual(env, { A: "1" });
});

// ---- CLI -------------------------------------------------------------------------------------

test("cli report with no env prints the report and writes dry-run files", async () => {
  const repo = tempDir("ns-notify-cli-");
  const runs = path.join(repo, "runs");
  const runId = "20261217220000-fake";
  fs.mkdirSync(path.join(runs, runId), { recursive: true });
  fs.writeFileSync(
    path.join(runs, runId, "state.json"),
    JSON.stringify({ runId, chore: "fake-chore", status: "running", createdAt: "2026-12-17T22:00:00.000Z", resumes: 0, steps: {} }),
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NIGHTSHIFT_")));
  const result = await run(process.execPath, [CLI, "report", "--repo", repo, "--runs", runs], { cwd: repo, env });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^# /);
  assert.match(result.stdout, /## Needs a human/);
  assert.match(result.stdout, new RegExp(runId));
  assert.match(result.stdout, /deliver dry-run\.telegram: ok /);

  const files = fs.readdirSync(path.join(runs, "morning"));
  const json = files.find((f) => f.endsWith(".telegram.json"));
  const txt = files.find((f) => f.endsWith(".telegram.txt"));
  assert.ok(json && txt, `dry-run files written: ${files.join(", ")}`);
  const written = JSON.parse(fs.readFileSync(path.join(runs, "morning", json), "utf8"));
  assert.ok(Array.isArray(written.payload) && written.payload.length >= 1);
  assert.equal(written.payload[0].path, "/bot<token>/sendMessage");
  assert.match(fs.readFileSync(path.join(runs, "morning", txt), "utf8"), new RegExp(runId));
});

test("cli report --to telegram without credentials names the missing settings and exits 0", async () => {
  const repo = tempDir("ns-notify-cli-");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NIGHTSHIFT_")));
  const result = await run(process.execPath, [CLI, "report", "--repo", repo, "--to", "telegram"], { cwd: repo, env });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /not configured, missing NIGHTSHIFT_TELEGRAM_TOKEN/);
});
