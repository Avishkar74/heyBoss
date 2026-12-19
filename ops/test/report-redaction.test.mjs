// Redaction at the report boundary: run records written without redaction must not leak through any
// output of `report`. Every token here is fake and assembled at run time; nothing reaches the network.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportCommand } from "../cli.mjs";
import { buildMorningReport } from "../report/morning.mjs";
import { ENV, redactReport, reportIdOf } from "../report/notify.mjs";

const NOW = () => "2026-12-18T07:00:00.000Z";
const T0 = "2026-12-17T22:00:00.000Z";
const CHAT = "x".repeat(6);

const TELEGRAM_SHAPED = ["1".repeat(9), "A".repeat(35)].join(":");
const BEARER_VALUE = `${"q7".repeat(12)}`;
const BEARER = ["Authorization:", "Bearer", BEARER_VALUE].join(" ");
const SLACK_SHAPED = ["xoxb", "2".repeat(12), "b".repeat(12)].join("-");
// No token shape: only the injected env can identify it. The characters make its encoded forms differ.
const ENV_SECRET = ["plain", 'va"lue', "/only", "env knows"].join("+");
const ENVIRONMENT = { [ENV.TELEGRAM_TOKEN]: ENV_SECRET };

const LEAKS = [
  TELEGRAM_SHAPED,
  BEARER_VALUE,
  SLACK_SHAPED,
  ENV_SECRET,
  encodeURIComponent(ENV_SECRET),
  JSON.stringify(ENV_SECRET).slice(1, -1),
];
const ALL = `${TELEGRAM_SHAPED} | ${BEARER} | ${SLACK_SHAPED} | ${ENV_SECRET}`;

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-report-redaction-"));
  temps.push(dir);
  return dir;
}

// Writes the files directly, as a record that predates redaction would look.
function writeLeakyRuns(runsDir) {
  const write = (name, file, text) => {
    fs.mkdirSync(path.join(runsDir, name), { recursive: true });
    fs.writeFileSync(path.join(runsDir, name, file), text);
  };
  write(
    "run-1",
    "state.json",
    JSON.stringify({
      runId: "run-1",
      chore: "fake-chore",
      status: "done",
      createdAt: T0,
      steps: {
        triage: { status: "done", result: { pick: { title: `title ${ALL}` } } },
        build: { status: "failed", attempts: 1, error: `build said ${ALL}` },
        attest: { status: "done", result: { decision: "reject", reason: `reason ${ALL}` } },
      },
    }),
  );
  write("session-1", "state.json", JSON.stringify({ runId: "session-1", chore: "schedule", status: "done", createdAt: T0, finishedAt: T0, steps: {} }));
  const entry = { runId: "run-1", decision: `other ${ALL}`, triageDecidedBy: "model", triageModel: ALL, seq: 0 };
  fs.writeFileSync(path.join(runsDir, "attestations.jsonl"), `${JSON.stringify(entry)}\n`);
}

function command(flags) {
  const repo = tempDir();
  const runsDir = path.join(repo, "runs");
  writeLeakyRuns(runsDir);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, json: async () => ({ ok: true, result: { message_id: calls.length } }) };
  };
  const lines = [];
  const deps = { env: ENVIRONMENT, config: { telegram: { chatId: CHAT } }, fetch, now: NOW, log: (line) => lines.push(line) };
  return { repo, runsDir, calls, lines, run: () => reportCommand({ flags, repo, runsDir }, deps) };
}

async function captureStdout(action) {
  const original = process.stdout.write;
  let text = "";
  // Only the report's own markdown is captured; the test runner's binary messages pass through.
  process.stdout.write = function (chunk, ...rest) {
    if (typeof chunk !== "string") return original.call(this, chunk, ...rest);
    text += chunk;
    return true;
  };
  try {
    return { result: await action(), text };
  } finally {
    process.stdout.write = original;
  }
}

function assertNoLeak(text, where) {
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `${where} contains a secret (${leak.slice(0, 4)}...)`);
}

const filesUnder = (dir) => fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8"));

test("the fixture really leaks without the report boundary", () => {
  const runsDir = path.join(tempDir(), "runs");
  writeLeakyRuns(runsDir);
  const report = buildMorningReport({ runsDir, attestationsFile: path.join(runsDir, "attestations.jsonl"), now: NOW });
  const text = JSON.stringify(report);
  for (const leak of [TELEGRAM_SHAPED, BEARER_VALUE, SLACK_SHAPED]) assert.ok(text.includes(leak));
  assert.ok(text.includes(JSON.stringify(ENV_SECRET).slice(1, -1)));
});

test("report --json, the dry-run markdown and files hold no secret, and session fields survive", async () => {
  const json = path.join(tempDir(), "report.json");
  const { run, runsDir, lines } = command({ json });
  const { result, text } = await captureStdout(run);
  assert.equal(result, 0);

  const written = fs.readFileSync(json, "utf8");
  assert.match(text, /\[redacted/);
  assert.match(written, /\[redacted/);
  assertNoLeak(text, "the markdown");
  assertNoLeak(written, "the --json file");
  assertNoLeak(lines.join("\n"), "the delivery lines");
  for (const file of filesUnder(path.join(runsDir, "morning"))) assertNoLeak(file, "a file under runs/morning");

  const report = JSON.parse(written);
  assert.equal(report.sessions.length, 1);
  assert.equal(report.sessions[0].sessionId, "session-1");
});

test("the payload handed to the Telegram notifier holds no secret", async () => {
  const { run, runsDir, calls, lines } = command({ to: "telegram" });
  const { result, text } = await captureStdout(run);
  assert.equal(result, 0);
  assert.ok(calls.length > 0);

  const sent = calls.map((call) => JSON.parse(call.init.body).text).join("\n");
  assert.match(sent, /\[redacted/);
  assert.match(sent, /^Nothing was kept: /);
  assertNoLeak(sent, "the Telegram payload");
  assertNoLeak(calls.map((call) => call.init.body).join("\n"), "the request bodies");
  assertNoLeak(text, "the markdown");
  assertNoLeak(lines.join("\n"), "the delivery lines");
  for (const file of filesUnder(path.join(runsDir, "morning"))) assertNoLeak(file, "the journal");
});

test("a clean report is unchanged and keeps its id", () => {
  const runsDir = path.join(tempDir(), "runs");
  fs.mkdirSync(path.join(runsDir, "session-1"), { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, "session-1", "state.json"),
    JSON.stringify({ runId: "session-1", chore: "schedule", status: "done", createdAt: T0, finishedAt: T0, steps: {} }),
  );
  const report = buildMorningReport({ runsDir, now: NOW });
  const redacted = redactReport(report, { env: ENVIRONMENT });
  assert.notEqual(redacted, report);
  assert.equal(JSON.stringify(redacted), JSON.stringify(report));
  assert.equal(reportIdOf(redacted), reportIdOf(report));
});

test("redactReport copies deeply, leaves keys and non-strings alone, and never throws", () => {
  const input = { sessionId: "session-1", sessions: [{ note: [ALL] }], count: 3, on: true, none: null, [SLACK_SHAPED]: "kept key" };
  input.self = input;
  input.list = [input];
  const out = redactReport(input, { env: ENVIRONMENT });
  assert.equal(out.sessionId, "session-1");
  assert.equal(out.self, "[circular]");
  assert.deepEqual(out.list, ["[circular]"]);
  assert.deepEqual([out.count, out.on, out.none, out[SLACK_SHAPED]], [3, true, null, "kept key"]);
  assertNoLeak(JSON.stringify(out.sessions), "nested arrays");
  assert.equal(input.sessions[0].note[0], ALL, "the input is not modified");

  const hostile = {
    get broken() {
      throw new Error("no");
    },
  };
  assert.deepEqual(redactReport(hostile, { env: {} }), { broken: "[unredactable]" });
});
