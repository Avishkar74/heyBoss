// Connection store, Google OAuth and overnight sources. No test reaches the network: every fetch is
// an injected fake that records its calls, every store lives in a temp dir, and every token is an
// obviously fake string built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConnectionStore, defaultConnectionsFile, CONNECTIONS_FILE_ENV } from "../report/connections.mjs";
import {
  OAuthError,
  SCOPES,
  TOKEN_ENDPOINT,
  authorizationUrl,
  connect,
  exchangeCode,
  getAccessToken,
  makePkcePair,
} from "../report/google-oauth.mjs";
import { ENV } from "../report/notify.mjs";
import { calendar, cleanText, collectOvernight, defaultSources, discord, gmail, MAIL_MAX_AGE_MS, MAX_TEXT, slack } from "../report/sources.mjs";

const NOW = Date.parse("2026-12-18T07:00:00.000Z");
const SINCE = "2026-12-17T22:00:00.000Z";
const UNTIL = "2026-12-18T07:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const fake = (label) => `fake-${label}-${"x".repeat(12)}`;
const CLIENT_SECRET = fake("client-secret");
const GOOGLE_ENV = Object.freeze({ [ENV.GOOGLE_CLIENT_ID]: fake("client-id"), [ENV.GOOGLE_CLIENT_SECRET]: CLIENT_SECRET });
const SLACK_TOKEN = fake("slack-token");
const DISCORD_TOKEN = fake("discord-token");
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir(prefix = "ns-sources-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function newStore() {
  const file = path.join(tempDir(), "nested", "connections.json");
  return { file, store: createConnectionStore({ file, now: () => NOW }) };
}

// A fake fetch: routes(url, init) returns { status, body } or throws; every call is recorded.
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body = {} } = (await routes(String(url), init)) ?? {};
    return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

const googleRecord = (who, { expiresAt = NOW + HOUR } = {}) => ({
  refreshToken: fake(`refresh-${who}`),
  accessToken: fake(`access-${who}`),
  expiresAt,
  tokenType: "Bearer",
  scope: [...SCOPES],
});

const tokenResponse = (access, extra = {}) => ({ status: 200, body: { access_token: access, expires_in: 3600, token_type: "Bearer", ...extra } });

// --- connection store ------------------------------------------------------------------------

test("two users coexist in one store file and one user's refresh does not touch the other", async () => {
  const { file, store } = newStore();
  store.put("alice@example.test", "google", googleRecord("alice", { expiresAt: NOW - HOUR }));
  store.put("bob.b", "google", googleRecord("bob"));
  store.put("bob.b", "slack", { note: "slack connection" });
  assert.deepEqual(store.users(), ["alice@example.test", "bob.b"]);
  const bobBefore = fs.readFileSync(file, "utf8").includes(fake("access-bob"));
  assert.equal(bobBefore, true);
  const bobRecord = store.get("bob.b", "google");

  const newAccess = fake("access-alice-2");
  const { fetch, calls } = fakeFetch(() => tokenResponse(newAccess));
  const token = await getAccessToken({ store, userId: "alice@example.test", env: GOOGLE_ENV, fetch, now: () => NOW });
  assert.equal(token, newAccess);
  assert.equal(calls.length, 1);

  const alice = store.get("alice@example.test", "google");
  assert.equal(alice.accessToken, newAccess);
  assert.equal(alice.refreshToken, fake("refresh-alice"), "the refresh token is kept when Google sends none");
  assert.equal(alice.expiresAt, NOW + 3600 * 1000);
  assert.deepEqual(store.get("bob.b", "google"), bobRecord);
  assert.deepEqual(store.list("bob.b"), ["google", "slack"]);
});

test("list(), users() and error messages never contain a token", async () => {
  const { store } = newStore();
  const record = googleRecord("carol", { expiresAt: NOW - HOUR });
  store.put("carol", "google", record);
  const exposed = JSON.stringify([store.list("carol"), store.users()]);
  for (const secret of [record.accessToken, record.refreshToken]) assert.equal(exposed.includes(secret), false);
  assert.deepEqual(store.list("carol"), ["google"]);
  assert.deepEqual(store.list("nobody"), []);

  assert.throws(() => store.put("bad user!", "google", record), (error) => !error.message.includes("bad user!") && !error.message.includes(record.refreshToken));
  assert.throws(() => store.put("carol", "myspace", record), TypeError);

  // A network failure that echoes the refresh token is redacted.
  const echo = fakeFetch((_url, init) => {
    throw new Error(`socket closed while sending ${init.body}`);
  });
  await assert.rejects(getAccessToken({ store, userId: "carol", env: GOOGLE_ENV, fetch: echo.fetch, now: () => NOW }), (error) => {
    assert.equal(error.code, "token_failed");
    for (const secret of [record.refreshToken, CLIENT_SECRET, encodeURIComponent(record.refreshToken)]) assert.equal(error.message.includes(secret), false);
    return true;
  });

  // An HTTP failure reports the status and the OAuth error code only.
  const denied = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant", error_description: `bad ${record.refreshToken}` } }));
  await assert.rejects(getAccessToken({ store, userId: "carol", env: GOOGLE_ENV, fetch: denied.fetch, now: () => NOW }), (error) => {
    assert.match(error.message, /status 400 \(invalid_grant\)/);
    assert.equal(error.message.includes(record.refreshToken), false);
    return true;
  });
  assert.equal(store.get("carol", "google").accessToken, record.accessToken, "a failed refresh writes nothing");
});

test("a corrupt store reads as empty and is renamed, not overwritten, on put", () => {
  const { file, store } = newStore();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = `{"users": {"dave": ${fake("half-written")}`;
  fs.writeFileSync(file, original);

  assert.equal(store.get("dave", "google"), null);
  assert.deepEqual(store.list("dave"), []);
  assert.deepEqual(store.users(), []);
  assert.equal(store.delete("dave", "google"), false);
  assert.equal(fs.readFileSync(file, "utf8"), original, "reads and delete leave the corrupt file alone");

  assert.throws(() => store.put("dave", "google", googleRecord("dave")), (error) => {
    assert.match(error.message, /corrupt-/);
    assert.equal(error.message.includes(fake("half-written")), false, "the error does not quote file content");
    assert.equal(error.message.includes(fake("access-dave")), false);
    return true;
  });
  const asides = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith("connections.json.corrupt-"));
  assert.equal(asides.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), asides[0]), "utf8"), original);
  assert.equal(fs.existsSync(file), false, "nothing was written over it");

  store.put("dave", "google", googleRecord("dave"));
  assert.deepEqual(store.list("dave"), ["google"]);
});

test("the store file is created with mode 0o600", { skip: process.platform === "win32" && "POSIX modes only" }, () => {
  const { file, store } = newStore();
  store.put("erin", "discord", { note: "x" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("the store file defaults outside the repo and honours the env override", () => {
  assert.equal(defaultConnectionsFile({}), path.join(os.homedir(), ".nightshift", "connections.json"));
  const custom = path.join(tempDir(), "elsewhere.json");
  assert.equal(defaultConnectionsFile({ [CONNECTIONS_FILE_ENV]: custom }), path.resolve(custom));
  assert.equal(createConnectionStore({ env: { [CONNECTIONS_FILE_ENV]: custom } }).file, path.resolve(custom));
});

// --- Google OAuth ----------------------------------------------------------------------------

test("PKCE challenge is the base64url SHA-256 of the verifier", () => {
  const { verifier, challenge, method } = makePkcePair();
  assert.equal(method, "S256");
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  const expected = crypto.createHash("sha256").update(verifier).digest("base64url");
  assert.equal(challenge, expected);
  assert.notEqual(makePkcePair().verifier, verifier);
});

test("authorizationUrl asks for both read-only scopes and nothing else", () => {
  const { challenge } = makePkcePair();
  const url = new URL(authorizationUrl({ clientId: fake("client-id"), redirectUri: "http://127.0.0.1:8765/callback", state: "state-1", codeChallenge: challenge }));
  const scopes = url.searchParams.get("scope").split(" ").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(scopes, ["https://www.googleapis.com/auth/calendar.readonly", "https://www.googleapis.com/auth/gmail.readonly"]);
  assert.equal(url.searchParams.get("code_challenge"), challenge);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("state"), "state-1");
  assert.equal(url.searchParams.has("include_granted_scopes"), false);
  assert.equal(url.toString().includes(CLIENT_SECRET), false);
});

test("getAccessToken refreshes only when the access token has expired", async () => {
  const { store } = newStore();
  store.put("frank", "google", googleRecord("frank"));
  const { fetch, calls } = fakeFetch(() => tokenResponse(fake("access-frank-2")));

  assert.equal(await getAccessToken({ store, userId: "frank", env: GOOGLE_ENV, fetch, now: () => NOW }), fake("access-frank"));
  assert.equal(calls.length, 0, "a valid token needs no request");

  const later = NOW + 2 * HOUR;
  assert.equal(await getAccessToken({ store, userId: "frank", env: GOOGLE_ENV, fetch, now: () => later }), fake("access-frank-2"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TOKEN_ENDPOINT);
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), fake("refresh-frank"));

  assert.equal(await getAccessToken({ store, userId: "frank", env: GOOGLE_ENV, fetch, now: () => later }), fake("access-frank-2"));
  assert.equal(calls.length, 1, "the refreshed token was cached");
});

test("missing client settings or connection give typed not_configured / not_connected errors", async () => {
  const { store } = newStore();
  const { fetch, calls } = fakeFetch(() => tokenResponse(fake("never")));
  await assert.rejects(getAccessToken({ store, userId: "gina", env: {}, fetch, now: () => NOW }), (error) => {
    assert.ok(error instanceof OAuthError);
    assert.equal(error.code, "not_configured");
    assert.deepEqual(error.missing, [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET]);
    return true;
  });
  await assert.rejects(getAccessToken({ store, userId: "gina", env: GOOGLE_ENV, fetch, now: () => NOW }), (error) => {
    assert.ok(error instanceof OAuthError);
    assert.equal(error.code, "not_connected");
    assert.equal(error.message.includes(CLIENT_SECRET), false);
    return true;
  });
  await assert.rejects(exchangeCode({ code: "c", verifier: "v", redirectUri: "http://127.0.0.1/cb", env: { [ENV.GOOGLE_CLIENT_ID]: "only-id" }, fetch }), { code: "not_configured" });
  assert.throws(() => authorizationUrl({ redirectUri: "http://127.0.0.1/cb", state: "s", codeChallenge: "c" }), { code: "not_configured" });
  assert.equal(calls.length, 0);
});

test("connect exchanges the code, stores the record for that user and returns no token", async () => {
  const { store } = newStore();
  const { verifier } = makePkcePair();
  const { fetch, calls } = fakeFetch(() => tokenResponse(fake("access-hana"), { refresh_token: fake("refresh-hana"), scope: SCOPES.join(" ") }));
  const outcome = await connect({ store, userId: "hana", code: "code-1", verifier, redirectUri: "http://127.0.0.1/cb", env: GOOGLE_ENV, fetch, now: () => NOW });
  assert.deepEqual(outcome, { userId: "hana", provider: "google", scope: [...SCOPES] });
  assert.equal(JSON.stringify(outcome).includes("fake-"), false);
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("code_verifier"), verifier);
  assert.equal(store.get("hana", "google").refreshToken, fake("refresh-hana"));
  assert.deepEqual(store.users(), ["hana"]);
});

// --- sources ---------------------------------------------------------------------------------

test("each source is skipped with the names of what is missing when env is empty", async () => {
  const { store } = newStore();
  const { fetch, calls } = fakeFetch(() => ({ status: 500 }));
  const results = await collectOvernight({ sources: [gmail(), calendar(), slack(), discord()], since: SINCE, until: UNTIL, userId: "ivan", env: {}, store, fetch, now: () => NOW });
  assert.deepEqual(results.map((r) => [r.source, r.status]), [["gmail", "skipped"], ["calendar", "skipped"], ["slack", "skipped"], ["discord", "skipped"]]);
  for (const r of results.slice(0, 2)) {
    for (const name of [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET, "connection:google"]) assert.ok(r.reason.includes(name), r.reason);
  }
  assert.ok(results[2].reason.includes(ENV.SLACK_TOKEN) && results[2].reason.includes(ENV.SLACK_CHANNEL_ID), results[2].reason);
  assert.ok(results[3].reason.includes(ENV.DISCORD_TOKEN) && results[3].reason.includes(ENV.DISCORD_CHANNEL_ID), results[3].reason);
  assert.equal(calls.length, 0);

  // A token without a channel id still names only the id.
  const [onlyId] = await collectOvernight({ sources: [slack()], since: SINCE, until: UNTIL, env: { [ENV.SLACK_TOKEN]: SLACK_TOKEN }, fetch });
  assert.equal(onlyId.status, "skipped");
  assert.equal(onlyId.reason.includes(SLACK_TOKEN), false);
  assert.ok(onlyId.reason.includes(ENV.SLACK_CHANNEL_ID));
});

test("defaultSources takes channel ids from the report config", () => {
  const file = path.join(tempDir(), "nightshift.report.json");
  fs.writeFileSync(file, JSON.stringify({ slack: { channelId: "C-test" }, discord: { channelId: null } }));
  const sources = defaultSources({ configFile: file });
  assert.deepEqual(sources.map((s) => s.name), ["gmail", "calendar", "slack", "discord"]);
  assert.equal(sources[2].check({ [ENV.SLACK_TOKEN]: SLACK_TOKEN }).ok, true);
  assert.deepEqual(sources[3].check({ [ENV.DISCORD_TOKEN]: DISCORD_TOKEN }).missing, [ENV.DISCORD_CHANNEL_ID]);
});

test("gmail caps at 50 items and says how many more were not shown", async () => {
  const { store } = newStore();
  store.put("jules", "google", googleRecord("jules"));
  const { fetch, calls } = fakeFetch((url) => {
    if (url.includes("/messages?")) return { body: { messages: Array.from({ length: 62 }, (_, i) => ({ id: `m${i}` })) } };
    const id = url.split("/messages/")[1].split("?")[0];
    return { body: { id, internalDate: String(NOW - HOUR), snippet: `snippet ${id}`, payload: { headers: [{ name: "From", value: `sender ${id}` }, { name: "Subject", value: `subject ${id}` }] } } };
  });
  const result = await gmail().fetchOvernight({ since: SINCE, until: UNTIL, userId: "jules", env: GOOGLE_ENV, store, fetch, now: () => NOW });
  assert.equal(result.status, "ok");
  assert.equal(result.items.length, 50);
  assert.match(result.reason, /12 more not shown/);
  assert.deepEqual(result.items[0], { at: new Date(NOW - HOUR).toISOString(), who: "sender m0", text: "subject m0 — snippet m0", ref: "gmail:m0" });

  const list = new URL(calls[0].url);
  assert.equal(list.searchParams.get("q"), `after:${Date.parse(SINCE) / 1000} before:${Date.parse(UNTIL) / 1000}`);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${fake("access-jules")}`);
  assert.equal(calls.filter((c) => c.url.includes("/messages/")).length, 50);
  assert.equal(calls[1].url.includes("format=metadata"), true);
});

test("mail is never read further back than three days; a shorter window is read as it is", async () => {
  const { store } = newStore();
  store.put("jules", "google", googleRecord("jules"));
  const { fetch, calls } = fakeFetch(() => ({ body: {} }));
  const until = Date.parse(UNTIL);
  const startOf = async (since) => {
    await gmail().fetchOvernight({ since: new Date(since).toISOString(), until: UNTIL, userId: "jules", env: GOOGLE_ENV, store, fetch, now: () => NOW });
    return Number(/after:(\d+)/.exec(new URL(calls.at(-1).url).searchParams.get("q"))[1]) * 1000;
  };
  assert.equal(MAIL_MAX_AGE_MS, 72 * HOUR);
  assert.equal(await startOf(until - 90 * 24 * HOUR), until - 72 * HOUR);
  assert.equal(await startOf(until - 72 * HOUR), until - 72 * HOUR);
  assert.equal(await startOf(until - 14 * HOUR), until - 14 * HOUR);
});

test("gmail messages are fetched ten at a time and keep the order of the list", async () => {
  const { store } = newStore();
  store.put("jules", "google", googleRecord("jules"));
  let open = 0;
  let most = 0;
  const fetch = async (url) => {
    if (String(url).includes("/messages?")) return { ok: true, status: 200, json: async () => ({ messages: Array.from({ length: 25 }, (_, i) => ({ id: `m${i}` })) }) };
    open += 1;
    most = Math.max(most, open);
    const n = Number(/messages\/m(\d+)/.exec(url)[1]);
    // The later ones of a batch answer first.
    await new Promise((resolve) => setTimeout(resolve, 10 - (n % 10)));
    open -= 1;
    return { ok: true, status: 200, json: async () => ({ id: `m${n}`, internalDate: String(NOW), payload: { headers: [] } }) };
  };
  const result = await gmail().fetchOvernight({ since: SINCE, until: UNTIL, userId: "jules", env: GOOGLE_ENV, store, fetch, now: () => NOW });
  assert.equal(result.status, "ok", result.reason);
  assert.deepEqual(result.items.map((item) => item.ref), Array.from({ length: 25 }, (_, i) => `gmail:m${i}`));
  assert.equal(most, 10);
});

test("item text is stripped of control characters and truncated to 280 characters", async () => {
  const noisy = `hello\u0007 \u001b[31mred\u001b[0m\r\nnext\u202Eevil\u0000${"z".repeat(1000)}`;
  const { fetch, calls } = fakeFetch(() => ({ body: { ok: true, messages: [{ ts: String(NOW / 1000 - 60), user: "U\u0008one", text: noisy }], has_more: false } }));
  const result = await slack({ channelId: "C-test" }).fetchOvernight({ since: SINCE, until: UNTIL, env: { [ENV.SLACK_TOKEN]: SLACK_TOKEN }, fetch });
  assert.equal(result.status, "ok");
  const [item] = result.items;
  assert.equal(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E]/.test(item.text + item.who), false);
  assert.ok(Array.from(item.text).length <= MAX_TEXT);
  assert.ok(item.text.startsWith("hello [31mred [0m next evil"), item.text);
  assert.equal(item.ref, `slack:C-test:${NOW / 1000 - 60}`);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${SLACK_TOKEN}`);
  assert.equal(new URL(calls[0].url).searchParams.get("channel"), "C-test");

  assert.equal(cleanText("a\tb\nc"), "a b c");
  assert.equal(Array.from(cleanText("y".repeat(500))).length, MAX_TEXT);
  assert.equal(cleanText("short"), "short");
});

test("a failing source does not stop the others and its reason is redacted", async () => {
  const { store } = newStore();
  store.put("kim", "google", googleRecord("kim"));
  const env = { ...GOOGLE_ENV, [ENV.SLACK_TOKEN]: SLACK_TOKEN, [ENV.DISCORD_TOKEN]: DISCORD_TOKEN };
  const { fetch } = fakeFetch((url, init) => {
    if (url.startsWith("https://slack.com")) throw new Error(`connect ECONNRESET with ${init.headers.authorization}`);
    if (url.includes("gmail")) return { status: 503 };
    if (url.includes("calendar")) return { body: { items: [{ id: "e1", summary: "standup", start: { dateTime: "2026-12-18T09:00:00Z" }, organizer: { email: "lead@example.test" } }] } };
    return { body: [{ id: "1", timestamp: "2026-12-18T01:00:00.000Z", content: "deploy done", author: { username: "ops-bot" } }] };
  });
  const thrower = { name: "custom", check: () => ({ ok: true }), fetchOvernight: async () => { throw new Error(`boom ${fake("access-kim")}`); } };
  const results = await collectOvernight({
    sources: [gmail(), calendar(), slack({ channelId: "C-test" }), discord({ channelId: "D-test" }), thrower],
    since: SINCE, until: UNTIL, userId: "kim", env, store, fetch, now: () => NOW,
  });
  assert.deepEqual(results.map((r) => [r.source, r.status]), [["gmail", "failed"], ["calendar", "ok"], ["slack", "failed"], ["discord", "ok"], ["custom", "failed"]]);
  assert.match(results[0].reason, /status 503/);
  assert.deepEqual(results[1].items, [{ at: "2026-12-18T09:00:00Z", who: "lead@example.test", text: "standup", ref: "calendar:e1" }]);
  assert.deepEqual(results[3].items.map((i) => i.text), ["deploy done"]);
  const all = JSON.stringify(results);
  for (const secret of [SLACK_TOKEN, DISCORD_TOKEN, CLIENT_SECRET, fake("access-kim"), fake("refresh-kim")]) assert.equal(all.includes(secret), false, secret);
  for (const r of results) if (r.status === "failed") assert.deepEqual(r.items, []);
});

test("results come back in a fixed order whatever the input order or finishing order", async () => {
  const delayed = (name, ms) => ({
    name,
    check: () => ({ ok: true }),
    fetchOvernight: () => new Promise((resolve) => setTimeout(() => resolve({ source: name, status: "ok", reason: null, items: [] }), ms)),
  });
  const sources = [delayed("extra", 1), delayed("discord", 2), delayed("slack", 15), delayed("calendar", 5), delayed("gmail", 20)];
  const results = await collectOvernight({ sources, since: SINCE, until: UNTIL, env: {}, fetch: async () => { throw new Error("unused"); } });
  assert.deepEqual(results.map((r) => r.source), ["gmail", "calendar", "slack", "discord", "extra"]);
  assert.deepEqual(results.map((r) => r.status), ["ok", "ok", "ok", "ok", "ok"]);
});
