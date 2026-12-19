// The setup wizard with everything injected: no network, no real tirion, omega or git.
// Each fake token is built by concatenation, so no token-shaped literal is in the repository.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupCommand } from "../cli.mjs";
import { OMEGA_STEPS, TIRION_STEPS, sonarSteps } from "../setup/steps.mjs";

const TELEGRAM = "987654321" + ":" + "Tg5q".repeat(9);
const SLACK = "xo" + "xb-" + "Sl3m".repeat(6);
const DISCORD = "Dc9w".repeat(6) + "." + "Dc9wDc" + "." + "Dc9w".repeat(8);
const OLD_LINES = "# keep me\r\nOTHER=value one\r\n";
const REPORT = { slack: { workspace: "w" }, window: { overnightFromHour: 18 } };

const GROUPS = {
  telegram: { token: TELEGRAM, secret: "NIGHTSHIFT_TELEGRAM_TOKEN", key: "chatId", id: "4242", upper: "TELEGRAM", idName: "CHAT_ID" },
  slack: { token: SLACK, secret: "NIGHTSHIFT_SLACK_TOKEN", key: "channelId", id: "C0420000", upper: "SLACK", idName: "CHANNEL_ID" },
  discord: { token: DISCORD, secret: "NIGHTSHIFT_DISCORD_TOKEN", key: "channelId", id: "424242", upper: "DISCORD", idName: "CHANNEL_ID" },
};

const setupEnv = (group, token = GROUPS[group].token, id = GROUPS[group].id) => ({
  [`NIGHTSHIFT_SETUP_${GROUPS[group].upper}_TOKEN`]: token,
  [`NIGHTSHIFT_SETUP_${GROUPS[group].upper}_${GROUPS[group].idName}`]: id,
});

// A terminal: each resume delivers the next scripted chunk.
function terminal(chunks) {
  const input = new EventEmitter();
  input.isTTY = true;
  input.raw = [];
  input.setRawMode = (on) => input.raw.push(on);
  input.setEncoding = () => {};
  input.pause = () => {};
  input.resume = () =>
    setImmediate(() => {
      const next = chunks.shift();
      if (next === undefined) input.emit("end");
      else input.emit("data", next);
    });
  return input;
}

function world(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "setup-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "ops"));
  const w = {
    home,
    env: {},
    lines: [],
    screen: [],
    requests: [],
    ignored: true,
    // Per service: a function (path, token) that returns [status, body], or undefined for the healthy answer.
    broken: undefined,
    offline: false,
  };
  const envFile = path.join(home, ".env.local");
  const reportFile = path.join(home, "ops", "nightshift.report.json");
  Object.assign(w, { envFile, reportFile });
  fs.writeFileSync(envFile, OLD_LINES);
  fs.writeFileSync(reportFile, `${JSON.stringify(REPORT, null, 4)}\n`);

  const healthy = (url, init) => {
    const auth = init.headers?.authorization ?? "";
    if (url.includes("api.telegram.org")) {
      if (!url.includes(`/bot${TELEGRAM}/`)) return [401, { ok: false }];
      if (url.includes("/getMe")) return [200, { ok: true, result: { username: "night_bot" } }];
      if (url.includes("/getUpdates")) {
        const message = { text: "private words", from: { username: "someone" }, chat: { id: 4242, type: "private", title: "secret title" } };
        return [200, { ok: true, result: [{ message }, { message }] }];
      }
      return url.includes("chat_id=4242") ? [200, { ok: true }] : [400, { ok: false }];
    }
    if (url.includes("slack.com/api")) {
      if (auth !== `Bearer ${SLACK}`) return [200, { ok: false, error: "invalid_auth" }];
      return [200, { ok: true }];
    }
    if (url.includes("discord.com/api")) return auth === `Bot ${DISCORD}` ? [200, {}] : [401, {}];
    return [404, {}];
  };
  w.fetch = async (url, init = {}) => {
    w.requests.push(String(url));
    if (w.offline) throw new Error(`connect failed for ${url}`);
    const [status, body] = w.broken?.(String(url), init) ?? healthy(String(url), init);
    return { status, ok: status === 200, json: async () => body, headers: { get: () => null } };
  };
  w.run = async (cmd) => (cmd === "tirion" ? { code: -1, stdout: "", stderr: "spawn tirion ENOENT" } : { code: 2, stdout: "", stderr: "" });

  w.setup = (only, { flags = {}, chunks, fs: io, prompt } = {}) => {
    const input = chunks ? terminal(chunks) : { isTTY: false };
    w.input = input;
    return setupCommand(
      { flags: { only: [only].flat(), ...flags }, home },
      {
        env: w.env,
        input,
        output: { isTTY: Boolean(chunks), write: (text) => w.screen.push(text) },
        interactive: chunks !== undefined || prompt !== undefined,
        prompt,
        write: (line) => w.lines.push(line),
        writeError: (line) => w.lines.push(line),
        fetch: w.fetch,
        run: w.run,
        fs: io,
        isIgnored: async () => w.ignored,
        doctor: { homedir: home, resolveLauncher: () => null, createAdvisor: () => ({ ask: async () => ({ ok: false, error: "no" }) }) },
      },
    );
  };
  w.fromEnv = (group, env = setupEnv(group), options = {}) => {
    w.env = env;
    return w.setup(group, { ...options, flags: { "from-env": true, ...options.flags } });
  };
  w.text = () => [...w.lines, ...w.screen].join("\n");
  w.bytes = () => [fs.readFileSync(envFile), fs.readFileSync(reportFile)];
  return w;
}

async function refused(w, code, run, expected) {
  const before = w.bytes();
  assert.equal(await run(), code, w.text());
  assert.deepEqual(w.bytes(), before, "nothing may be written");
  assert.match(w.text(), expected);
  assert.doesNotMatch(w.text(), /setup complete/);
}

for (const [group, spec] of Object.entries(GROUPS)) {
  test(`${group}: written, only its own lines and keys change, then already working`, async (t) => {
    const w = world(t);
    assert.equal(await w.fromEnv(group), 0, w.text());
    assert.equal(fs.readFileSync(w.envFile, "utf8"), `${OLD_LINES}${spec.secret}=${spec.token}\r\n`);
    const report = JSON.parse(fs.readFileSync(w.reportFile, "utf8"));
    assert.deepEqual(report, { ...REPORT, [group]: { ...REPORT[group], [spec.key]: spec.id } });
    assert.ok(fs.readFileSync(w.reportFile, "utf8").includes('\n    "window"'), "indentation is kept");
    if (process.platform !== "win32") assert.equal(fs.statSync(w.envFile).mode & 0o777, 0o600);
    assert.match(w.text(), new RegExp(`\\[ok\\] ${group}\n`));
    assert.match(w.text(), /setup complete: everything checked passed/);

    const before = w.bytes();
    w.env = {};
    w.lines.length = 0;
    const prompt = async () => assert.fail("nothing may be asked");
    assert.equal(await w.setup(group, { prompt }), 0, w.text());
    assert.match(w.text(), new RegExp(`\\[ok\\] ${group}: already working - `));
    assert.deepEqual(w.bytes(), before);
    assert.ok(!w.requests.some((url) => url.includes("sendMessage")), "setup never sends a message");
  });

  test(`${group}: a wrong token is refused`, async (t) => {
    const w = world(t);
    await refused(w, 1, () => w.fromEnv(group, setupEnv(group, `${spec.token}x`)), /\[FAIL\]/);
  });

  test(`${group}: offline, nothing is saved`, async (t) => {
    const w = world(t);
    w.offline = true;
    await refused(w, 1, () => w.fromEnv(group), /cannot validate, so nothing was saved/);
  });
}

const slackError = (error) => (url) => (url.includes("conversations.history") ? [200, { ok: false, error }] : undefined);
const BROKEN = [
  ["telegram", "the bot cannot see the chat", (url) => (url.includes("/getChat") ? [400, { ok: false }] : undefined), /cannot see that chat/],
  ["slack", "channel_not_found", slackError("channel_not_found"), /channel_not_found/],
  ["slack", "not_in_channel", slackError("not_in_channel"), /not_in_channel/],
  ["slack", "missing_scope", slackError("missing_scope"), /missing_scope/],
  ["discord", "403 on the channel", (url) => (url.includes("/channels/") ? [403, {}] : undefined), /HTTP 403/],
];
for (const [group, name, broken, expected] of BROKEN) {
  test(`${group}: ${name} is refused`, async (t) => {
    const w = world(t);
    w.broken = broken;
    await refused(w, 1, () => w.fromEnv(group), expected);
  });
}

test(".env.local that git does not ignore is refused", async (t) => {
  const w = world(t);
  w.ignored = false;
  await refused(w, 1, () => w.fromEnv("slack"), /git does not confirm/);
});

test("an unwritable .env.local is refused", async (t) => {
  const w = world(t);
  const io = {
    ...fs,
    writeFileSync: () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
  await refused(w, 1, () => w.fromEnv("slack", setupEnv("slack"), { fs: io }), /could not write .*EACCES/);
});

test("a malformed report file is refused and left as it is", async (t) => {
  const w = world(t);
  fs.writeFileSync(w.reportFile, "{ broken");
  await refused(w, 1, () => w.fromEnv("slack"), /not valid JSON/);
});

test("values that would break or inject a line are rejected", async (t) => {
  for (const bad of [`${SLACK}\nEVIL=1`, "OTHER=" + SLACK, `${SLACK}\u0001`, `${SLACK}#x`, `"${SLACK}"`, "a".repeat(513)]) {
    const w = world(t);
    await refused(w, 1, () => w.fromEnv("slack", setupEnv("slack", bad)), /cannot be saved/);
    assert.equal(w.requests.filter((url) => url.includes("auth.test")).length, 0);
  }
  const w = world(t);
  await refused(w, 1, () => w.fromEnv("slack", setupEnv("slack", "")), /\[needs you\] slack: set NIGHTSHIFT_SETUP_SLACK_TOKEN/);
});

test("a re-check that fails after writing restores every byte", async (t) => {
  const w = world(t);
  w.broken = (url) =>
    url.includes("conversations.history") && fs.readFileSync(w.envFile, "utf8").includes(SLACK)
      ? [200, { ok: false, error: "not_in_channel" }]
      : undefined;
  await refused(w, 1, () => w.fromEnv("slack"), /after saving did not pass; the previous files were restored/);
});

test("a file the wizard created is deleted on rollback", async (t) => {
  const w = world(t);
  fs.rmSync(w.envFile);
  w.broken = (url) => (url.includes("auth.test") && fs.existsSync(w.envFile) ? [200, { ok: false }] : undefined);
  assert.equal(await w.fromEnv("slack"), 1, w.text());
  assert.equal(fs.existsSync(w.envFile), false);
});

test("no terminal and no --from-env: needs you, nothing written", async (t) => {
  const w = world(t);
  await refused(w, 1, () => w.setup("discord"), /\[needs you\] discord: there is no terminal/);
});

test("a secret typed at a terminal is never echoed, and backspace works", async (t) => {
  const w = world(t);
  assert.equal(await w.setup("slack", { chunks: [`${SLACK}z\u007f\r`, "C0420000\r"] }), 0, w.text());
  assert.ok(fs.readFileSync(w.envFile, "utf8").includes(`NIGHTSHIFT_SLACK_TOKEN=${SLACK}\r\n`));
  const screen = w.screen.join("");
  assert.ok(!screen.includes("Sl3m") && !screen.includes("\b"), "no character of the secret is echoed");
  assert.ok(screen.includes("C0420000"), "an id is echoed");
  assert.equal(w.input.raw.at(-1), false);
});

test("Telegram offers recent chats by type and id only", async (t) => {
  const w = world(t);
  assert.equal(await w.setup("telegram", { chunks: [`${TELEGRAM}\r`, "\r", "1\r"] }), 0, w.text());
  const offered = w.lines.filter((line) => /^ {2}\d+\. (?:private|group|supergroup|channel) /.test(line));
  assert.deepEqual(offered, ["  1. private 4242"]);
  assert.doesNotMatch(w.text(), /private words|someone|secret title/);
  assert.equal(JSON.parse(fs.readFileSync(w.reportFile, "utf8")).telegram.chatId, "4242");
  assert.ok(!w.requests.some((url) => url.includes("sendMessage")));
});

test("three wrong tokens at a terminal end the group with nothing written", async (t) => {
  const w = world(t);
  const chunks = [1, 2, 3].map(() => `${SLACK}x\r`);
  await refused(w, 1, () => w.setup("slack", { chunks }), /was not accepted; nothing was saved/);
  assert.equal(chunks.length, 0);
});

test("--reconfigure asks again although the group works", async (t) => {
  const w = world(t);
  assert.equal(await w.fromEnv("slack"), 0, w.text());
  w.env = {};
  const chunks = [`${SLACK}\r`, "\r"];
  assert.equal(await w.setup("slack", { chunks, flags: { reconfigure: true } }), 0, w.text());
  assert.equal(chunks.length, 0);
});

test("Ctrl-C at a prompt writes nothing and exits 130", async (t) => {
  for (const chunks of [["xo\u0003"], [`${SLACK}\r`, "C04\u0003"]]) {
    const w = world(t);
    await refused(w, 130, () => w.setup("slack", { chunks }), /interrupted/);
    assert.equal(w.input.raw.at(-1), false);
  }
});

test("canary: a secret appears nowhere but .env.local", async (t) => {
  const canary = "xo" + "xb-" + "Cn9r".repeat(7);
  const echoing = () => [200, { ok: false, error: canary, description: canary }];
  for (const start of [
    (w) => w.fromEnv("slack", setupEnv("slack", canary)),
    (w) => w.setup("slack", { chunks: [`${canary}\r`, "\r"] }),
  ]) {
    const w = world(t);
    w.broken = echoing;
    assert.equal(await start(w), 1, w.text());
    assert.ok(!w.text().includes("Cn9r"), "not in any output");
    assert.ok(!w.screen.join("").includes("Cn9r"), "not echoed one character at a time");
    for (const bytes of w.bytes()) assert.ok(!bytes.includes("Cn9r"));
    assert.deepEqual(fs.readdirSync(w.home).sort(), [".env.local", "ops"]);
  }
  const w = world(t);
  w.broken = () => [200, { ok: true }];
  assert.equal(await w.fromEnv("slack", setupEnv("slack", canary)), 0, w.text());
  assert.ok(!w.text().includes("Cn9r"));
  assert.ok(fs.readFileSync(w.envFile, "utf8").includes(canary));
  assert.ok(!fs.readFileSync(w.reportFile, "utf8").includes("Cn9r"));
});

test("manual groups print every step and write nothing", async (t) => {
  const w = world(t);
  await refused(w, 1, () => w.setup(["tirion", "omega", "sonar"]), /setup incomplete: 3 groups need you or failed/);
  for (const step of [...TIRION_STEPS, ...OMEGA_STEPS, ...sonarSteps(null)]) assert.ok(w.lines.includes(step), step);
  assert.match(TIRION_STEPS.join("\n"), /claude auth login[\s\S]*ANTHROPIC_API_KEY[\s\S]*tirion doctor/);
  assert.match(OMEGA_STEPS.join("\n"), /npm install -g @future-agi\/omega[\s\S]*claude-code[\s\S]*omega --version/);
  assert.match(sonarSteps("a/b").join("\n"), /github\.com\/a\/b\/settings\/secrets\/actions/);
});

test("github without a client id prints the OAuth App steps", async (t) => {
  const w = world(t);
  await refused(w, 1, () => w.setup("github"), /Enable Device Flow[\s\S]*NIGHTSHIFT_GITHUB_CLIENT_ID/);
});

test("Google groups are not in this version, and unknown groups are a usage error", async (t) => {
  const w = world(t);
  for (const group of ["google", "gmail", "calendar"]) assert.equal(await w.setup(group), 2);
  assert.match(w.text(), /not in this version/);
  await assert.rejects(w.setup("nope"), /valid groups: tirion, omega, sonar, github, telegram, slack, discord/);
});
