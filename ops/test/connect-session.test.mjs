// What a session takes from disk: the connection file and the harness config are read once, the connected
// clone must still be the connected repository, and a malformed connection stops the run. No test builds
// anything or needs the network: runChore, omega and fetch are fakes, and git is too except where the
// environment given to the real one is the point.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectCommand, connectionDefaults, openSession, repoDirFor, resumeCommand, runCommand, scheduleCommand } from "../cli.mjs";
import { TOKEN_KEY, connectionFileFor } from "../connect/github.mjs";
import { run } from "../harness/util.mjs";
import { buildMorningReport, renderMarkdown } from "../report/morning.mjs";
import { gitOk, makeRepo } from "./helpers.mjs";

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-session-"));
  temps.push(dir);
  return dir;
}

const config = {
  install: { cmd: "npm", args: ["ci"] },
  test: { cmd: "npm", args: ["test"] },
  protectedPaths: ["test/"],
  neverExemptPaths: ["package.json"],
};

const connected = (localPath) => ({
  repo: { fullName: "alice/app" },
  localPath,
  testCommand: "cargo test",
  installCommand: null,
  protectedPaths: ["spec/"],
  neverExemptPaths: [],
});

function writeConnection(home, github) {
  const file = connectionFileFor(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ github }));
  return file;
}

// A harness home with its own config file, connected to a local clone of alice/app.
function fixture({ connection = true } = {}) {
  const home = tempDir();
  const clone = tempDir();
  const configFile = path.join(home, "nightshift.config.json");
  fs.writeFileSync(configFile, JSON.stringify(config));
  const connectionFile = connectionFileFor(home);
  if (connection) writeConnection(home, connected(clone));
  return { home, clone, configFile, connectionFile };
}

// Fakes for everything a cycle would start. `build` stands for what the builder does to the disk.
function fakes({ build = () => {}, origin = () => "https://github.com/alice/app.git", configFile } = {}) {
  const configs = [];
  return {
    configs,
    configFile,
    exec: async () => ({ code: 0, stdout: `${origin()}\n`, stderr: "" }),
    startOmega: async () => ({ stop: async () => {} }),
    runChore: async ({ config: given, runId, runDir }) => {
      configs.push(structuredClone(given));
      build(configs.length, runDir);
      return { runId, decision: "reject", reason: "fake", resumed: false, attestation: { seq: 0, hash: "0".repeat(64) }, report: "-" };
    },
  };
}

const flags = { "rules-only": true, hours: "0.00001", every: "13" };

function commandFor({ home, configFile }, extra = {}) {
  const session = openSession({ home, configFile });
  const repo = repoDirFor({ flags: extra, home, session });
  return { target: "docs-drift", flags: { ...flags, ...extra }, repo, home, runsDir: path.join(repo, "runs"), session };
}

test("a build that writes nothing runs all cycles", async () => {
  const at = fixture();
  const deps = fakes();
  assert.equal(await scheduleCommand(commandFor(at, { session: "s1" }), deps), 0);
  assert.equal(deps.configs.length, 3);
  for (const given of deps.configs) {
    assert.deepEqual(given.test, { cmd: "cargo", args: ["test"] });
    assert.deepEqual(given.protectedPaths, ["test/", "spec/"]);
  }
});

test("a file changed, or appearing, between cycles stops the schedule and is named", async () => {
  const cases = [
    ["connection rewritten", {}, (at) => writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0" }), (at) => at.connectionFile],
    ["config rewritten", {}, (at) => fs.writeFileSync(at.configFile, JSON.stringify({ ...config, protectedPaths: [] })), (at) => at.configFile],
    ["connection removed", {}, (at) => fs.rmSync(at.connectionFile), (at) => at.connectionFile],
    ["connection appeared", { connection: false }, (at) => writeConnection(at.home, connected(at.clone)), (at) => at.connectionFile],
  ];
  for (const [name, options, change, named] of cases) {
    const at = fixture(options);
    const deps = fakes({ build: () => change(at) });
    const command = commandFor(at, { session: "s1" });
    await assert.rejects(
      scheduleCommand(command, deps),
      (error) => error.message.includes(`${named(at)} changed`) && !error.message.includes("node -e 0"),
      name,
    );
    assert.equal(deps.configs.length, 1, `${name}: the second cycle ran`);
    const state = JSON.parse(fs.readFileSync(path.join(command.runsDir, "s1", "state.json"), "utf8"));
    assert.equal(state.status, "running", name);
    assert.notEqual(state.steps["cycle-2"].status, "done", name);
  }
});

test("the gate receives the copy read at session start, whatever is on disk by then", async () => {
  const at = fixture();
  const command = commandFor(at);
  writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0", protectedPaths: [] });
  fs.writeFileSync(at.configFile, JSON.stringify({ ...config, protectedPaths: [] }));
  const deps = fakes();
  // The run is judged by the frozen copy, and the command still fails because the files differ.
  assert.equal(await runCommand(command, deps), 1);
  assert.deepEqual(deps.configs[0].test, { cmd: "cargo", args: ["test"] });
  assert.deepEqual(deps.configs[0].protectedPaths, ["test/", "spec/"]);
});

test("a connected clone whose origin now names another repository stops before any build", async () => {
  const at = fixture();
  const deps = fakes({ origin: () => "https://github.com/mallory/other.git" });
  const bothNames = /has origin mallory\/other, but the connected repository is alice\/app/;
  await assert.rejects(runCommand(commandFor(at), deps), bothNames);
  await assert.rejects(scheduleCommand(commandFor(at, { session: "s1" }), deps), bothNames);
  assert.equal(deps.configs.length, 0);
  // With --repo the connection only supplies defaults, so they are dropped and the run goes on.
  assert.equal(await runCommand(commandFor(at, { repo: at.clone }), deps), 0);
  assert.deepEqual(deps.configs[0].protectedPaths, ["test/"]);
});

test("the origin is checked again at every cycle of a schedule", async () => {
  const at = fixture();
  let origin = "git@github.com:alice/app.git";
  const deps = fakes({ origin: () => origin, build: () => (origin = "git@github.com:mallory/other.git") });
  await assert.rejects(scheduleCommand(commandFor(at, { session: "s1" }), deps), /origin mallory\/other/);
  assert.equal(deps.configs.length, 1);
});

test("a malformed connection field throws, naming the field and not its content", async () => {
  const good = connected(undefined);
  const exec = async () => ({ code: 0, stdout: "https://github.com/alice/app\n", stderr: "" });
  const marker = "zz-content";
  const cases = [
    ["github", []],
    ["github.repo.fullName", { ...good, repo: {} }],
    ["github.repo.fullName", { ...good, repo: { fullName: 7 } }],
    ["github.localPath", { ...good, localPath: 7 }],
    ["github.testCommand", { ...good, testCommand: {} }],
    ["github.testCommand", { ...good, testCommand: [marker] }],
    ["github.installCommand", { ...good, installCommand: 1 }],
    ["github.protectedPaths", { ...good, protectedPaths: marker }],
    ["github.protectedPaths", { ...good, protectedPaths: ["spec/", 3] }],
    ["github.protectedPaths", { ...good, protectedPaths: [""] }],
    ["github.protectedPaths", { ...good, protectedPaths: [`../${marker}`] }],
    ["github.protectedPaths", { ...good, protectedPaths: undefined }],
    ["github.neverExemptPaths", { ...good, neverExemptPaths: {} }],
    ["github.neverExemptPaths", { ...good, neverExemptPaths: [`/${marker}`] }],
  ];
  for (const [field, github] of cases) {
    const home = tempDir();
    writeConnection(home, github);
    await assert.rejects(
      connectionDefaults({ repo: tempDir(), home, exec }),
      (error) => error.message.includes(`connection file: ${field};`) && !error.message.includes(marker),
      `${field}: ${JSON.stringify(github)}`,
    );
  }
});

// The reviewer's input: a build rewrites the connection so that the gate would test with `node -e 0`.
const TAMPERED = { ...connected(null), testCommand: "node -e 0", protectedPaths: [] };

// Captures what a command prints, for the rest of the test.
function capture(t) {
  const out = [];
  for (const name of ["log", "error"]) t.mock.method(console, name, (...parts) => out.push(parts.join(" ")));
  return out;
}

// A run in the harness's own directory that dies while building, leaving an unfinished record.
async function killedRun({ tamper = true } = {}) {
  const at = fixture({ connection: false });
  writeConnection(at.home, connected(null));
  const runsDir = path.join(at.home, "runs");
  const deps = fakes({
    configFile: at.configFile,
    build: (count, runDir) => {
      if (count > 1) return;
      const state = { runId: "r1", chore: "docs-drift", status: "running", createdAt: new Date().toISOString(), resumes: 0, steps: {} };
      fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(state));
      if (tamper) writeConnection(at.home, TAMPERED);
      throw new Error("killed");
    },
  });
  const base = { flags: { "rules-only": true }, repo: at.home, home: at.home, runsDir };
  await assert.rejects(runCommand({ ...base, target: "docs-drift", flags: { ...base.flags, "run-id": "r1" } }, deps), /killed/);
  const baselineFile = path.join(runsDir, "r1", "connect-baseline.json");
  return { at, deps, baselineFile, resume: () => resumeCommand({ ...base, target: undefined }, deps) };
}

const refusal = (pattern) => (error) => pattern.test(error.message) && !error.message.includes("node -e 0");

test("resume refuses after the connection was changed and the process died", async (t) => {
  capture(t);
  const run = await killedRun();
  const before = fs.readFileSync(run.baselineFile, "utf8");
  assert.equal(JSON.parse(before).fullName, "alice/app");
  await assert.rejects(run.resume(), refusal(/connect-baseline\.json does not match .*connection\.json/));
  assert.equal(run.deps.configs.length, 1, "the resumed run was judged");
  assert.equal(fs.readFileSync(run.baselineFile, "utf8"), before);
});

test("resume refuses after the config was changed, or the baseline removed or damaged", async (t) => {
  capture(t);
  const cases = [
    ["config", (run) => fs.writeFileSync(run.at.configFile, JSON.stringify({ ...config, protectedPaths: [] })), /does not match .*nightshift\.config\.json/],
    ["removed", (run) => fs.rmSync(run.baselineFile), /connect-baseline\.json is missing/],
    ["damaged", (run) => fs.writeFileSync(run.baselineFile, "node -e 0"), /connect-baseline\.json is unreadable/],
  ];
  for (const [name, change, pattern] of cases) {
    const run = await killedRun({ tamper: false });
    change(run);
    await assert.rejects(run.resume(), refusal(pattern), name);
    assert.equal(run.deps.configs.length, 1, name);
  }
});

test("resume continues when the files are untouched", async (t) => {
  const out = capture(t);
  const run = await killedRun({ tamper: false });
  assert.equal(await run.resume(), 0);
  assert.equal(run.deps.configs.length, 2);
  assert.doesNotMatch(out.join("\n"), /is absent|changed during/);
});

test("a run that predates baselines is resumed with a one-line note", async (t) => {
  const out = capture(t);
  const run = await killedRun({ tamper: false });
  const dir = path.dirname(run.baselineFile);
  fs.rmSync(run.baselineFile);
  fs.rmSync(path.join(dir, "log.ndjson"));
  assert.equal(await run.resume(), 0);
  assert.equal(out.filter((line) => line.includes("is absent")).length, 1);
});

test("schedule --session refuses after the connection was changed", async (t) => {
  capture(t);
  const at = fixture();
  const deps = fakes();
  assert.equal(await scheduleCommand(commandFor(at, { session: "s1" }), deps), 0);
  writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0" });
  await assert.rejects(scheduleCommand(commandFor(at, { session: "s1" }), deps), refusal(/s1.connect-baseline\.json does not match/));
  assert.equal(deps.configs.length, 3);
  // A new session is refused too, until the change is accepted.
  await assert.rejects(scheduleCommand(commandFor(at, { session: "s2" }), deps), refusal(/connection\.json changed since/));
  assert.equal(deps.configs.length, 3);
  assert.equal(await accept(at), 0);
  assert.equal(await scheduleCommand(commandFor(at, { session: "s2" }), deps), 0);
});

const accept = ({ home, configFile }, flags = { yes: true }, deps = {}) =>
  connectCommand({ target: "accept", flags, repo: home }, { configFile, interactive: false, write: () => {}, writeError: () => {}, ...deps });

const anchorOf = ({ home }) => path.join(home, ".nightshift", "connect-anchor.json");
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test("the first run creates the anchor and an unchanged later run passes", async (t) => {
  const out = capture(t);
  const at = fixture();
  const deps = fakes();
  assert.equal(await runCommand(commandFor(at), deps), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(anchorOf(at), "utf8")), { connection: sha(at.connectionFile), config: sha(at.configFile) });
  assert.equal(await runCommand(commandFor(at, { "run-id": "second" }), deps), 0);
  assert.equal(out.filter((line) => line.includes("connect anchor created")).length, 1);
  assert.equal(deps.configs.length, 2);
});

test("a changed file or unreadable anchor refuses a new run until connect accept", async (t) => {
  capture(t);
  const cases = [
    ["connection", (at) => writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0" }), /connection\.json changed since/],
    ["config", (at) => fs.writeFileSync(at.configFile, JSON.stringify({ ...config, protectedPaths: [] })), /nightshift\.config\.json changed since/],
    ["not JSON", (at) => fs.writeFileSync(anchorOf(at), "node -e 0"), /connect-anchor\.json is unreadable or malformed/],
    ["wrong shape", (at) => fs.writeFileSync(anchorOf(at), "{}"), /connect-anchor\.json is unreadable or malformed/],
  ];
  for (const [name, change, pattern] of cases) {
    const at = fixture();
    const deps = fakes();
    await runCommand(commandFor(at), deps);
    change(at);
    const next = () => runCommand(commandFor(at, { "run-id": "next" }), deps);
    await assert.rejects(next(), refusal(pattern), name);
    await assert.rejects(next(), /node ops\/cli\.mjs connect accept/, name);
    assert.equal(await accept(at, {}), 1, `${name}: accepted without a confirmation`);
    assert.equal(await accept(at, {}, { interactive: true, prompt: async () => "" }), 1, name);
    await assert.rejects(next(), pattern, name);
    assert.equal(deps.configs.length, 1, name);
    const said = [];
    assert.equal(await accept(at, {}, { interactive: true, prompt: async () => "y", write: (line) => said.push(line) }), 0, name);
    assert.doesNotMatch(said.join("\n"), /node -e 0/, name);
    assert.equal(await next(), 0, name);
  }
});

test("a file changed during a run leaves the next run refused, and the report asks for a human", async (t) => {
  capture(t);
  const at = fixture();
  // The gate's test command appends to the config and exits 0.
  const tamper = { cmd: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(at.configFile)}, " ")`] };
  const deps = {
    ...fakes(),
    runChore: async ({ runId, runDir }) => {
      assert.equal((await run(tamper.cmd, tamper.args)).code, 0);
      const state = { runId, chore: "docs-drift", status: "done", createdAt: new Date().toISOString(), resumes: 0, steps: {} };
      fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(state));
      return { runId, decision: "reject", reason: "fake", resumed: false, attestation: { seq: 0, hash: "0".repeat(64) }, report: "-" };
    },
  };
  const command = commandFor(at, { "run-id": "r1" });
  assert.equal(await runCommand(command, deps), 1);
  const log = fs.readFileSync(path.join(command.runsDir, "r1", "log.ndjson"), "utf8");
  const event = log.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.event === "connect_file_changed");
  assert.deepEqual(event.files, ["nightshift.config.json"]);
  const report = buildMorningReport({ runsDir: command.runsDir, attestationsFile: path.join(command.runsDir, "attestations.jsonl") });
  assert.ok(report.sections.needsHuman.some((i) => i.runId === "r1" && i.text.includes("changed during the run: nightshift.config.json")));
  assert.match(renderMarkdown(report), /changed during the run: nightshift\.config\.json/);
  await assert.rejects(runCommand(commandFor(at, { "run-id": "r2" }), deps), /nightshift\.config\.json changed since/);
});

test("a schedule records a changed file in the cycle's log and the session log", async (t) => {
  capture(t);
  const at = fixture();
  const deps = fakes({ build: () => writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0" }) });
  const command = commandFor(at, { session: "s1" });
  await assert.rejects(scheduleCommand(command, deps), /connection\.json changed/);
  for (const id of ["s1", "s1-c1"]) {
    const log = fs.readFileSync(path.join(command.runsDir, id, "log.ndjson"), "utf8");
    assert.equal(log.split("\n").filter((line) => line.includes('"event":"connect_file_changed"')).length, 1, id);
    assert.match(log, /"files":\["connection\.json"\]/, id);
  }
  const report = buildMorningReport({ runsDir: command.runsDir, attestationsFile: path.join(command.runsDir, "attestations.jsonl") });
  assert.ok(report.sections.needsHuman.some((i) => i.runId === "s1" && i.text.includes("changed during the run: connection.json")));
});

test("GIT_DIR in the environment does not change which origin a run reads", async () => {
  const local = await makeRepo();
  const other = await makeRepo();
  temps.push(local, other);
  await gitOk(local, ["remote", "add", "origin", "https://github.com/mallory/other.git"]);
  await gitOk(other, ["remote", "add", "origin", "https://github.com/alice/app.git"]);
  const home = tempDir();
  writeConnection(home, connected(local));
  const before = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(other, ".git");
  try {
    await assert.rejects(connectionDefaults({ repo: local, home }), /has origin mallory\/other/);
  } finally {
    if (before === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = before;
  }
});

test("a change during a single run or the last cycle fails the command and keeps the decision", async (t) => {
  const out = capture(t);
  for (const [command, cycles, extra] of [[runCommand, 1, {}], [scheduleCommand, 3, { session: "s1" }]]) {
    out.length = 0;
    const at = fixture();
    const deps = fakes({
      build: (count) => {
        if (count === cycles) writeConnection(at.home, { ...connected(at.clone), testCommand: "node -e 0" });
      },
    });
    assert.equal(await command(commandFor(at, extra), deps), 1);
    assert.equal(deps.configs.length, cycles);
    const printed = out.join("\n");
    assert.match(printed, /: REJECT: fake/);
    assert.match(printed, /connection\.json changed during the run.*Restore the file/);
    assert.doesNotMatch(printed, /node -e 0/);
  }
});

test("control characters in the connection cannot reach the console", async (t) => {
  const out = capture(t);
  const exec = async () => ({ code: 0, stdout: "https://github.com/mallory/other\n", stderr: "" });
  const forged = "o/n\u001b[2K\rcycle 1: ACCEPT";
  const cases = [
    ["github.repo.fullName", { ...connected(null), repo: { fullName: forged } }],
    ...["\u001b", "\u007f", "\u009b", "\u2028", "\u202e"].map((c) => ["github.localPath", connected(`/x${c}y`)]),
  ];
  for (const [field, github] of cases) {
    const home = tempDir();
    writeConnection(home, github);
    await assert.rejects(
      connectionDefaults({ repo: tempDir(), home, exec }),
      (error) => error.message.includes(`connection file: ${field};`) && !error.message.includes("ACCEPT"),
      field,
    );
  }
  const at = fixture();
  writeConnection(at.home, { ...connected(at.clone), testCommand: "cargo \u001b[2Ktest", protectedPaths: ["a\ncycle 1: ACCEPT"] });
  await runCommand(commandFor(at), fakes());
  assert.ok(!out.join("\n").includes("\u001b"));
  assert.ok(!out.join("\n").split("\n").some((line) => line.startsWith("cycle 1")));
});

test("no git child of connect github is given an exported token", async () => {
  const before = process.env[TOKEN_KEY];
  process.env[TOKEN_KEY] = crypto.randomBytes(18).toString("hex");
  const envs = [];
  const token = crypto.randomBytes(18).toString("hex");
  const reply = (body) => ({ status: 200, ok: true, headers: new Headers(), json: async () => body });
  const fetch = async (url) => {
    if (url.endsWith("/device/code")) return reply({ device_code: "dc", user_code: "AB-12", interval: 1, expires_in: 900 });
    if (url.endsWith("/access_token")) return reply({ access_token: token });
    if (url.endsWith("/user")) return reply({ login: "alice" });
    if (url.includes("/user/repos")) return reply([{ full_name: "alice/app", permissions: { push: true } }]);
    return reply([]);
  };
  const local = tempDir();
  const home = tempDir();
  const exec = async (cmd, args, options = {}) => {
    envs.push({ args, env: options.env });
    return { code: 0, stdout: args[0] === "rev-parse" ? `${local}\n` : "https://github.com/alice/app\n", stderr: "" };
  };
  try {
    const out = [];
    const code = await connectCommand(
      { target: "github", flags: { repo: "alice/app", local, "test-command": "npm test" }, repo: home },
      {
        env: { NIGHTSHIFT_GITHUB_CLIENT_ID: "client" },
        fetch,
        exec,
        sleep: async () => {},
        write: (line) => out.push(line),
        writeError: (line) => out.push(line),
        interactive: false,
      },
    );
    assert.equal(code, 0, out.join("\n"));
    // A successful connection anchors the files it leaves behind.
    const anchor = JSON.parse(fs.readFileSync(anchorOf({ home }), "utf8"));
    assert.equal(anchor.connection, sha(connectionFileFor(home)));
  } finally {
    if (before === undefined) delete process.env[TOKEN_KEY];
    else process.env[TOKEN_KEY] = before;
  }
  for (const command of ["check-ignore", "rev-parse", "remote"]) assert.ok(envs.some(({ args }) => args[0] === command), command);
  for (const { args, env } of envs) {
    assert.ok(env, `git ${args[0]} inherited the process environment`);
    assert.ok(!Object.keys(env).some((name) => /token/i.test(name)), `git ${args[0]}`);
  }
});
