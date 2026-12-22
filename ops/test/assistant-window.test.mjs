// The assistant after its overnight window has rolled over. Fixtures live in a temp dir and every time is injected.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assistantCommand } from "../cli.mjs";
import { appendAttestation } from "../harness/attest.mjs";
import { MAX_ANSWER, answerQuestion } from "../assistant/answers.mjs";
import { MAX_REPLY, askModel, checkGrounding } from "../assistant/model-answer.mjs";
import { buildMorningReport, buildRecentReport, renderPlainText } from "../report/morning.mjs";
import { ENV } from "../report/notify.mjs";

const QUESTIONS = ["status", "why", "is the chain verified", "what needs a human", "what went wrong", "what was rejected", "what changed"];
const NOTE_START = "Showing the most recent ";
const QUIET = "; nothing ran in the last overnight window.";
const NOW = "2026-12-20T13:00:00.000Z";
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ns-window-"));
  temps.push(root);
  const runsDir = path.join(root, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  return { root, runsDir, chain: path.join(runsDir, "attestations.jsonl") };
}

function writeDir(ws, name, state, events = []) {
  const dir = path.join(ws.runsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  if (events.length) fs.writeFileSync(path.join(dir, "log.ndjson"), events.map((e) => JSON.stringify(e)).join("\n"));
}

function makeRun(ws, runId, createdAt) {
  const decision = "reject";
  const reason = "tests got worse";
  const entry = appendAttestation(
    ws.chain,
    { runId, chore: "fake-chore", candidate: { id: "c1", key: "k1", family: "f", title: "Bump" }, commit: "c".repeat(40), branch: null, gate: { pass: false, digest: "0".repeat(64), stages: [] }, decision, reason },
    () => createdAt,
  );
  const steps = { attest: { status: "done", result: { ...entry, decision } } };
  writeDir(ws, runId, { runId, chore: "fake-chore", status: "done", createdAt, steps, summary: { decision, reason } });
}

function makeSession(ws, sessionId, started, ended) {
  writeDir(ws, sessionId, { runId: sessionId, chore: "schedule", status: "done", createdAt: started, steps: {} }, [
    { ts: ended, event: "session_end", endedAt: ended },
  ]);
}

const recent = (ws, since) => buildRecentReport({ runsDir: ws.runsDir, attestationsFile: ws.chain, since, now: () => NOW });

function night() {
  const ws = workspace();
  makeRun(ws, "old-c1", "2026-12-10T22:00:00.000Z");
  makeSession(ws, "s1", "2026-12-19T22:00:00.000Z", "2026-12-19T23:30:00.000Z");
  makeRun(ws, "s1-c1", "2026-12-19T22:00:00.000Z");
  makeRun(ws, "s1-c2", "2026-12-19T23:30:00.000Z");
  return ws;
}

test("a window with runs has no note and answers as before", () => {
  const ws = night();
  const since = "2026-12-19T18:00:00.000Z";
  const plain = buildMorningReport({ runsDir: ws.runsDir, attestationsFile: ws.chain, since, now: () => NOW });
  const report = recent(ws, since);
  assert.deepEqual(report, plain);
  for (const question of QUESTIONS) assert.equal(answerQuestion(question, report), answerQuestion(question, plain));
});

test("an empty window answers from the latest completed session and says so last", () => {
  const report = recent(night(), NOW);
  const note = `${NOTE_START}session, s1, 2026-12-19 22:00 to 2026-12-19 23:30 UTC${QUIET}`;
  assert.equal(report.note, note);
  assert.equal(report.counts.runs, 2);
  for (const question of QUESTIONS) {
    const answer = answerQuestion(question, report);
    assert.ok(answer.endsWith(`\n\n${note}`), question);
    assert.equal(answer.indexOf(note), answer.lastIndexOf(note), question);
    assert.ok(!/nothing ran in the last overnight window/i.test(answer.split("\n")[0]), question);
    assert.doesNotMatch(answer, /no runs recorded|Nothing ran in this window/);
    if (question !== "status") assert.ok(answer.length <= MAX_ANSWER, question);
  }
  assert.match(answerQuestion("what was rejected", report), /^2 rejected/);
  const plain = renderPlainText(report);
  assert.ok(plain.endsWith(`\n\n${note}`));
  assert.ok(!/^nothing ran/i.test(plain));
  assert.equal(plain.indexOf(note), plain.lastIndexOf(note));
});

test("a long answer keeps the whole note within the cap", () => {
  const report = recent(night(), NOW);
  report.sections.wentWrong = Array.from({ length: 60 }, (_, i) => ({ chore: "lint", text: `step ${i} ${"word ".repeat(10)}` }));
  const answer = answerQuestion("what went wrong", report);
  assert.ok(answer.endsWith(`\n\n${report.note}`));
  assert.ok(answer.length <= MAX_ANSWER);
  assert.match(answer.slice(0, -report.note.length - 2), /And \d+ more\.$/);
});

test("with no session the latest attested run is used", () => {
  const ws = workspace();
  makeRun(ws, "r1", "2026-12-18T21:00:00.000Z");
  makeRun(ws, "r2", "2026-12-19T02:15:00.000Z");
  const report = recent(ws, NOW);
  assert.equal(report.note, `${NOTE_START}run, r2, at 2026-12-19 02:15 UTC${QUIET}`);
  assert.equal(report.counts.runs, 1);
  assert.ok(answerQuestion("why", report).endsWith(`\n\n${report.note}`));
});

test("with no runs anywhere nothing changes", () => {
  const report = recent(workspace(), NOW);
  assert.equal(report.note, undefined);
  assert.equal(answerQuestion("what was rejected", report).startsWith("There were no runs recorded. Nothing was rejected."), true);
  assert.match(renderPlainText(report), /^Nothing ran in this window\./);
});

test("the model gets the note last, and its reply closes with it inside the reply cap", async () => {
  const report = recent(night(), NOW);
  const reportText = renderPlainText(report);
  assert.ok(reportText.endsWith(`\n\n${report.note}`));
  let prompt;
  const ask = async (reply) => {
    const fetch = async (_url, init) => {
      prompt = JSON.parse(init.body).contents[0].parts[0].text;
      return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: reply }] }, finishReason: "STOP" }] }) };
    };
    return askModel({ question: "and?", reportText, env: { GEMINI_API_KEY: "k", GEMINI_MODEL: "m" }, fetch });
  };
  for (const reply of ["Nothing was kept.", `${report.note} Nothing was kept.`, `Nothing was kept on 2026-12-19. ${"Nothing was kept. ".repeat(36)}`.trim()]) {
    const { text } = await ask(reply);
    assert.ok(prompt.includes(`\n\n${report.note}\n\nQUESTION:`));
    assert.ok(text.startsWith("Nothing was kept"), text);
    assert.ok(text.endsWith(`\n\n${report.note}`), text);
    assert.ok(text.length <= MAX_REPLY);
    assert.equal(text.indexOf(report.note), text.lastIndexOf(report.note));
    assert.deepEqual(checkGrounding(text, reportText), { ok: true });
  }
  assert.equal(checkGrounding((await ask("word ".repeat(200))).text, reportText).reason, "length");
});

test("at 18:30 the day after a night the phone still sees that night", async () => {
  const ws = workspace();
  // Local times, so the window boundary falls the same way in every time zone.
  const ran = new Date(2026, 11, 19, 23, 0).toISOString();
  makeRun(ws, "r1", ran);
  const chat = "5".repeat(8);
  const sends = [];
  let prompt = "";
  const fetch = async (url, init) => {
    if (String(url).includes(":generateContent")) {
      prompt = JSON.parse(init.body).contents[0].parts[0].text;
      return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "1 change was rejected." }] }, finishReason: "STOP" }] }) };
    }
    if (new URL(url).pathname.endsWith("/getUpdates")) {
      const message = { message_id: 1, chat: { id: Number(chat), type: "private" }, from: { id: Number(chat) }, text: "what was rejected" };
      return { status: 200, json: async () => ({ ok: true, result: [{ update_id: 1, message }] }) };
    }
    sends.push(JSON.parse(init.body).text);
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 2 } }) };
  };
  const code = await assistantCommand(
    { flags: { once: true }, repo: ws.root, runsDir: ws.runsDir },
    {
      env: { [ENV.TELEGRAM_TOKEN]: "123456:fake", GEMINI_API_KEY: "k", GEMINI_MODEL: "m" },
      config: { telegram: { chatId: chat } },
      fetch,
      now: () => new Date(2026, 11, 20, 18, 30).toISOString(),
      log: () => {},
      run: async () => ({ code: 1, stdout: "" }),
    },
  );
  assert.equal(code, 0);
  assert.match(prompt, /^What was rejected: 1 rejected/m, "the model is given that night's facts");
  assert.ok(sends[0].startsWith("1 change was rejected."), sends[0]);
  assert.ok(sends[0].endsWith(`\n\n${NOTE_START}run, r1, at ${ran.slice(0, 16).replace("T", " ")} UTC${QUIET}`), sends[0]);
  const journal = fs.readFileSync(path.join(ws.runsDir, "assistant", "journal.jsonl"), "utf8");
  assert.doesNotMatch(journal, /Nothing ran|rejected\?|most recent/);
});
