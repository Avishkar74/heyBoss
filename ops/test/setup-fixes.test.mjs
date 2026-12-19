// The setup review's defects, one section each. Everything is injected: no network, no real tirion, omega or git.
// Each fake token is built by concatenation, so no token-shaped literal is in the repository.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupCommand } from "../cli.mjs";
import { saveSecret, writeFileAtomic } from "../report/envfile.mjs";
import { Interrupted, readLine } from "../setup/prompt.mjs";

const SLACK = "xo" + "xb-" + "Sl3m".repeat(6);
const GITHUB = "gh" + "o_" + "Gh7p".repeat(9);
const CLIENT = "Ov" + "23li" + "ab12".repeat(4);
const OLD_LINES = "# keep me\r\nOTHER=value one\r\n";
const REPORT = { slack: { workspace: "w" } };
const REVOKE_GITHUB = /still valid at GitHub[^\n]*https:\/\/github\.com\/settings\/applications/;

const slackEnv = () => ({ NIGHTSHIFT_SETUP_SLACK_TOKEN: SLACK, NIGHTSHIFT_SETUP_SLACK_CHANNEL_ID: "C0420000" });

function world(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "setup-fixes-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "ops"));
  const envFile = path.join(home, ".env.local");
  const reportFile = path.join(home, "ops", "nightshift.report.json");
  fs.writeFileSync(envFile, OLD_LINES);
  fs.writeFileSync(reportFile, `${JSON.stringify(REPORT, null, 4)}\n`);
  const w = {
    home,
    envFile,
    reportFile,
    lockFile: path.join(home, ".nightshift", "setup.lock"),
    connectionFile: path.join(home, ".nightshift", "connection.json"),
    lines: [],
    signals: new EventEmitter(),
    broken: undefined,
  };
  w.fetch = async (url) => {
    const [status, body] = (await w.broken?.(String(url))) ?? [200, { ok: true }];
    return { status, ok: status === 200, json: async () => body, headers: new Headers() };
  };
  w.setup = (only, { flags = {}, env = {}, ...deps } = {}) =>
    setupCommand(
      { flags: { only: [only].flat(), ...flags }, home },
      {
        env,
        input: { isTTY: false },
        output: { isTTY: false, write: () => {} },
        interactive: deps.prompt !== undefined,
        write: (line) => w.lines.push(line),
        writeError: (line) => w.lines.push(line),
        fetch: w.fetch,
        run: async () => ({ code: 2, stdout: "", stderr: "" }),
        isIgnored: async () => true,
        signals: w.signals,
        doctor: { homedir: home, resolveLauncher: () => null },
        ...deps,
      },
    );
  w.slack = (options = {}) => w.setup("slack", { flags: { "from-env": true }, env: slackEnv(), ...options });
  w.text = () => w.lines.join("\n");
  w.bytes = () => [fs.readFileSync(envFile), fs.readFileSync(reportFile)];
  w.written = () => fs.readFileSync(envFile, "utf8").includes(SLACK);
  return w;
}

// GitHub as the connect command and the doctor's github group see it. `scopes()` may change between calls.
function github(t) {
  const w = world(t);
  fs.appendFileSync(w.envFile, `NIGHTSHIFT_GITHUB_CLIENT_ID=${CLIENT}\r\n`);
  w.scopes = () => "repo";
  w.user = () => 200;
  const reply = (status, body, headers = {}) => ({ status, ok: status === 200, headers: new Headers(headers), json: async () => body });
  const fetch = async (url) => {
    const text = String(url);
    if (text.endsWith("/login/device/code")) {
      return reply(200, { device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    }
    if (text.endsWith("/login/oauth/access_token")) return reply(200, { access_token: GITHUB });
    const { pathname } = new URL(text);
    if (pathname === "/user") return reply(w.user(), { login: "someone" }, { "x-oauth-scopes": w.scopes() });
    if (pathname === "/user/repos") {
      return reply(200, [{ full_name: "org/app", private: true, default_branch: "main", clone_url: "https://github.com/org/app.git", permissions: { push: true } }]);
    }
    if (pathname.endsWith("/contents") || pathname.endsWith("/contents/")) return reply(200, [{ type: "file", name: "package.json" }]);
    if (pathname.endsWith("/package.json")) {
      const manifest = JSON.stringify({ scripts: { test: "node --test" } });
      return reply(200, { type: "file", content: Buffer.from(manifest).toString("base64") });
    }
    return reply(404, {});
  };
  const run = async (_cmd, args, options = {}) => ({
    code: 0,
    stdout: args[0] === "rev-parse" ? `${options.cwd}\n` : "https://github.com/org/app.git\n",
    stderr: "",
  });
  const answers = async (question) => {
    if (/Number to choose/.test(question)) return "1";
    return /local clone/.test(question) ? w.home : "";
  };
  w.github = (prompt = answers) => w.setup("github", { prompt, fetch, run, sleep: async () => {} });
  return w;
}

// 1. GitHub group

test("github: success keeps the token and the connection", async (t) => {
  const w = github(t);
  assert.equal(await w.github(), 0, w.text());
  assert.ok(fs.readFileSync(w.envFile, "utf8").includes(`NIGHTSHIFT_GITHUB_TOKEN=${GITHUB}`));
  assert.ok(fs.existsSync(w.connectionFile));
  assert.ok(!fs.existsSync(w.lockFile));
});

test("github: Ctrl-C at the repository prompt restores .env.local byte for byte", async (t) => {
  const w = github(t);
  const before = fs.readFileSync(w.envFile);
  let saved = false;
  const code = await w.github(async () => {
    saved = fs.readFileSync(w.envFile, "utf8").includes(GITHUB);
    throw new Interrupted();
  });
  assert.equal(code, 130, w.text());
  assert.ok(saved, "the token had been saved when the prompt came");
  assert.deepEqual(fs.readFileSync(w.envFile), before);
  assert.ok(!fs.existsSync(w.connectionFile));
  assert.match(w.text(), /interrupted; restored what was there before/);
  assert.doesNotMatch(w.text(), /nothing was saved for the group/);
  assert.match(w.text(), REVOKE_GITHUB);
  assert.ok(!fs.existsSync(w.lockFile));
});

test("github: a failing post-check restores both files and says how to revoke", async (t) => {
  const w = github(t);
  const before = fs.readFileSync(w.envFile);
  w.scopes = () => (fs.existsSync(w.connectionFile) ? "read:org" : "repo");
  assert.equal(await w.github(), 1, w.text());
  assert.deepEqual(fs.readFileSync(w.envFile), before);
  assert.ok(!fs.existsSync(w.connectionFile));
  assert.match(w.text(), /\[FAIL\] github: the previous files were restored/);
  assert.match(w.text(), REVOKE_GITHUB);
});

test("github: a token that is issued and then discarded unsaved still gets the revoke hint", async (t) => {
  const w = github(t);
  const before = fs.readFileSync(w.envFile);
  w.user = () => 401;
  assert.equal(await w.github(), 1, w.text());
  assert.deepEqual(fs.readFileSync(w.envFile), before);
  assert.match(w.text(), REVOKE_GITHUB);
});

// 2. Child env

test("the tirion and omega checks never inherit NIGHTSHIFT_SETUP_ names", async (t) => {
  const w = world(t);
  const seen = [];
  const run = async (cmd, _args, options = {}) => {
    if (cmd === "tirion" || cmd === "omega-launch") seen.push({ cmd, env: options.env });
    return { code: 2, stdout: "", stderr: "" };
  };
  await w.setup(["tirion", "omega", "slack"], {
    flags: { "from-env": true },
    env: slackEnv(),
    run,
    doctor: { homedir: w.home, resolveLauncher: () => ({ cmd: "omega-launch", prefix: [] }), createAdvisor: () => ({ ask: async () => ({ ok: false, error: "no" }) }) },
  });
  assert.ok(seen.some((call) => call.cmd === "omega-launch"));
  for (const { cmd, env } of seen) {
    assert.deepEqual(Object.keys(env).filter((name) => name.startsWith("NIGHTSHIFT_SETUP_")), [], cmd);
  }
  assert.ok(w.written(), "the credential checks still saw the candidates");
});

// 3. Lock and rollback

test("a second concurrent run is refused, naming the lock file and pid", async (t) => {
  const w = world(t);
  let open;
  let started;
  const gate = new Promise((resolve) => (open = resolve));
  const waiting = new Promise((resolve) => (started = resolve));
  w.broken = async () => {
    started();
    await gate;
  };
  const first = w.slack();
  await waiting;
  assert.equal(await w.slack(), 1);
  assert.match(w.text(), new RegExp(`another setup run holds .*setup\\.lock \\(pid ${process.pid}\\)`));
  assert.ok(fs.existsSync(w.lockFile), "the refused run leaves the holder's lock");
  open();
  assert.equal(await first, 0, w.text());
  assert.ok(!fs.existsSync(w.lockFile));
});

test("only an old lock of a dead process is replaced", async (t) => {
  const old = "2000-01-01T00:00:00.000Z";
  for (const [startedAt, alive, code] of [[old, false, 0], [old, true, 1], [new Date().toISOString(), false, 1]]) {
    const w = world(t);
    fs.mkdirSync(path.dirname(w.lockFile));
    fs.writeFileSync(w.lockFile, JSON.stringify({ pid: 4242, startedAt }));
    assert.equal(await w.slack({ pidAlive: () => alive }), code, w.text());
    assert.equal(fs.existsSync(w.lockFile), code === 1);
  }
});

test("the lock is removed after a failure, Ctrl-C and an unexpected error", async (t) => {
  const failed = world(t);
  failed.broken = () => [200, { ok: false }];
  assert.equal(await failed.slack(), 1);
  assert.ok(!fs.existsSync(failed.lockFile));

  const interrupted = world(t);
  const prompt = async () => {
    throw new Interrupted();
  };
  assert.equal(await interrupted.setup("slack", { prompt }), 130);
  assert.ok(!fs.existsSync(interrupted.lockFile));

  const thrown = github(t);
  const connect = async () => {
    throw new Error("boom");
  };
  await assert.rejects(thrown.setup("github", { prompt: async () => "", connect }), /boom/);
  assert.ok(!fs.existsSync(thrown.lockFile));
});

test("an edit made during the post-write check is not overwritten by the rollback", async (t) => {
  const w = world(t);
  const report = fs.readFileSync(w.reportFile);
  w.broken = (url) => {
    if (!url.includes("conversations.history") || !w.written()) return undefined;
    fs.appendFileSync(w.envFile, "MINE=1\r\n");
    return [200, { ok: false, error: "not_in_channel" }];
  };
  assert.equal(await w.slack(), 1, w.text());
  assert.ok(fs.readFileSync(w.envFile, "utf8").endsWith("MINE=1\r\n"));
  assert.deepEqual(fs.readFileSync(w.reportFile), report, "the untouched file is still restored");
  assert.match(w.text(), /could not restore .*\.env\.local: it was changed by someone else; check it by hand/);
});

// 6. Prompt and Ctrl-C

function tty(chunks) {
  const input = new EventEmitter();
  input.raw = [];
  input.setRawMode = (on) => input.raw.push(on);
  input.resume = () =>
    setImmediate(() => {
      for (const chunk of chunks) input.emit("data", chunk);
    });
  return input;
}

async function typed(chunks) {
  const screen = [];
  const input = tty(chunks);
  const output = { write: (text) => screen.push(text) };
  try {
    return await readLine({ input, output, question: "? ", secret: true });
  } finally {
    assert.deepEqual(screen, ["? ", "\n"], "no character of a secret is echoed");
    assert.equal(input.raw.at(-1), false);
  }
}

const ESC = "\u001b";

test("prompt: an escape sequence split across chunks is not part of the value", async () => {
  assert.equal(await typed(["ab", ESC, "[", "D", "c\r"]), "abc");
  assert.equal(await typed([`${ESC}[20`, "0~tok", `en${ESC}`, "[201~", "\r"]), "token");
});

test("prompt: a pasted line break at the end of a paste is dropped", async () => {
  assert.equal(await typed([`${ESC}[200~token\r\n${ESC}[201~`, "\r"]), "token");
});

test("prompt: Ctrl-D aborts only on an empty line", async () => {
  assert.equal(await typed(["ab\u0004c\r"]), "abc");
  await assert.rejects(typed(["\u0004"]), Interrupted);
});

test("prompt: raw mode is restored when writing the question throws", async () => {
  const input = tty([]);
  const output = {
    write: () => {
      throw new Error("closed");
    },
  };
  await assert.rejects(readLine({ input, output, question: "? ", secret: true }), /closed/);
  assert.equal(input.raw.at(-1), false);
});

test("Ctrl-C during the post-write check rolls back and exits 130", async (t) => {
  const w = world(t);
  const before = w.bytes();
  w.broken = (url) => {
    if (url.includes("conversations.history") && w.written()) w.signals.emit("SIGINT");
  };
  assert.equal(await w.slack(), 130, w.text());
  assert.deepEqual(w.bytes(), before);
  assert.match(w.text(), /interrupted; restored what was there before/);
  assert.ok(!fs.existsSync(w.lockFile));
  assert.equal(w.signals.listenerCount("SIGINT"), 0);
});

// 8. File replacement

// Makes `file` a symbolic link; where the OS refuses to create one, lstat is made to say it is one.
function linked(file) {
  const target = `${file}.target`;
  fs.renameSync(file, target);
  try {
    fs.symlinkSync(target, file, "file");
    return fs;
  } catch {
    fs.renameSync(target, file);
    return { ...fs, lstatSync: (name) => (name === file ? { isSymbolicLink: () => true } : fs.lstatSync(name)) };
  }
}

test("a symlinked .env.local is refused, not replaced", async (t) => {
  const w = world(t);
  const io = linked(w.envFile);
  const save = saveSecret({ envFile: w.envFile, name: "NIGHTSHIFT_SLACK_TOKEN", value: SLACK, isIgnored: async () => true, fs: io });
  await assert.rejects(save, (error) => error.code === "symlink" && error.message.includes(w.envFile));
  assert.equal(fs.readFileSync(w.envFile, "utf8"), OLD_LINES);
  assert.deepEqual(fs.readdirSync(w.home).filter((name) => name.includes("tmp")), []);
});

test("a symlinked report file is refused and .env.local is restored", async (t) => {
  const w = world(t);
  const before = w.bytes();
  const io = linked(w.reportFile);
  assert.equal(await w.slack({ fs: io }), 1, w.text());
  assert.match(w.text(), /refusing to replace .*nightshift\.report\.json: it is a symbolic link/);
  assert.deepEqual(w.bytes(), before);
});

test("the temp file is removed when the rename fails", (t) => {
  const w = world(t);
  const temp = `${w.reportFile}.abc.tmp`;
  const io = {
    ...fs,
    renameSync: () => {
      throw new Error("no rename");
    },
  };
  assert.throws(() => writeFileAtomic(w.reportFile, "x", { mode: 0o600, temp, fs: io }), /no rename/);
  assert.ok(!fs.existsSync(temp));
});
