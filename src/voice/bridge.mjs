// Node side of the voice layer (voice/protocol.md): spawns the Python sidecar, sends it the briefing
// and answers its follow-up question. The briefing comes from voice/briefing.py and the answer from
// voice/answers.py, both from the report file; this module adds no content of its own.
//
// node src/voice/bridge.mjs --report <file> [--no-listen] [--wav <file>] [--null-sink]
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reportIdOf } from "../../ops/report/notify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const USAGE = "usage: node src/voice/bridge.mjs --report <file> [--no-listen] [--wav <file>] [--null-sink]";

// Silence from the sidecar for this long means done is not coming. A full briefing is spoken
// between two events, so this is well over a minute.
const DONE_TIMEOUT_MS = 180_000;
const BRIEFING_TIMEOUT_MS = 30_000;
// Under the sidecar's own 10 s wait for an answer.
const ANSWER_RUN_MS = 8_000;
// How long a finished sidecar may take to leave after its stdin closes.
const EXIT_GRACE_MS = 5_000;
// Event fields safe to log: never the text of a question, briefing or answer.
const LOGGED_FIELDS = ["id", "where", "fallback", "kind", "trigger", "tts", "input", "output", "reason", "message"];
const SIGNALS = ["SIGINT", "SIGTERM"];

export function defaultPython(env = process.env, platform = process.platform) {
  if (env.VOICE_PYTHON) return env.VOICE_PYTHON;
  const parts = platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  return path.join(ROOT, "voice", ".venv", ...parts);
}

const oneLine = (value) => String(value).replace(/\s+/g, " ").trim().slice(0, 200);

// Runs one of the Python text tools and returns its stdout; throws with its own message otherwise.
function runTool(session, args, timeout) {
  const result = session.spawnSync(session.python, args, { cwd: ROOT, encoding: "utf8", timeout });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr || `exit ${result.status}`;
    throw new Error(`${args[1]} failed: ${oneLine(detail)}`);
  }
  return String(result.stdout);
}

function readReportId(file) {
  const report = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  return reportIdOf(report);
}

class Exchange {
  constructor(session, child, settle) {
    this.session = session;
    this.child = child;
    this.settle = settle;
    this.summary = { events: [], degraded: [], questions: [], answers: [] };
    this.buffer = "";
    this.finished = false;
    this.timer = null;
    this.graceTimer = null;
    this.onExit = () => this.kill();
    this.onSignal = (signal) => {
      this.kill();
      this.fail(new Error(`interrupted by ${signal} before done`));
    };
  }

  log(line) {
    this.session.stderr.write(`${line}\n`);
  }

  start() {
    const { proc } = this.session;
    proc.on("exit", this.onExit);
    for (const signal of SIGNALS) proc.on(signal, this.onSignal);
    this.child.on("error", (error) => this.fail(new Error(`the sidecar could not run: ${oneLine(error.message)}`)));
    this.child.on("close", (code, signal) => this.closed(code, signal));
    this.child.stdin.on("error", (error) => this.log(`voice stdin error: ${oneLine(error.message)}`));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.read(chunk));
    this.watch();
  }

  // Restarted by every event, so only a silent sidecar runs out of time.
  watch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.kill();
      this.fail(new Error(`no done from the sidecar: nothing heard for ${this.session.answerTimeoutMs} ms`));
    }, this.session.answerTimeoutMs);
  }

  read(chunk) {
    const lines = (this.buffer + chunk).split("\n");
    this.buffer = lines.pop();
    for (const line of lines) this.line(line.trim());
  }

  line(text) {
    if (!text || this.finished) return;
    let event = null;
    try {
      event = JSON.parse(text);
    } catch {
      // handled below with every other line that is not an event
    }
    if (typeof event?.ev !== "string") {
      this.log(`voice ignored non-event line: ${oneLine(text)}`);
      return;
    }
    this.handle(event);
  }

  handle(event) {
    const fields = LOGGED_FIELDS.filter((key) => event[key] !== undefined && event[key] !== null)
      .map((key) => `${key}=${oneLine(event[key])}`);
    this.log(["voice", oneLine(event.ev), ...fields].join(" "));
    this.summary.events.push(event);
    this.watch();
    if (event.ev === "ready") this.brief();
    else if (event.ev === "question") this.answer(event);
    else if (event.ev === "degraded") this.degraded(event);
    else if (event.ev === "done" && event.id === this.session.id) this.done();
  }

  send(command) {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  // The sidecar says ready again after losing its microphone; the briefing goes out once.
  brief() {
    if (this.briefed) return;
    this.briefed = true;
    const { id, text, listen } = this.session;
    this.send({ cmd: "briefing", id, text, listen });
  }

  answer(event) {
    const question = String(event.text ?? "");
    this.summary.questions.push(question);
    const { reportFile } = this.session;
    try {
      // --question=... so that a transcript starting with "-" is not read as an option.
      const out = runTool(this.session, ["-m", "voice.answers", "--report", reportFile, `--question=${question}`], ANSWER_RUN_MS);
      const { answer } = JSON.parse(out);
      if (typeof answer !== "string") throw new Error("voice.answers gave no answer");
      this.send({ cmd: "answer", id: event.id, text: answer });
      this.summary.answers.push(answer);
    } catch (error) {
      // Nothing is sent: the sidecar then says it does not have the answer.
      this.log(`voice answer failed: ${oneLine(error.message)}`);
    }
  }

  degraded(event) {
    this.summary.degraded.push(event);
    this.session.stdout.write(
      `voice degraded: ${oneLine(event.where)}: ${oneLine(event.reason)} (fallback: ${oneLine(event.fallback)})\n`,
    );
  }

  done() {
    this.finished = true;
    clearTimeout(this.timer);
    this.child.stdin.end();
    this.graceTimer = setTimeout(() => this.kill(), EXIT_GRACE_MS);
    this.graceTimer.unref();
    this.settle.resolve(this.summary);
  }

  closed(code, signal) {
    if (this.buffer) this.line(this.buffer.trim());
    this.buffer = "";
    this.fail(new Error(`the sidecar exited before done (${signal ?? `code ${code}`})`));
    this.release();
  }

  fail(error) {
    clearTimeout(this.timer);
    if (this.finished) return;
    this.finished = true;
    this.settle.reject(error);
  }

  kill() {
    this.child.kill();
  }

  // Only once the child is gone: until then exit and signals must still kill it.
  release() {
    clearTimeout(this.graceTimer);
    const { proc } = this.session;
    proc.removeListener("exit", this.onExit);
    for (const signal of SIGNALS) proc.removeListener(signal, this.onSignal);
  }
}

/**
 * One briefing and at most one follow-up question. Resolves with {events, degraded, questions,
 * answers} on done; rejects if the report cannot be briefed, the sidecar dies first or it goes silent.
 * wav makes the sidecar read that file instead of the microphone; nullSink makes it play nothing.
 */
export async function runVoice({
  reportFile,
  python = defaultPython(),
  spawn = childProcess.spawn,
  spawnSync = childProcess.spawnSync,
  stdout = process.stdout,
  stderr = process.stderr,
  answerTimeoutMs = DONE_TIMEOUT_MS,
  listen = true,
  wav = null,
  nullSink = false,
  proc = process,
} = {}) {
  if (!reportFile) throw new Error("a report file is required");
  const session = { reportFile: path.resolve(reportFile), python, spawnSync, stdout, stderr, answerTimeoutMs, listen, proc };
  session.text = runTool(session, ["-m", "voice.briefing", "--in", session.reportFile], BRIEFING_TIMEOUT_MS).trim();
  session.id = readReportId(session.reportFile);

  const args = ["-u", "-m", "voice.main", ...(listen ? [] : ["--no-listen"])];
  // Resolved here because the sidecar runs from the repository root.
  if (wav) args.push("--wav", path.resolve(wav));
  if (nullSink) args.push("--null-sink");
  const child = spawn(python, args, { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    const exchange = new Exchange(session, child, { resolve, reject });
    exchange.start();
  });
}

export function parseArgs(argv) {
  const options = { reportFile: null, listen: true, wav: null, nullSink: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--no-listen") options.listen = false;
    else if (argv[i] === "--null-sink") options.nullSink = true;
    else if (argv[i] === "--wav" && argv[i + 1]) options.wav = argv[(i += 1)];
    else if (argv[i] === "--report" && argv[i + 1]) options.reportFile = argv[(i += 1)];
    else return null;
  }
  return options.reportFile ? options : null;
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const a = fs.realpathSync(entry);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

// exitCode rather than exit(), so a sidecar that is still closing its audio is not cut off.
async function main(argv) {
  const options = parseArgs(argv);
  if (!options) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    await runVoice(options);
  } catch (error) {
    console.error(`voice failed: ${oneLine(error.message)}`);
    process.exitCode = 1;
  }
}

if (invokedDirectly()) await main(process.argv.slice(2));
