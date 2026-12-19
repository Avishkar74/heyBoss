// The builder's Tirion home and the preflight probe. No test starts Tirion: every process and builder
// that would is a fake, and git is real only inside temporary directories.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { builderOptions, scheduleCommand } from "../cli.mjs";
import { PROBE_PROMPT, preflightLine, probeBuilder } from "../harness/builder-probe.mjs";
import { NO_TIRION_HOME, PLAN_UNAVAILABLE_HINT, createTirionBuilder } from "../harness/builder.mjs";

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-probe-test-"));
  temps.push(dir);
  return dir;
}

// Runs one build with a fake process and returns what Tirion would have been given.
async function buildWith(options, result = { code: 0, stdout: "done", stderr: "", timedOut: false }) {
  let env;
  const run = async (cmd, args, opts) => {
    env = opts.env;
    return result;
  };
  const built = await createTirionBuilder({ ...options, run }).build({ prompt: "p", cwd: "w" });
  return { env, built };
}

function operatorEnv() {
  const profile = tempDir();
  return {
    PATH: "/bin",
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "Roaming"),
    LOCALAPPDATA: path.join(profile, "Local"),
  };
}

const PROFILE_NAMES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

function assertIsolated(env, baseEnv) {
  const real = new Set(PROFILE_NAMES.map((name) => baseEnv[name]));
  for (const [name, value] of Object.entries(env)) assert.equal(real.has(value), false, name);
}

test("the Tirion child gets the configured home exactly, and nothing else of the real profile", async () => {
  const baseEnv = operatorEnv();
  const home = tempDir();
  const { env } = await buildWith({ home, baseEnv, platform: "win32" });
  assert.equal(env.TIRION_HOME, home);
  assertIsolated(env, baseEnv);
});

test("on win32 the default home is under the operator's LOCALAPPDATA, only when it exists", async () => {
  const baseEnv = operatorEnv();
  const expected = path.join(baseEnv.LOCALAPPDATA, "tirion");

  const absent = await buildWith({ baseEnv, platform: "win32" });
  assert.equal("TIRION_HOME" in absent.env, false);

  fs.mkdirSync(expected, { recursive: true });
  const present = await buildWith({ baseEnv, platform: "win32" });
  assert.equal(present.env.TIRION_HOME, expected);
  assertIsolated(present.env, baseEnv);

  const elsewhere = await buildWith({ baseEnv, platform: "linux" });
  assert.equal("TIRION_HOME" in elsewhere.env, false);
});

test("with no home the failure says so", async () => {
  const failing = { code: 1, stdout: "", stderr: "error: unknown vendor\n", timedOut: false };
  const { env, built } = await buildWith({ home: path.join(tempDir(), "gone"), baseEnv: operatorEnv() }, failing);
  assert.equal("TIRION_HOME" in env, false);
  assert.equal(built.ok, false);
  assert.equal(built.error, `error: unknown vendor; ${NO_TIRION_HOME}`);
  assert.ok(built.attempts.at(-1).tail.endsWith(NO_TIRION_HOME));
});

test("tirion.home is optional and must be absolute", () => {
  const home = tempDir();
  assert.equal(builderOptions({ tirion: { home } }).home, home);
  assert.equal(builderOptions({ tirion: {} }).home, undefined);
  for (const bad of ["relative/tirion", "", 7]) {
    assert.throws(() => builderOptions({ tirion: { home: bad } }), /tirion\.home .* absolute path/);
  }
});

test("the Claude config directory is derived from the profile, with nothing else of it or any secret", async () => {
  const fake = (part) => ["fake", part].join("-");
  const secrets = { GITHUB_TOKEN: fake("one"), CLIENT_SECRET: fake("two"), ANTHROPIC_API_KEY: fake("three") };
  const baseEnv = { ...operatorEnv(), ...secrets };
  const expected = path.join(baseEnv.USERPROFILE, ".claude");
  fs.mkdirSync(expected);

  const { env } = await buildWith({ baseEnv, platform: "win32" });
  assert.equal(env.CLAUDE_CONFIG_DIR, expected);
  assertIsolated(env, baseEnv);
  const values = new Set(Object.values(env));
  for (const [name, value] of Object.entries(baseEnv)) {
    if (/token|secret|key/i.test(name)) assert.equal(values.has(value), false, name);
  }
});

test("the Claude config directory: config wins over the environment, which wins over the profile", async () => {
  const baseEnv = { ...operatorEnv(), CLAUDE_CONFIG_DIR: tempDir() };
  fs.mkdirSync(path.join(baseEnv.USERPROFILE, ".claude"));
  const configured = tempDir();

  const fromConfig = await buildWith({ claudeConfigDir: configured, baseEnv, platform: "win32" });
  assert.equal(fromConfig.env.CLAUDE_CONFIG_DIR, configured);

  const fromEnv = await buildWith({ baseEnv, platform: "win32" });
  assert.equal(fromEnv.env.CLAUDE_CONFIG_DIR, baseEnv.CLAUDE_CONFIG_DIR);
});

test("a Claude config directory that does not exist is left unset", async () => {
  const baseEnv = operatorEnv();
  const gone = path.join(tempDir(), "gone");
  const cases = [{ baseEnv }, { baseEnv, claudeConfigDir: gone }, { baseEnv: { ...baseEnv, CLAUDE_CONFIG_DIR: gone } }];
  for (const options of cases) {
    const { env } = await buildWith({ ...options, platform: "win32" });
    assert.equal("CLAUDE_CONFIG_DIR" in env, false);
  }
});

test("an unavailable plan is explained in the failure text", async () => {
  const line = "error: This Claude plan is unavailable";
  const failing = { code: 1, stdout: "", stderr: `${line}\n`, timedOut: false };
  const { built } = await buildWith({ home: tempDir(), baseEnv: operatorEnv() }, failing);
  assert.equal(built.error, `${line}; ${PLAN_UNAVAILABLE_HINT}`);
  assert.ok(built.attempts.at(-1).tail.endsWith(PLAN_UNAVAILABLE_HINT));

  const probed = await probeBuilder({ builder: fakeBuilder(() => {}, built) });
  assert.ok(probed.reason.endsWith(PLAN_UNAVAILABLE_HINT), probed.reason);
});

test("tirion.claudeConfigDir is optional and must be absolute", () => {
  const claudeConfigDir = tempDir();
  assert.equal(builderOptions({ tirion: { claudeConfigDir } }).claudeConfigDir, claudeConfigDir);
  assert.equal(builderOptions({ tirion: {} }).claudeConfigDir, undefined);
  for (const bad of ["relative/claude", "", 7]) {
    assert.throws(() => builderOptions({ tirion: { claudeConfigDir: bad } }), /tirion\.claudeConfigDir .* absolute path/);
  }
});

const USAGE = { model: "m", input: 12, output: 3, costUsd: null, session: null };

// A builder that does to the throwaway repository what `change` says.
function fakeBuilder(change, result = { ok: true, usage: USAGE }) {
  const seen = [];
  return {
    seen,
    async build({ prompt, cwd }) {
      seen.push({ prompt, cwd });
      change(cwd);
      return result;
    },
  };
}

const writeProbe = (cwd) => fs.writeFileSync(path.join(cwd, "probe.txt"), "ok\n");

test("the probe passes when the file is created, and removes its directory", async () => {
  const builder = fakeBuilder(writeProbe);
  const result = await probeBuilder({ builder });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.usage, USAGE);
  assert.equal(builder.seen[0].prompt, PROBE_PROMPT);
  assert.equal(fs.existsSync(builder.seen[0].cwd), false);
  assert.equal(preflightLine(result), "builder preflight: ok - m, 12 input and 3 output tokens");
});

test("the probe fails with a plain reason", async () => {
  const cases = [
    [fakeBuilder(() => {}, { ok: false, error: "error: no sign-in", usage: null }), /^error: no sign-in$/],
    [fakeBuilder(() => {}), /did not create probe\.txt/],
    [fakeBuilder((cwd) => fs.writeFileSync(path.join(cwd, "probe.txt"), "okay")), /exactly the word ok/],
    [fakeBuilder((cwd) => (writeProbe(cwd), fs.writeFileSync(path.join(cwd, "seed.txt"), "other\n"))), /changed more than probe\.txt/],
    [fakeBuilder((cwd) => (writeProbe(cwd), fs.writeFileSync(path.join(cwd, "extra.txt"), "x"))), /changed more than probe\.txt/],
  ];
  for (const [builder, reason] of cases) {
    const result = await probeBuilder({ builder });
    assert.equal(result.ok, false);
    assert.match(result.reason, reason);
    assert.equal(fs.existsSync(builder.seen[0].cwd), false);
  }
});

// A one-cycle schedule with fakes for everything a cycle or the preflight would start.
async function schedule(t, builder, extraFlags = {}) {
  const home = tempDir();
  const configFile = path.join(home, "nightshift.config.json");
  fs.writeFileSync(configFile, JSON.stringify({ test: { cmd: "npm", args: ["test"] } }));
  const printed = [];
  t.mock.method(console, "log", (line) => printed.push(String(line)));
  t.mock.method(console, "error", (line) => printed.push(String(line)));
  let cycles = 0;
  const deps = {
    configFile,
    preflightBuilder: () => builder,
    startOmega: async () => ({ stop: async () => {} }),
    runChore: async ({ runId }) => {
      cycles += 1;
      return { runId, decision: "reject", reason: "fake", resumed: false, attestation: { seq: 0, hash: "0".repeat(64) }, report: "-" };
    },
  };
  const flags = { "rules-only": true, hours: "0.000001", every: "1h", session: "s1", ...extraFlags };
  const runsDir = path.join(home, "runs");
  const code = await scheduleCommand({ target: "docs-drift", flags, repo: home, home, runsDir }, deps);
  const log = fs.readFileSync(path.join(runsDir, "s1", "log.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const preflight = log.filter((entry) => entry.event === "model_usage" && entry.role === "preflight");
  return { code, printed, cycles, preflight };
}

test("schedule prints the ok line, logs the probe's usage and runs", async (t) => {
  const { code, printed, cycles, preflight } = await schedule(t, fakeBuilder(writeProbe));
  assert.equal(code, 0);
  assert.equal(cycles, 1);
  assert.ok(printed.includes("builder preflight: ok - m, 12 input and 3 output tokens"), printed.join("\n"));
  assert.equal(preflight.length, 1);
  assert.equal(preflight[0].input, 12);
  assert.equal(preflight[0].output, 3);
});

test("schedule refuses to start when the probe fails", async (t) => {
  const builder = fakeBuilder(() => {}, { ok: false, error: "error: no sign-in", usage: null });
  const { code, printed, cycles } = await schedule(t, builder);
  assert.equal(code, 1);
  assert.equal(cycles, 0);
  const sentence = 'builder preflight failed with "error: no sign-in", so nothing was started; run `tirion doctor` and try again.';
  assert.ok(printed.includes(sentence), printed.join("\n"));
});

test("--no-preflight skips the probe", async (t) => {
  const builder = fakeBuilder(writeProbe);
  const { code, cycles, preflight } = await schedule(t, builder, { "no-preflight": true });
  assert.equal(code, 0);
  assert.equal(cycles, 1);
  assert.equal(builder.seen.length, 0);
  assert.equal(preflight.length, 0);
});
