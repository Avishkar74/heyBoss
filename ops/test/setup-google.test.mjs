// `setup --only google`: a real loopback server on 127.0.0.1, everything else injected.
// Each fake token is built by concatenation, so no token-shaped literal is in the repository.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setupCommand } from "../cli.mjs";
import { createConnectionStore } from "../report/connections.mjs";
import { GOOGLE_STEPS, GOOGLE_WAIT_MS } from "../setup/google.mjs";

const CLIENT_ID = "1234-" + "cid".repeat(4) + ".apps.googleusercontent.com";
const SECRET = "GOC" + "SPX-" + "Gs7k".repeat(6);
const CODE = "4/" + "Cd2m".repeat(8);
const ACCESS = "ya29." + "Ac5x".repeat(8);
const REFRESH = "1//" + "Rf8z".repeat(8);
const CANARIES = ["Gs7k", "Cd2m", "Ac5x", "Rf8z"];
const OLD_LINES = "# keep me\r\nOTHER=value one\r\n";
const REPORT = { slack: { workspace: "w" }, window: { overnightFromHour: 18 } };
const OLD_RECORD = { refreshToken: "old-" + "refresh", accessToken: "old-" + "access", expiresAt: 1 };
const WRITTEN = `${OLD_LINES}NIGHTSHIFT_GOOGLE_CLIENT_ID=${CLIENT_ID}\r\nNIGHTSHIFT_GOOGLE_CLIENT_SECRET=${SECRET}\r\n`;

const candidateEnv = (id = CLIENT_ID, secret = SECRET) => ({
  NIGHTSHIFT_SETUP_GOOGLE_CLIENT_ID: id,
  NIGHTSHIFT_SETUP_GOOGLE_CLIENT_SECRET: secret,
});

function fakeStore() {
  const records = new Map();
  return {
    records,
    get: (userId) => (records.has(userId) ? structuredClone(records.get(userId)) : null),
    put: (userId, _provider, record) => records.set(userId, structuredClone(record)),
    delete: (userId) => records.delete(userId),
  };
}

// One request to the wizard's server; resolves to { status, body } or { error }.
const visit = (url, method = "GET", headers = {}) =>
  new Promise((resolve) => {
    const request = http.request(url, { method, headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("error", (error) => resolve({ error: error.code }));
    request.end();
  });

function world(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "setup-google-"));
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
    env: {},
    lines: [],
    pages: [],
    exchanges: [],
    servers: [],
    addresses: [],
    errors: [],
    ignored: true,
    store: fakeStore(),
    signals: new EventEmitter(),
    fire: undefined,
    delay: undefined,
    broken: undefined,
    // What happens in the browser once the URL is printed.
    browser: (callback) => callback({ code: CODE }),
  };

  const healthy = (url, init) => {
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      const form = new URLSearchParams(init.body);
      if (form.get("grant_type") === "authorization_code") w.exchanges.push(form);
      if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== SECRET) return [401, { error: "invalid_client" }];
      return [200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 }];
    }
    if (init.headers?.authorization !== `Bearer ${ACCESS}`) return [401, {}];
    return [200, { emailAddress: "someone@example.test", summary: "private calendar" }];
  };
  const fetch = async (url, init = {}) => {
    const [status, body] = w.broken?.(String(url), init) ?? healthy(String(url), init);
    return { status, ok: status === 200, json: async () => body, headers: { get: () => null } };
  };

  const callbackFor = (url) => {
    const params = new URL(url).searchParams;
    const base = params.get("redirect_uri");
    const callback = async (query, { method, route = "/", state = params.get("state") } = {}) => {
      const result = await visit(`${base}${route}?${new URLSearchParams({ state, ...query })}`, method);
      w.pages.push(result);
      return result;
    };
    return callback;
  };
  const write = (line) => {
    w.lines.push(line);
    if (!line.startsWith("https://accounts.google.com/")) return;
    w.url = line;
    w.browsing = new Promise((resolve) => setImmediate(resolve))
      .then(() => w.browser(callbackFor(line), line))
      .catch((error) => w.errors.push(error));
  };

  w.setup = async ({ flags = { "from-env": true, user: "me" }, only = "google", prompt, env, io } = {}) => {
    w.env = env ?? (flags["from-env"] ? candidateEnv() : {});
    const code = await setupCommand(
      { flags: { only: [only], ...flags }, home },
      {
        env: w.env,
        input: { isTTY: false },
        output: { isTTY: false, write: () => {} },
        interactive: prompt !== undefined,
        prompt,
        write,
        writeError: write,
        fetch,
        fs: io,
        run: async () => ({ code: 2, stdout: "", stderr: "" }),
        store: w.store,
        isIgnored: async () => w.ignored,
        signals: w.signals,
        timers: {
          setTimeout: (fn, ms) => {
            w.fire = fn;
            w.delay = ms;
            return 1;
          },
          clearTimeout: () => {},
        },
        createServer: (handler) => {
          const server = http.createServer(handler);
          server.on("listening", () => w.addresses.push(server.address().address));
          w.servers.push(server);
          return server;
        },
        doctor: { homedir: home },
      },
    );
    // The browser's side may still be reading its answer when the wizard is done.
    await w.browsing;
    return code;
  };
  w.text = () => w.lines.join("\n");
  w.bytes = () => [fs.readFileSync(envFile), fs.readFileSync(reportFile), Buffer.from(JSON.stringify([...w.store.records]))];
  w.closed = () => {
    assert.deepEqual(w.errors, []);
    assert.ok(w.servers.every((server) => !server.listening), "the server is closed");
    assert.ok(w.addresses.every((address) => address === "127.0.0.1"), "bound to 127.0.0.1 only");
    assert.equal(w.signals.listenerCount("SIGINT"), 0);
  };
  return w;
}

async function refused(w, expected, options, code = 1) {
  const before = w.bytes();
  assert.equal(await w.setup(options), code, w.text());
  assert.deepEqual(w.bytes(), before, "nothing may be kept");
  assert.match(w.text(), expected);
  assert.doesNotMatch(w.text(), /setup complete/);
  w.closed();
}

test("success writes only its own lines and keys, then is already working", async (t) => {
  const w = world(t);
  assert.equal(await w.setup(), 0, w.text());
  w.closed();
  assert.equal(fs.readFileSync(w.envFile, "utf8"), WRITTEN);
  assert.deepEqual(JSON.parse(fs.readFileSync(w.reportFile, "utf8")), { ...REPORT, userId: "me" });
  assert.equal(w.store.records.get("me").refreshToken, REFRESH);
  assert.deepEqual(w.addresses, ["127.0.0.1"]);
  assert.equal(w.delay, GOOGLE_WAIT_MS);
  assert.match(w.text(), /\[ok\] google\n/);
  assert.equal(w.pages[0].status, 200);
  assert.match(w.pages[0].body, /You can close this tab/);

  const before = w.bytes();
  w.lines.length = 0;
  const prompt = async () => assert.fail("nothing may be asked");
  assert.equal(await w.setup({ flags: {}, prompt }), 0, w.text());
  assert.match(w.text(), /\[ok\] google: already working - reachable; reachable/);
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.servers.length, 1);
});

test("--reconfigure asks again, and Enter keeps the saved client", async (t) => {
  const w = world(t);
  assert.equal(await w.setup(), 0, w.text());
  const asked = [];
  const prompt = async (question, { secret }) => {
    asked.push([question, secret]);
    return "";
  };
  assert.equal(await w.setup({ flags: { reconfigure: true }, prompt }), 0, w.text());
  assert.deepEqual(asked.map(([, secret]) => secret), [false, true]);
  assert.equal(w.servers.length, 2);
  assert.equal(fs.readFileSync(w.envFile, "utf8"), WRITTEN);
  w.closed();
});

for (const alias of ["gmail", "calendar"]) {
  test(`--only ${alias} selects the google group`, async (t) => {
    const w = world(t);
    assert.equal(await w.setup({ only: alias }), 0, w.text());
    assert.match(w.text(), /\[ok\] google\n/);
  });
}

test("no client settings and no terminal: needs you, with every step", async (t) => {
  const w = world(t);
  await refused(w, /\[needs you\] google: there is no terminal to ask in/, { flags: {} });
  for (const step of GOOGLE_STEPS) assert.ok(w.lines.includes(step), step);
  assert.match(GOOGLE_STEPS.join("\n"), /Gmail API[\s\S]*Test users[\s\S]*Desktop app[\s\S]*7 days/);
  assert.equal(w.servers.length, 0);
});

const EXCHANGE = [
  ["wrong client secret", candidateEnv(CLIENT_ID, `${SECRET}x`), undefined, /the client id or secret is wrong: copy them again from Credentials/],
  ["wrong client id", candidateEnv(`9${CLIENT_ID}`), undefined, /the client id or secret is wrong: copy them again from Credentials/],
  ["invalid_grant", undefined, () => [400, { error: "invalid_grant" }], /the code expired: run setup again/],
  ["no refresh token", undefined, () => [200, { access_token: ACCESS }], /google returned no refresh token; revoke/],
];
for (const [name, env, broken, expected] of EXCHANGE) {
  test(`${name} is refused`, async (t) => {
    const w = world(t);
    w.broken = broken;
    await refused(w, expected, { env });
  });
}

test("a network failure at the token exchange, and offline, write nothing", async (t) => {
  const w = world(t);
  w.broken = (url) => {
    throw new Error(`connect failed for ${url} ${SECRET}`);
  };
  await refused(w, /could not reach Google to exchange the code; nothing was saved/);
});

const CALLBACKS = [
  ["access_denied", { error: "access_denied" }, /sign-in was denied \(access_denied\)/],
  ["another error", { error: "server_error" }, /returned an error instead of a code/],
  ["no code", {}, /the callback carried no code/],
];
for (const [name, query, expected] of CALLBACKS) {
  test(`${name} in the callback is refused and never exchanged`, async (t) => {
    const w = world(t);
    w.browser = (callback) => callback(query);
    await refused(w, expected);
    assert.equal(w.exchanges.length, 0);
  });
}

test("a wrong state, path or method is turned away and the wait goes on", async (t) => {
  const w = world(t);
  w.browser = async (callback) => {
    await callback({ code: CODE }, { state: "wrong" });
    await callback({ code: CODE }, { route: "/favicon.ico" });
    await callback({ code: CODE }, { method: "POST" });
    assert.equal(w.exchanges.length, 0);
    w.fire();
  };
  await refused(w, /no answer from Google within 5 minutes/);
  assert.deepEqual(w.pages.map((page) => page.status), [400, 404, 405]);
  assert.match(w.text(), /wrong state was ignored; still waiting/);
  assert.equal(w.exchanges.length, 0);
});

test("a second request after success is not served", async (t) => {
  const w = world(t);
  w.browser = async (callback) => {
    await callback({ code: CODE });
    await callback({ code: CODE });
  };
  assert.equal(await w.setup(), 0, w.text());
  assert.equal(w.pages.length, 2);
  assert.ok(w.pages[1].status === 404 || w.pages[1].error !== undefined);
  assert.equal(w.exchanges.length, 1);
  w.closed();
});

test("a timeout closes the server and writes nothing", async (t) => {
  const w = world(t);
  w.browser = () => w.fire();
  await refused(w, /no answer from Google within 5 minutes/);
});

test("Ctrl-C while waiting closes the server and exits 130", async (t) => {
  const w = world(t);
  w.browser = () => w.signals.emit("SIGINT");
  await refused(w, /interrupted/, undefined, 130);
});

test("Calendar 403 refuses before any file or the store is written", async (t) => {
  for (const previous of [undefined, OLD_RECORD]) {
    const w = world(t);
    if (previous) w.store.records.set("me", structuredClone(previous));
    // The old record must not count as already working.
    w.broken = (url) => (url.includes("/calendar/") ? [403, {}] : undefined);
    await refused(w, /\[FAIL\] calendar\/calendar: [\s\S]*fix: [\s\S]*nothing was saved; the previous files and connection are untouched/);
  }
});

test("Gmail revoked after the write rolls back files and store byte for byte", async (t) => {
  const w = world(t);
  w.store.records.set("me", structuredClone(OLD_RECORD));
  w.broken = (url) => (url.includes("/gmail/") && fs.readFileSync(w.envFile, "utf8").includes(SECRET) ? [401, {}] : undefined);
  await refused(w, /the check after saving did not pass; nothing was kept/);
});

const REVOKE = /still valid at Google[^\n]*https:\/\/myaccount\.google\.com\/permissions/;

test("the real store is not written until both live checks pass", async (t) => {
  const w = world(t);
  const seen = [];
  w.broken = (url) => {
    const live = url.includes("/gmail/") || url.includes("/calendar/");
    if (live && !fs.readFileSync(w.envFile, "utf8").includes(SECRET)) seen.push(w.store.records.size);
    return undefined;
  };
  assert.equal(await w.setup(), 0, w.text());
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((size) => size === 0));
  assert.equal(w.store.records.size, 1);
});

test("a failed live check never calls put or delete and prints the revoke hint", async (t) => {
  const w = world(t);
  w.store.records.set("me", structuredClone(OLD_RECORD));
  w.store.put = () => assert.fail("the real store was written");
  w.store.delete = () => assert.fail("the real store was written");
  w.broken = (url) => (url.includes("/calendar/") ? [403, {}] : undefined);
  await refused(w, REVOKE);
  assert.doesNotMatch(w.text(), /the real store was written/);
});

test("a rollback after saving prints the revoke hint", async (t) => {
  const w = world(t);
  w.broken = (url) => (url.includes("/gmail/") && fs.readFileSync(w.envFile, "utf8").includes(SECRET) ? [401, {}] : undefined);
  await refused(w, REVOKE);
});

test("Ctrl-C during the check after saving rolls back files and store", async (t) => {
  const w = world(t);
  w.broken = (url) => {
    if (url.includes("/gmail/") && fs.readFileSync(w.envFile, "utf8").includes(SECRET)) w.signals.emit("SIGINT");
    return undefined;
  };
  await refused(w, /interrupted; restored what was there before/, undefined, 130);
  assert.match(w.text(), REVOKE);
});

test("a request with another Host header is refused before its query is read", async (t) => {
  const w = world(t);
  w.browser = async (callback, url) => {
    const params = new URL(url).searchParams;
    const target = `${params.get("redirect_uri")}/?${new URLSearchParams({ state: params.get("state"), code: CODE })}`;
    w.pages.push(await visit(target, "GET", { host: "evil.example.test" }));
    assert.equal(w.exchanges.length, 0);
    await callback({ code: CODE });
  };
  assert.equal(await w.setup(), 0, w.text());
  assert.deepEqual(w.pages.map((page) => page.status), [400, 200]);
  w.closed();
});

test("a flood of bad requests ends the wait, with at most 3 refused lines", async (t) => {
  const w = world(t);
  w.browser = async (callback) => {
    for (let i = 0; i < 10; i += 1) await callback({ code: CODE }, { state: "wrong" });
  };
  await refused(w, /too many unexpected requests on the sign-in port; run setup again/);
  assert.equal(w.lines.filter((line) => line.startsWith("[refused]")).length, 3);
  assert.equal(w.exchanges.length, 0);
});

test("the state is compared with timingSafeEqual on equal-length buffers", async (t) => {
  const w = world(t);
  const spy = t.mock.method(crypto, "timingSafeEqual");
  w.browser = async (callback, url) => {
    const state = new URL(url).searchParams.get("state");
    await callback({ code: CODE }, { state: "x".repeat(state.length) });
    await callback({ code: CODE }, { state: "short" });
    await callback({ code: CODE });
  };
  assert.equal(await w.setup(), 0, w.text());
  assert.deepEqual(w.pages.map((page) => page.status), [400, 400, 200]);
  assert.equal(spy.mock.callCount(), 2);
  for (const { arguments: [a, b] } of spy.mock.calls) assert.equal(a.length, b.length);
});

test("an invalid user id is refused", async (t) => {
  const w = world(t);
  await refused(w, /invalid user id/, { flags: { "from-env": true, user: "a b" } });
  assert.equal(w.servers.length, 0);
});

test(".env.local that git does not ignore is refused", async (t) => {
  const w = world(t);
  w.ignored = false;
  await refused(w, /git does not confirm/);
  assert.equal(w.servers.length, 0);
});

test("a malformed report file is refused and left as it is", async (t) => {
  const w = world(t);
  fs.writeFileSync(w.reportFile, "{ broken");
  await refused(w, /not valid JSON/);
  assert.equal(w.servers.length, 0);
});

test("a damaged connection store is refused and not moved", async (t) => {
  const w = world(t);
  const file = path.join(w.home, "connections.json");
  fs.writeFileSync(file, "{ broken");
  w.store = { ...createConnectionStore({ file }), records: new Map() };
  await refused(w, /connection store is damaged/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
});

test("canary: no secret, code or token appears outside .env.local and the store", async (t) => {
  for (const broken of [undefined, (url) => (url.includes("/calendar/") ? [403, { error: `${SECRET} ${ACCESS}` }] : undefined)]) {
    const w = world(t);
    w.broken = broken;
    await w.setup();
    const state = new URL(w.url).searchParams.get("state");
    const output = [w.text(), ...w.pages.map((page) => page.body)].join("\n");
    for (const canary of [...CANARIES, "someone@", "private calendar"]) assert.ok(!output.includes(canary), canary);
    const rest = w.lines.filter((line) => line !== w.url).join("\n");
    assert.ok(!rest.includes(state) && !rest.includes(CLIENT_ID));
    assert.ok(w.url.includes(encodeURIComponent(CLIENT_ID)));
    assert.ok(!fs.readFileSync(w.reportFile, "utf8").includes("Gs7k"));
    assert.deepEqual(fs.readdirSync(w.home).sort(), [".env.local", "ops"]);
  }
});
