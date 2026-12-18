// What a session takes from disk: the connection file and the harness config are read once, the connected
// clone must still be the connected repository, and a malformed connection stops the run. No test builds
// anything or needs git or the network: runChore, omega, git and fetch are all fakes.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectCommand, connectionDefaults, openSession, repoDirFor, runCommand, scheduleCommand } from "../cli.mjs";
import { TOKEN_KEY, connectionFileFor } from "../connect/github.mjs";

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
    runChore: async ({ config: given, runId }) => {
      configs.push(structuredClone(given));
      build(configs.length);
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
  assert.equal(await runCommand(command, deps), 0);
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
  const exec = async (cmd, args, options = {}) => {
    envs.push({ args, env: options.env });
    return { code: 0, stdout: args[0] === "rev-parse" ? `${local}\n` : "https://github.com/alice/app\n", stderr: "" };
  };
  try {
    const out = [];
    const code = await connectCommand(
      { target: "github", flags: { repo: "alice/app", local, "test-command": "npm test" }, repo: tempDir() },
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
