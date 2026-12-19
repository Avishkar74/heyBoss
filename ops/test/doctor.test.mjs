// The doctor, with every dependency injected: no network, no real tirion, omega or git.
// Each fake token is built by concatenation, so no token-shaped literal is in the repository.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { doctorCommand } from "../cli.mjs";
import { versionIn } from "../doctor/engines.mjs";
import { CHECKS, diagnose, renderText } from "../doctor/index.mjs";
import { withoutTrailingSlashes } from "../doctor/project.mjs";
import { withoutUrls } from "../doctor/result.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const NOW = Date.UTC(2026, 11, 19);

const GITHUB = "gh" + "p_" + "Gh7k".repeat(9);
const TELEGRAM = "987654321" + ":" + "Tg5q".repeat(9);
const SLACK = "xo" + "xb-" + "Sl3m".repeat(6);
const DISCORD = "Dc9w".repeat(6) + "." + "Dc9wDc" + "." + "Dc9w".repeat(8);
const SONAR = "Sn2r".repeat(10);
const GOOGLE_SECRET = "Gs4t".repeat(8);

const PROFILE_DETAIL = "profile claude-plan (claude_code): Claude Code is signed in with your Pro plan";

const tirionReport = (checks, extra = {}) =>
  JSON.stringify({ schema: 1, command: "doctor.report", data: { ok: true, version: "0.5.0", checks }, ...extra });

const signedIn = () => [{ name: "provider:claude-plan", status: "ok", detail: PROFILE_DETAIL, version: "2.1.351" }];

const exited = (code, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false });

const answer = (status, body, headers = {}) => ({ status, body, headers });

function write(root, file, content) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

/** A machine where everything works; a test breaks one part of it before calling diagnose. */
function world(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doctor-home-")));
  const homedir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-user-"));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(homedir, { recursive: true, force: true });
  });

  const w = {
    home,
    homedir,
    processEnv: {},
    settings: {
      NIGHTSHIFT_GITHUB_TOKEN: GITHUB,
      NIGHTSHIFT_TELEGRAM_TOKEN: TELEGRAM,
      NIGHTSHIFT_SLACK_TOKEN: SLACK,
      NIGHTSHIFT_DISCORD_TOKEN: DISCORD,
      NIGHTSHIFT_GOOGLE_CLIENT_ID: "client-id",
      NIGHTSHIFT_GOOGLE_CLIENT_SECRET: GOOGLE_SECRET,
      SONAR_TOKEN: SONAR,
    },
    report: { telegram: { chatId: "42" }, slack: { channelId: "C042" }, discord: { channelId: "4242" }, userId: "tester" },
    tirion: exited(0, tirionReport(signedIn())),
    version: exited(0, "1.4.2\n"),
    launcher: { cmd: "node", prefix: ["omega-launch.cjs"] },
    origin: "https://github.com/acme/app.git",
    probeAnswer: { ok: true, providerId: "claude-code:claude-opus-5-5" },
    record: { accessToken: "old-access-" + "a".repeat(12), refreshToken: "refresh-" + "r".repeat(12), expiresAt: NOW + 3_600_000 },
    calls: { fetch: [], run: [], sent: [] },
    routes: {
      "api/components/show": answer(200, { component: { key: "acme_app" } }),
      "api/project_branches/list": answer(200, { branches: [{ name: "main", analysisDate: "2026-12-18T01:00:00+0000" }] }),
      "actions/secrets/SONAR_TOKEN": answer(200, { name: "SONAR_TOKEN" }),
      "api/authentication/validate": answer(200, { valid: true }),
      "api.github.com/user": answer(200, { login: "octo" }, { "x-oauth-scopes": "repo, read:org" }),
      "/getMe": answer(200, { ok: true, result: { username: "night_bot" } }),
      "/getChat": answer(200, { ok: true, result: { title: "private title" } }),
      "api/auth.test": answer(200, { ok: true }),
      "api/conversations.history": answer(200, { ok: true, messages: [] }),
      "users/@me": answer(200, { id: "1" }),
      "channels/4242/messages": answer(200, []),
      "oauth2.googleapis.com/token": answer(200, { access_token: "new-access-" + "n".repeat(12), expires_in: 3600 }),
      "users/me/profile": answer(200, { emailAddress: "someone@example.invalid" }),
      "calendars/primary": answer(200, { summary: "private calendar" }),
    },
  };

  write(home, "ops/nightshift.config.json", { tirion: { provider: "claude-plan" } });
  write(home, "sonar-project.properties", "sonar.organization=acme\nsonar.projectKey=acme_app\n");
  write(
    home,
    ".github/workflows/sonar.yml",
    "steps:\n  - uses: SonarSource/sonarqube-scan-action@v7\n    env:\n      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}\n",
  );
  w.connection = {
    github: {
      login: "octo",
      repo: { fullName: "acme/app" },
      localPath: home,
      testCommand: "npm test",
      installCommand: null,
      protectedPaths: ["test/"],
      neverExemptPaths: [],
    },
  };
  write(home, ".nightshift/connection.json", w.connection);
  write(homedir, ".omega/config.json", { backend: "claude-code", model: "claude-sonnet-5-5", other: "ignored" });

  w.deps = () => ({
    env: w.processEnv,
    homedir,
    now: () => NOW,
    resolveLauncher: () => w.launcher,
    createAdvisor: () => ({ ask: async () => w.probeAnswer }),
    store: { get: () => w.record, put: (...args) => w.calls.sent.push(args) },
    run: async (cmd, args, options) => {
      w.calls.run.push({ cmd, args, options });
      if (cmd === "tirion") return w.tirion;
      if (args.includes("--version")) return w.version;
      if (args.includes("--show-toplevel")) return exited(0, `${home}\n`);
      return w.origin === null ? exited(2) : exited(0, `${w.origin}\n`);
    },
    fetch: async (url, init = {}) => {
      w.calls.fetch.push({ url: String(url), method: init.method ?? "GET" });
      const found = Object.entries(w.routes).find(([part]) => String(url).includes(part));
      assert.ok(found, `unexpected request to route ${new URL(url).pathname.split("/").at(-1)}`);
      const reply = found[1];
      if (reply instanceof Error) throw reply;
      return { status: reply.status, json: async () => reply.body, headers: { get: (name) => reply.headers[name] ?? null } };
    },
  });

  w.prepare = () => {
    write(home, ".env.local", Object.entries(w.settings).map(([key, value]) => `${key}=${value}`).join("\n"));
    write(home, "ops/nightshift.report.json", w.report);
  };
  w.diagnose = async (options = {}) => {
    w.prepare();
    return diagnose({ home, ...options }, w.deps());
  };
  return w;
}

const resultOf = (report, id) => report.results.find((result) => result.id === id);

async function assertCheck(w, id, status, detail, fix, options) {
  const found = resultOf(await w.diagnose(options), id);
  assert.equal(found.status, status, `${id}: ${found.detail}`);
  if (detail instanceof RegExp) assert.match(found.detail, detail);
  else if (detail !== undefined) assert.equal(found.detail, detail);
  if (fix instanceof RegExp) assert.match(found.fix, fix);
  else if (fix !== undefined) assert.equal(found.fix, fix);
  return found;
}

test("a healthy machine: every check is ok with its exact detail", async (t) => {
  const w = world(t);
  const report = await w.diagnose({ probe: true });
  assert.deepEqual(Object.fromEntries(report.results.map((r) => [r.id, `${r.status}: ${r.detail}`])), {
    "tirion-provider": `ok: Tirion 0.5.0, provider claude-plan: ${PROFILE_DETAIL}`,
    "omega-launcher": "ok: omega 1.4.2 starts",
    "omega-backend": "ok: omega is configured for the claude-code backend (the Claude Code sign-in); model is claude-sonnet-5-5",
    "omega-plan": "ok: omega answers on the same Claude plan: answered by claude-code:claude-opus-5-5",
    "sonar-properties": "ok: projectKey acme_app, organization acme",
    "sonar-workflow": "ok: .github/workflows/sonar.yml runs SonarSource/sonarqube-scan-action with secrets.SONAR_TOKEN",
    "sonar-project": "ok: project acme_app exists on https://sonarcloud.io",
    "sonar-analysis": "ok: branch main was analysed at 2026-12-18T01:00:00+0000",
    "sonar-secret": "ok: acme/app has the Actions secret SONAR_TOKEN",
    "sonar-token": "ok: the local SONAR_TOKEN is valid",
    "github-token": "ok: NIGHTSHIFT_GITHUB_TOKEN is set",
    "github-auth": "ok: signed in as octo (scopes: repo, read:org)",
    "github-connection": "ok: the connection file is valid and names acme/app",
    "github-clone": "ok: the local clone's origin is acme/app",
    "telegram-config": "ok: the bot token and chat id are set",
    "telegram-bot": "ok: the bot @night_bot answers",
    "telegram-chat": "ok: the bot can see the configured chat",
    "slack-auth": "ok: the Slack token is accepted",
    "slack-history": "ok: the configured channel's history is readable",
    "discord-auth": "ok: the Discord bot token is accepted",
    "discord-channel": "ok: the configured channel's messages are readable",
    gmail: "ok: reachable",
    calendar: "ok: reachable",
  });
  assert.equal(report.results.length, CHECKS.length);
  assert.equal(report.summary.exitCode, 0);
  assert.match(report.summary.message, /23 ok, 0 fail, 0 unchecked, 0 off - everything checked passed$/);

  const tirion = w.calls.run.find((call) => call.cmd === "tirion");
  assert.deepEqual(tirion.args, ["doctor", "--json", "--no-update-check", "--no-repo-profile", "--only", "provider"]);
  assert.equal(tirion.options.timeoutMs, 60_000);
  assert.ok(!w.calls.fetch.some((call) => call.url.includes("sendMessage")), "the doctor sends nothing");
  assert.equal(w.calls.fetch.filter((call) => call.url.includes("oauth2")).length, 1, "one forced refresh");
  assert.equal(w.calls.sent.length, 1, "the refreshed token is stored");
  const text = renderText(report) + JSON.stringify(report);
  for (const secret of [GITHUB, TELEGRAM, SLACK, DISCORD, SONAR, GOOGLE_SECRET, "someone@example", "private title", "private calendar"]) {
    assert.ok(!text.includes(secret));
  }
});

test("tirion: every failure has its own fix", async (t) => {
  const w = world(t);
  const bad = async (result, detail, fix) => {
    w.tirion = result;
    await assertCheck(w, "tirion-provider", "fail", detail, fix);
  };
  await bad(exited(-1, "", "spawn tirion ENOENT"), "tirion was not found on PATH", /^install Tirion, then rerun/);
  await bad(exited(3, "", "boom"), /exit code 3\): boom$/, /`tirion doctor --json/);
  await bad(exited(0, "not json"), /exit code 0\): not json$/, /tirion doctor/);
  await bad(exited(0, tirionReport(signedIn(), { schema: 2 })), /no usable report/, /tirion doctor/);
  await bad(exited(0, tirionReport(signedIn(), { command: "other" })), /no usable report/, /tirion doctor/);
  await bad({ ...exited(-2), timedOut: true }, /timed out after 60 s/, /tirion doctor/);
  await bad(exited(0, tirionReport([])), "Tirion reported no provider check for profile claude-plan", /`tirion providers list`/);
  const provider = (status, detail) => exited(0, tirionReport([{ name: "provider:claude-plan", status, detail }]));
  await bad(provider("warn", "no credentials"), /no credentials/, /`claude auth login`.*`tirion doctor`/);
  await bad(provider("ok", "a key is configured"), /a key is configured/, /claude auth login/);
  await bad(provider("ok", "Claude Code isn't signed in"), /isn't signed in/, /claude auth login/);

  const signedOut = { name: "provider:claude-plan", status: "fail", detail: "Claude Code is not signed in" };
  w.tirion = exited(1, tirionReport([signedOut]));
  const found = await assertCheck(w, "tirion-provider", "fail", /: Claude Code is not signed in$/, /claude auth login.*`tirion doctor`/);
  assert.doesNotMatch(found.detail, /no usable report/);
  const other = { name: "provider:other", status: "fail", detail: "no key" };
  await bad(exited(1, tirionReport([...signedIn(), other])), /another problem \(exit code 1\): check provider:other$/, /`tirion doctor`/);
  await bad(exited(1, tirionReport(signedIn())), /another problem.*names no failing check/, /`tirion doctor`/);

  w.tirion = exited(0, tirionReport(signedIn()));
  await assertCheck(w, "tirion-provider", "ok", /provider claude-plan/);
  w.processEnv = { ANTHROPIC_API_KEY: "k".repeat(20) };
  await assertCheck(w, "tirion-provider", "fail", /metered key/, /Remove-Item Env:ANTHROPIC_API_KEY.*user environment variables/);
  w.processEnv = {};
  write(w.home, "ops/nightshift.config.json", {});
  await assertCheck(w, "tirion-provider", "fail", /names no Tirion provider/, /tirion\.provider in ops\/nightshift\.config\.json/);
});

test("omega: launcher and backend failures", async (t) => {
  const w = world(t);
  w.launcher = null;
  await assertCheck(w, "omega-launcher", "fail", "the omega launcher was not found", /npm install -g @future-agi\/omega.*omega --version/);
  w.launcher = { cmd: "node", prefix: [] };
  w.version = exited(1);
  await assertCheck(w, "omega-launcher", "fail", /exit code 1/, /omega --version/);
  w.version = exited(0, "hello");
  await assertCheck(w, "omega-launcher", "fail", /exit code 0/, /npm install -g/);

  write(w.homedir, ".omega/config.json", { backend: "api", model: "m1" });
  await assertCheck(w, "omega-backend", "fail", "omega's backend is api, not claude-code; model is m1", /`omega config`.*"backend": "claude-code"/);
  write(w.homedir, ".omega/config.json", "{broken");
  await assertCheck(w, "omega-backend", "fail", /missing or is not valid JSON/, /omega config/);
  fs.rmSync(path.join(w.homedir, ".omega"), { recursive: true });
  await assertCheck(w, "omega-backend", "fail", /missing/, /config\.json and set/);
});

test("omega-plan is never ok by inference", async (t) => {
  const w = world(t);
  await assertCheck(w, "omega-plan", "unchecked", /a configured backend is not proof/, /doctor --probe.*one short turn/);
  w.probeAnswer = { ok: true, providerId: "" };
  await assertCheck(w, "omega-plan", "fail", /no providerId/, /claude auth login.*--probe/, { probe: true });
  w.probeAnswer = { ok: false, error: "omega exited with code 2" };
  await assertCheck(w, "omega-plan", "fail", /omega exited with code 2/, /claude auth status/, { probe: true });
  w.probeAnswer = undefined;
  await assertCheck(w, "omega-plan", "fail", /probe turn failed/, /--probe/, { probe: true });
});

test("sonar: the files", async (t) => {
  const w = world(t);
  write(w.home, "sonar-project.properties", "sonar.organization=acme\n");
  await assertCheck(w, "sonar-properties", "fail", "sonar-project.properties has no sonar.projectKey", "add sonar.projectKey=<value> to sonar-project.properties");
  await assertCheck(w, "sonar-project", "unchecked", /no sonar\.projectKey/);
  write(w.home, "sonar-project.properties", "sonar.projectKey=acme_app\n");
  await assertCheck(w, "sonar-properties", "fail", /no sonar\.organization/, /add sonar\.organization=/);
  fs.rmSync(path.join(w.home, "sonar-project.properties"));
  await assertCheck(w, "sonar-properties", "fail", /missing or unreadable/, /^create sonar-project\.properties/);

  const workflow = ".github/workflows/sonar.yml";
  write(w.home, workflow, "steps:\n  - uses: SonarSource/sonarqube-scan-action@v7\n  # secrets.SONAR_TOKEN\n");
  await assertCheck(w, "sonar-workflow", "fail", `${workflow} does not reference secrets.SONAR_TOKEN`, /scan step in \.github\/workflows\/sonar\.yml/);
  write(w.home, workflow, "steps:\n  - run: npm test\n");
  await assertCheck(w, "sonar-workflow", "fail", /no workflow under \.github\/workflows uses/, /uses: SonarSource\/sonarqube-scan-action@v7/);
  fs.rmSync(path.join(w.home, ".github"), { recursive: true });
  await assertCheck(w, "sonar-workflow", "fail", /no workflow/, /sonar\.yml/);
});

test("sonar: the project, its analysis, the repo secret and the local token", async (t) => {
  const w = world(t);
  const route = async (key, reply, id, status, detail, fix) => {
    const before = w.routes[key];
    w.routes[key] = reply;
    await assertCheck(w, id, status, detail, fix);
    w.routes[key] = before;
  };
  const show = "api/components/show";
  await route(show, answer(404), "sonar-project", "fail", /acme_app does not exist/, /create the project in SonarQube Cloud \(import the repository\)/);
  await route(show, answer(403), "sonar-project", "unchecked", /HTTP 403/);
  await route(show, answer(503), "sonar-project", "unchecked", /HTTP 503/);
  await route(show, new Error("down"), "sonar-project", "unchecked", /could not reach SonarQube: down/);

  const branches = "api/project_branches/list";
  await route(branches, answer(200, { branches: [{ name: "main" }] }), "sonar-analysis", "fail", "no analysis yet", /push a branch so the workflow runs/);
  await route(branches, answer(404), "sonar-analysis", "fail", /does not exist/, /import the repository/);
  await route(branches, answer(401), "sonar-analysis", "unchecked", /HTTP 401/);

  const secret = "actions/secrets/SONAR_TOKEN";
  const page = /https:\/\/github\.com\/acme\/app\/settings\/secrets\/actions/;
  await route(secret, answer(404), "sonar-secret", "fail", /no Actions secret SONAR_TOKEN/, page);
  await route(secret, answer(401), "sonar-secret", "unchecked", /HTTP 401/, page);
  await route(secret, answer(403), "sonar-secret", "unchecked", /HTTP 403/, page);

  const validate = "api/authentication/validate";
  await route(validate, answer(200, { valid: false }), "sonar-token", "fail", /not accepted/, /account\/security.*SONAR_TOKEN/);
  await route(validate, answer(401), "sonar-token", "fail", /not accepted/, /SONAR_TOKEN/);
  await route(validate, new Error("down"), "sonar-token", "unchecked", /could not reach/);

  delete w.settings.SONAR_TOKEN;
  await assertCheck(w, "sonar-token", "off", "not configured (optional)", /only CI needs it/);
  delete w.settings.NIGHTSHIFT_GITHUB_TOKEN;
  await assertCheck(w, "sonar-secret", "unchecked", /no NIGHTSHIFT_GITHUB_TOKEN/, page);
  fs.rmSync(path.join(w.home, ".nightshift"), { recursive: true });
  w.origin = null;
  await assertCheck(w, "sonar-secret", "unchecked", /repository is unknown/, /connect github/);
});

test("github: token, account, connection file and clone", async (t) => {
  const w = world(t);
  const user = "api.github.com/user";
  const reauth = "run `node ops/cli.mjs connect github --reauth`";
  w.routes[user] = answer(200, { login: "octo" }, { "x-oauth-scopes": "read:org" });
  await assertCheck(w, "github-auth", "fail", "octo's token lacks the repo scope (scopes: read:org)", reauth);
  w.routes[user] = answer(401);
  await assertCheck(w, "github-auth", "fail", /HTTP 401/, reauth);
  w.routes[user] = answer(502);
  await assertCheck(w, "github-auth", "unchecked", /could not reach GitHub/);
  w.routes[user] = new Error("down");
  await assertCheck(w, "github-auth", "unchecked", /could not reach GitHub/);

  delete w.settings.NIGHTSHIFT_GITHUB_TOKEN;
  await assertCheck(w, "github-token", "fail", "NIGHTSHIFT_GITHUB_TOKEN is not set", /Register the GitHub OAuth App.*connect github/);
  await assertCheck(w, "github-auth", "unchecked", /no token/);
  w.settings.NIGHTSHIFT_GITHUB_CLIENT_ID = "Iv1.abc";
  const found = await assertCheck(w, "github-token", "fail", undefined, /^run `node ops\/cli\.mjs connect github`/);
  assert.doesNotMatch(found.fix, /Register/);

  w.connection.github.testCommand = 7;
  write(w.home, ".nightshift/connection.json", w.connection);
  await assertCheck(w, "github-connection", "fail", /github\.testCommand/, /delete .*connection\.json.*connect github/);
  await assertCheck(w, "github-clone", "unchecked", /no valid connection file/);
  write(w.home, ".nightshift/connection.json", "{oops");
  await assertCheck(w, "github-connection", "fail", /is not a connection file/, /connect github/);
  fs.rmSync(path.join(w.home, ".nightshift"), { recursive: true });
  await assertCheck(w, "github-connection", "fail", /there is no connection file/, "run `node ops/cli.mjs connect github`");

  w.connection.github.testCommand = "npm test";
  write(w.home, ".nightshift/connection.json", w.connection);
  w.origin = "https://github.com/other/fork.git";
  await assertCheck(w, "github-clone", "fail", /origin is other\/fork, the chosen repository is acme\/app/, /remote set-url origin https:\/\/github\.com\/acme\/app\.git.*--local/);
});

test("telegram: config, getMe and getChat", async (t) => {
  const w = world(t);
  w.routes["/getChat"] = answer(400, { ok: false, description: "chat not found" });
  await assertCheck(w, "telegram-chat", "fail", "the bot cannot see that chat", /message the bot from that chat once, or fix the chat id/);
  w.routes["/getChat"] = answer(401, { ok: false });
  await assertCheck(w, "telegram-chat", "fail", /rejected the bot token/, /NIGHTSHIFT_TELEGRAM_TOKEN/);
  w.routes["/getMe"] = answer(401, { ok: false });
  await assertCheck(w, "telegram-bot", "fail", /rejected the bot token/, /@BotFather/);
  w.routes["/getMe"] = new Error(`fetch https://api.telegram.org/bot${TELEGRAM}/getMe failed`);
  await assertCheck(w, "telegram-bot", "unchecked", "could not reach Telegram: fetch <url> failed");

  w.report.telegram = {};
  await assertCheck(w, "telegram-config", "fail", "missing telegram.chatId", /telegram\.chatId in ops\/nightshift\.report\.json/);
  await assertCheck(w, "telegram-chat", "unchecked", /missing/);
  delete w.settings.NIGHTSHIFT_TELEGRAM_TOKEN;
  await assertCheck(w, "telegram-config", "fail", /NIGHTSHIFT_TELEGRAM_TOKEN and telegram\.chatId/, /BotFather.*\.env\.local/);
  await assertCheck(w, "telegram-bot", "unchecked", "there is no bot token");
});

test("slack: each API error has its own fix, and no token means off", async (t) => {
  const w = world(t);
  const fixes = {
    invalid_auth: /OAuth & Permissions.*NIGHTSHIFT_SLACK_TOKEN/,
    not_in_channel: /\/invite/,
    channel_not_found: /slack\.channelId in ops\/nightshift\.report\.json/,
    missing_scope: /channels:history.*reinstall/,
  };
  for (const [code, fix] of Object.entries(fixes)) {
    w.routes["api/conversations.history"] = answer(200, { ok: false, error: code });
    await assertCheck(w, "slack-history", "fail", `conversations.history failed (${code})`, fix);
  }
  w.routes["api/auth.test"] = answer(200, { ok: false, error: "invalid_auth" });
  await assertCheck(w, "slack-auth", "fail", "auth.test failed (invalid_auth)", fixes.invalid_auth);
  w.routes["api/auth.test"] = answer(429);
  await assertCheck(w, "slack-auth", "unchecked", /HTTP 429/);
  w.report.slack = {};
  await assertCheck(w, "slack-history", "fail", /no channel/, /slack\.channelId/);
  delete w.settings.NIGHTSHIFT_SLACK_TOKEN;
  await assertCheck(w, "slack-auth", "off", undefined, /NIGHTSHIFT_SLACK_TOKEN/);
  await assertCheck(w, "slack-history", "off", undefined, /slack\.channelId/);
});

test("discord: 401, 403 and 404 each get their own fix", async (t) => {
  const w = world(t);
  const fixes = { 401: /reset the bot token.*NIGHTSHIFT_DISCORD_TOKEN/, 403: /View Channel and Read Message History/, 404: /discord\.channelId/ };
  for (const [status, fix] of Object.entries(fixes)) {
    w.routes["channels/4242/messages"] = answer(Number(status));
    await assertCheck(w, "discord-channel", "fail", `reading the channel failed (HTTP ${status})`, fix);
    w.routes["users/@me"] = answer(Number(status));
    await assertCheck(w, "discord-auth", "fail", `the bot sign-in failed (HTTP ${status})`, fix);
  }
  w.report.discord = {};
  await assertCheck(w, "discord-channel", "fail", /no channel/, /discord\.channelId/);
  delete w.settings.NIGHTSHIFT_DISCORD_TOKEN;
  await assertCheck(w, "discord-auth", "off", undefined, /NIGHTSHIFT_DISCORD_TOKEN/);
});

test("gmail and calendar: configuration, grant and scope", async (t) => {
  const w = world(t);
  const step = /Google connect step/;
  for (const [id, route, scope] of [["gmail", "users/me/profile", /gmail\.readonly/], ["calendar", "calendars/primary", /calendar\.readonly/]]) {
    const healthy = w.routes[route];
    w.routes[route] = answer(403);
    await assertCheck(w, id, "fail", scope, step);
    w.routes[route] = answer(401);
    await assertCheck(w, id, "fail", /revoked/, step);
    w.routes[route] = answer(500);
    await assertCheck(w, id, "unchecked", /HTTP 500/);
    w.routes[route] = healthy;
  }
  w.routes["oauth2.googleapis.com/token"] = answer(400, { error: "invalid_grant" });
  await assertCheck(w, "gmail", "fail", /revoked or has expired/, step);
  w.routes["oauth2.googleapis.com/token"] = answer(401, { error: "invalid_client" });
  await assertCheck(w, "calendar", "fail", /invalid_client/, /apis\/credentials.*NIGHTSHIFT_GOOGLE_CLIENT_SECRET/);
  w.record = null;
  await assertCheck(w, "gmail", "fail", "no stored Google connection for this user", step);
  delete w.report.userId;
  await assertCheck(w, "gmail", "fail", /no user is named/, /--user <id>/);
  delete w.settings.NIGHTSHIFT_GOOGLE_CLIENT_SECRET;
  await assertCheck(w, "calendar", "fail", /NIGHTSHIFT_GOOGLE_CLIENT_SECRET is missing/, "set NIGHTSHIFT_GOOGLE_CLIENT_SECRET in .env.local");
  delete w.settings.NIGHTSHIFT_GOOGLE_CLIENT_ID;
  await assertCheck(w, "gmail", "off", undefined, /NIGHTSHIFT_GOOGLE_CLIENT_ID and NIGHTSHIFT_GOOGLE_CLIENT_SECRET/);
});

test("--offline: every network check is unchecked and nothing is requested", async (t) => {
  const w = world(t);
  const report = await w.diagnose({ offline: true, probe: true });
  const network = [
    "omega-plan", "sonar-project", "sonar-analysis", "sonar-secret", "sonar-token", "github-auth",
    "telegram-bot", "telegram-chat", "slack-auth", "slack-history", "discord-auth", "discord-channel", "gmail", "calendar",
  ];
  for (const id of network) {
    assert.deepEqual([resultOf(report, id).status, resultOf(report, id).detail], ["unchecked", "offline"], id);
  }
  for (const id of ["tirion-provider", "omega-launcher", "omega-backend", "sonar-properties", "sonar-workflow"]) {
    assert.equal(resultOf(report, id).status, "ok", id);
  }
  assert.equal(w.calls.fetch.length, 0);
  const tirion = w.calls.run.find((call) => call.cmd === "tirion");
  assert.deepEqual(tirion.args, ["doctor", "--json", "--no-update-check", "--no-repo-profile", "--only", "provider"]);
  assert.doesNotMatch(report.summary.message, /everything checked passed/);
});

test("a check that throws, returns nothing or returns an unknown status fails, and the rest still run", async (t) => {
  const w = world(t);
  w.prepare();
  const check = (id, run) => ({ id, group: "tirion", required: true, run });
  const checks = [
    check("throws", async () => {
      throw new Error("secret detail");
    }),
    check("nothing", async () => undefined),
    check("green", async () => ({ status: "green", detail: "fine" })),
    check("after", async () => ({ status: "ok", detail: "still ran", fix: null })),
  ];
  const report = await diagnose({ home: w.home }, { ...w.deps(), checks });
  assert.deepEqual(report.results.map((r) => r.status), ["fail", "fail", "fail", "ok"]);
  for (const result of report.results.slice(0, 3)) {
    assert.match(result.detail, new RegExp(`^internal error in check ${result.id}: `));
    assert.match(result.fix, /doctor --only tirion/);
  }
  assert.ok(!JSON.stringify(report).includes("secret detail"));
  assert.equal(report.summary.exitCode, 1);
  assert.doesNotMatch(report.summary.message, /everything checked passed/);
});

test("exit codes, --strict, --json and the printed lines", async (t) => {
  const w = world(t);
  const lines = [];
  const command = async (flags) => {
    w.prepare();
    lines.length = 0;
    return doctorCommand({ flags, home: w.home }, { ...w.deps(), log: (line) => lines.push(line) });
  };
  assert.equal(await command({}), 0, "one unchecked check is not a failure");
  assert.match(lines[0], /\[not checked\] omega\/omega-plan: .*\n {4}to check: /);
  assert.match(lines[0], /0 fail, 1 unchecked, 0 off - 1 not checked$/);
  assert.equal(await command({ strict: true }), 1);
  delete w.settings.NIGHTSHIFT_SLACK_TOKEN;
  assert.equal(await command({ probe: true, strict: true }), 0, "off is fine");
  assert.match(lines[0], /\[off\] slack\/slack-auth: not configured \(optional\) - set /);
  assert.match(lines[0], /everything checked passed$/);
  w.launcher = null;
  assert.equal(await command({ only: ["omega"] }), 1);
  assert.match(lines[0], /^\[FAIL\] omega\/omega-launcher: the omega launcher was not found\n {4}fix: /);
  assert.equal(await command({ only: ["omega", "github"], json: true }), 1);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual([...new Set(parsed.results.map((r) => r.group))], ["omega", "github"]);
  assert.deepEqual(Object.keys(parsed.results[0]), ["id", "group", "required", "status", "detail", "fix"]);
  assert.match(renderText(parsed), /^[\n\u0020-\u007E]+$/);
});

test("every text line names its group and check id, for all four statuses", () => {
  const results = [
    { id: "project-exists", group: "sonar", status: "ok", detail: "it exists", fix: null },
    { id: "channel", group: "slack", status: "fail", detail: "no channel", fix: "set it" },
    { id: "plan", group: "omega", status: "unchecked", detail: "offline", fix: "go online" },
    { id: "profile", group: "gmail", status: "off", detail: "not configured (optional)", fix: "enable it" },
  ];
  assert.equal(
    renderText({ results, summary: { message: "summary: done" } }),
    [
      "[ok] sonar/project-exists: it exists",
      "[FAIL] slack/channel: no channel",
      "    fix: set it",
      "[not checked] omega/plan: offline",
      "    to check: go online",
      "[off] gmail/profile: not configured (optional) - enable it",
      "summary: done",
    ].join("\n"),
  );
});

function quickly(run) {
  const started = performance.now();
  const value = run();
  const took = performance.now() - started;
  assert.ok(took < 200, `took ${Math.round(took)} ms`);
  return value;
}

test("the version is read out of the launcher's output in linear time", () => {
  assert.equal(versionIn("omega 1.4.2\n"), "1.4.2");
  assert.equal(versionIn("v10.20.30-rc.1+build_5 (x)"), "10.20.30-rc.1+build_5");
  assert.equal(versionIn("1.2 then 3..4.5.6 then 7.8.9."), "4.5.6");
  assert.equal(versionIn("a1.2.3.4"), "1.2.3.4");
  assert.equal(versionIn("no version 1.2.x .3"), undefined);
  assert.equal(versionIn(""), undefined);
  const digits = "1".repeat(100_000);
  assert.equal(quickly(() => versionIn(digits)), undefined);
  assert.equal(quickly(() => versionIn(`${digits}.${digits}`)), undefined);
  const dotted = "1.".repeat(50_000);
  assert.equal(quickly(() => versionIn(dotted)), dotted);
  assert.equal(quickly(() => versionIn("a".repeat(100_000))), undefined);
  assert.equal(quickly(() => versionIn("/".repeat(100_000))), undefined);
});

test("trailing slashes are cut from a host in linear time", () => {
  assert.equal(withoutTrailingSlashes("https://sonarcloud.io"), "https://sonarcloud.io");
  assert.equal(withoutTrailingSlashes("https://sonar.test/base///"), "https://sonar.test/base");
  assert.equal(withoutTrailingSlashes("///"), "");
  const slashes = "/".repeat(100_000);
  assert.equal(quickly(() => withoutTrailingSlashes(slashes)), "");
  assert.equal(quickly(() => withoutTrailingSlashes(`${slashes}x`)), `${slashes}x`);
  const digits = "1.".repeat(50_000);
  assert.equal(quickly(() => withoutTrailingSlashes(digits)), digits);
  const letters = "a".repeat(100_000);
  assert.equal(quickly(() => withoutTrailingSlashes(letters)), letters);
});

test("URLs are removed from an error text in linear time", () => {
  assert.equal(withoutUrls("request to https://api.test/bot1/getMe failed"), "request to <url> failed");
  assert.equal(withoutUrls("(HTTP://a.test) 9ws://b\nftp://c d://e://f"), "(<url> 9<url>\n<url> <url>");
  assert.equal(withoutUrls("://a http:// 1://b x:/y"), "://a http:// 1://b x:/y");
  assert.equal(withoutUrls("://http://a"), "://<url>");
  for (const text of ["a".repeat(100_000), "1.".repeat(50_000), "/".repeat(100_000)]) {
    assert.equal(quickly(() => withoutUrls(text)), text);
  }
  assert.equal(quickly(() => withoutUrls(`${"a".repeat(100_000)}://x`)), "<url>");
});

test("every check id is kebab-case and unique within its group", () => {
  for (const check of CHECKS) assert.match(check.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `group ${check.group}`);
  const names = CHECKS.map((check) => `${check.group}/${check.id}`);
  assert.deepEqual(names, [...new Set(names)]);
});

test("an unknown --only group is a usage error naming the valid ones", () => {
  const result = spawnSync(process.execPath, [CLI, "doctor", "--only", "nope"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /valid groups: tirion, omega, sonar, github, telegram, slack, discord, gmail, calendar/);
});

test("canary: no part of a token reaches the text or the JSON", async (t) => {
  const w = world(t);
  const canary = "135792468" + ":" + "Zq8Kv3Xw".repeat(5);
  w.processEnv = { NIGHTSHIFT_TELEGRAM_TOKEN: canary };
  w.tirion = exited(1, `token ${canary}`, `${"x".repeat(190)} ${canary}`);
  w.probeAnswer = { ok: false, error: `bad ${canary}` };
  w.routes["/getMe"] = new Error(`request to https://api.telegram.org/bot${canary}/getMe failed: ${canary}`);
  w.routes["/getChat"] = answer(400, { ok: false, description: canary });
  w.routes["api/auth.test"] = answer(200, { ok: false, error: canary });
  w.routes["oauth2.googleapis.com/token"] = new Error(`refused ${canary}`);
  const report = await w.diagnose({ probe: true });
  const output = `${renderText(report)}\n${JSON.stringify(report)}`;
  for (let i = 0; i + 8 <= canary.length; i += 1) {
    assert.ok(!output.includes(canary.slice(i, i + 8)), `part of the token at ${i} was printed`);
  }
});
