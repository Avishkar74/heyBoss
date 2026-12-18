// The voice bridge with a fake sidecar: no Python, no audio, no models.
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

const BRIDGE = path.join(__dirname, "..", "src", "voice", "bridge.mjs");
const load = () => import("../src/voice/bridge.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-bridge-"));
const reportFile = path.join(dir, "report.json");
fs.writeFileSync(reportFile, JSON.stringify({ headline: "SECRET-REPORT-LINE" }));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = 0;
  child.kill = () => {
    child.killed += 1;
  };
  child.sent = "";
  child.stdin.on("data", (chunk) => {
    child.sent += chunk;
  });
  return child;
}

const sink = () => {
  const out = { text: "", write: (chunk) => (out.text += chunk) };
  return out;
};

const tools = (command, args) =>
  args[1] === "voice.briefing"
    ? { status: 0, stdout: "Good morning.\n", stderr: "" }
    : { status: 0, stdout: '{"answer": "One run was rejected."}\n', stderr: "" };

async function start(options = {}) {
  const { runVoice } = await load();
  const child = fakeChild();
  const stdout = sink();
  const stderr = sink();
  const proc = new EventEmitter();
  const spawned = [];
  const ran = [];
  const result = runVoice({
    reportFile,
    python: "py",
    spawn: (command, args) => {
      spawned.push([command, ...args]);
      return child;
    },
    spawnSync: (command, args) => {
      ran.push(args);
      return tools(command, args);
    },
    stdout,
    stderr,
    proc,
    ...options,
  });
  result.catch(() => {}); // each test asserts on it
  await settle();
  const emit = async (text) => {
    child.stdout.write(text);
    await settle();
  };
  const event = (value) => emit(`${JSON.stringify(value)}\n`);
  const commands = () => child.sent.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { child, stdout, stderr, proc, spawned, ran, result, emit, event, commands };
}

test("a full exchange: split lines, briefing on ready, answer on question, resolve on done", async () => {
  const { reportIdOf } = await import("../ops/report/notify.mjs");
  const id = reportIdOf({ headline: "SECRET-REPORT-LINE" });
  const run = await start();
  assert.deepStrictEqual(run.spawned, [["py", "-u", "-m", "voice.main"]]);

  await run.emit('{"ev":"rea');
  assert.deepStrictEqual(run.commands(), []);
  await run.emit('dy","tts":"piper"}\r\nsome library noise\n{"no":"ev"}\n');
  await run.event({ ev: "ready" });
  assert.deepStrictEqual(run.commands(), [{ cmd: "briefing", id, text: "Good morning.", listen: true }]);

  await run.event({ ev: "question", id, text: "-what got rejected" });
  assert.ok(run.ran[1].includes("--question=-what got rejected"));
  assert.deepStrictEqual(run.commands()[1], { cmd: "answer", id, text: "One run was rejected." });

  await run.event({ ev: "error", where: "stt", message: "hiccup" });
  await run.event({ ev: "done", id });
  const summary = await run.result;
  assert.deepStrictEqual(summary.questions, ["-what got rejected"]);
  assert.deepStrictEqual(summary.answers, ["One run was rejected."]);
  assert.deepStrictEqual(summary.degraded, []);
  assert.deepStrictEqual(summary.events.map((e) => e.ev), ["ready", "ready", "question", "error", "done"]);
  assert.ok(run.child.stdin.writableEnded);
  assert.match(run.stderr.text, /^voice ready tts=piper$/m);
  assert.match(run.stderr.text, /ignored non-event line: some library noise/);
  assert.doesNotMatch(run.stderr.text, /what got rejected|Good morning|One run was|SECRET-REPORT/);
  assert.strictEqual(run.stdout.text, "");

  run.child.emit("close", 0, null);
  assert.strictEqual(run.proc.listenerCount("exit"), 0);
});

test("a degraded event is shown on stdout and kept in the summary", async () => {
  const run = await start({ listen: false });
  assert.deepStrictEqual(run.spawned[0].slice(-1), ["--no-listen"]);
  await run.event({ ev: "degraded", where: "mic", reason: "blocked", fallback: "hotkey" });
  await run.event({ ev: "ready" });
  const [briefing] = run.commands();
  assert.strictEqual(briefing.listen, false);
  // done without a trailing newline, then the child leaves
  await run.emit(JSON.stringify({ ev: "done", id: briefing.id }));
  run.child.emit("close", 0, null);
  const summary = await run.result;
  assert.strictEqual(summary.degraded.length, 1);
  assert.strictEqual(run.stdout.text, "voice degraded: mic: blocked (fallback: hotkey)\n");
});

test("a sidecar that dies before done rejects", async () => {
  const run = await start();
  await run.event({ ev: "ready" });
  run.child.emit("close", 1, null);
  await assert.rejects(run.result, /exited before done \(code 1\)/);
});

test("a sidecar that cannot be started rejects", async () => {
  const run = await start();
  run.child.emit("error", new Error("spawn py ENOENT"));
  await assert.rejects(run.result, /could not run: spawn py ENOENT/);
});

test("silence is reported as no done, and the child is killed", async () => {
  const run = await start({ answerTimeoutMs: 20 });
  await assert.rejects(run.result, /no done from the sidecar/);
  assert.strictEqual(run.child.killed, 1);
});

test("the child is killed on process exit and on signals", async () => {
  const exiting = await start();
  exiting.proc.emit("exit", 0);
  assert.strictEqual(exiting.child.killed, 1);
  exiting.child.emit("close", null, "SIGTERM");
  await assert.rejects(exiting.result, /exited before done \(SIGTERM\)/);

  for (const signal of ["SIGINT", "SIGTERM"]) {
    const run = await start();
    run.proc.emit(signal, signal);
    assert.strictEqual(run.child.killed, 1);
    await assert.rejects(run.result, new RegExp(`interrupted by ${signal}`));
    run.child.emit("close", null, signal);
    assert.strictEqual(run.proc.listenerCount(signal), 0);
  }
});

test("a failed answer sends nothing and the exchange carries on", async () => {
  const run = await start({
    spawnSync: (command, args) =>
      args[1] === "voice.briefing" ? tools(command, args) : { status: 1, stdout: "", stderr: "cannot read report" },
  });
  await run.event({ ev: "ready" });
  const [{ id }] = run.commands();
  await run.event({ ev: "question", id, text: "what changed" });
  assert.strictEqual(run.commands().length, 1);
  assert.match(run.stderr.text, /voice answer failed: voice.answers failed: cannot read report/);
  await run.event({ ev: "done", id });
  assert.deepStrictEqual((await run.result).answers, []);
  run.child.emit("close", 0, null);
});

test("a failed briefing rejects before anything is spawned", async () => {
  const run = await start({ spawnSync: () => ({ status: 1, stdout: "", stderr: "cannot read report: bad" }) });
  await assert.rejects(run.result, /voice.briefing failed: cannot read report: bad/);
  assert.deepStrictEqual(run.spawned, []);
});

test("--wav and --null-sink are passed to the sidecar, the file as an absolute path", async () => {
  const run = await start({ wav: "some.wav", nullSink: true });
  assert.deepStrictEqual(run.spawned, [
    ["py", "-u", "-m", "voice.main", "--wav", path.resolve("some.wav"), "--null-sink"],
  ]);
  run.child.emit("close", 1, null);
  await assert.rejects(run.result, /exited before done/);
});

test("parseArgs reads --wav and --null-sink, and rejects --wav without a file", async () => {
  const { parseArgs } = await load();
  assert.deepStrictEqual(parseArgs(["--report", "r.json", "--wav", "a.wav", "--null-sink"]), {
    reportFile: "r.json",
    listen: true,
    wav: "a.wav",
    nullSink: true,
  });
  assert.deepStrictEqual(parseArgs(["--report", "r.json"]), {
    reportFile: "r.json",
    listen: true,
    wav: null,
    nullSink: false,
  });
  assert.strictEqual(parseArgs(["--report", "r.json", "--wav"]), null);
});

test("the Python interpreter: VOICE_PYTHON, else the venv for the platform", async () => {
  const { defaultPython } = await load();
  assert.strictEqual(defaultPython({ VOICE_PYTHON: "custom" }, "linux"), "custom");
  assert.ok(defaultPython({}, "win32").endsWith(path.join("voice", ".venv", "Scripts", "python.exe")));
  assert.ok(defaultPython({}, "linux").endsWith(path.join("voice", ".venv", "bin", "python")));
});

test("the command line: usage without --report, failure when Python is missing", () => {
  const cli = (args) =>
    spawnSync(process.execPath, [BRIDGE, ...args], {
      encoding: "utf8",
      env: { ...process.env, VOICE_PYTHON: path.join(dir, "no-python") },
    });
  const usage = cli(["--no-listen"]);
  assert.strictEqual(usage.status, 2);
  assert.match(usage.stderr, /usage:/);
  const failed = cli(["--report", reportFile, "--no-listen"]);
  assert.strictEqual(failed.status, 1);
  assert.match(failed.stderr, /voice failed: voice.briefing failed/);
});
