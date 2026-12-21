// The overnight collector. No test reaches the network or the real connection store: every fetch, store
// and config file here is the test's own, and every token is an invented string.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENV } from "../report/notify.mjs";
import { createOvernightCollector } from "../report/overnight.mjs";

const NOW = Date.parse("2026-12-18T07:00:00.000Z");
const SINCE = "2026-12-17T22:00:00.000Z";
const UNTIL = "2026-12-18T07:00:00.000Z";
const fake = (label) => `fake-${label}-${"x".repeat(12)}`;
const ACCESS = fake("access-token");
const GOOGLE_ENV = Object.freeze({ [ENV.GOOGLE_CLIENT_ID]: fake("client-id"), [ENV.GOOGLE_CLIENT_SECRET]: fake("client-secret") });
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function configWith(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-overnight-"));
  temps.push(dir);
  const file = path.join(dir, "report.json");
  if (content !== undefined) fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

// A store whose every read is counted.
function fakeStore() {
  const calls = [];
  const record = { refreshToken: fake("refresh"), accessToken: ACCESS, expiresAt: NOW + 3_600_000, tokenType: "Bearer", scope: [] };
  return { calls, get: (userId, provider) => (calls.push([userId, provider]), provider === "google" ? record : null) };
}

const MAIL_LIST = { messages: [{ id: "m1" }] };
const MAIL = { internalDate: String(NOW - 60_000), snippet: "see you", payload: { headers: [{ name: "From", value: "Ann <ann@x.org>" }, { name: "Subject", value: "Lunch" }] } };
const EVENTS = { items: [{ id: "e1", summary: "Standup", start: { dateTime: "2026-12-18T09:00:00.000Z" }, organizer: { email: "boss@x.org" } }] };

function googleFetch({ mailFails = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    let status = 200;
    let body = {};
    if (u.includes("/calendar/")) body = EVENTS;
    else if (mailFails) {
      status = 500;
      body = {};
    } else body = u.includes("/messages/m1") ? MAIL : MAIL_LIST;
    return { status, ok: status === 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

const make = (options) => createOvernightCollector({ env: GOOGLE_ENV, now: () => NOW, ...options });
const byName = (results, name) => results.find((entry) => entry.source === name);

test("no userId in the config: skipped results, and neither the store nor fetch is touched", async () => {
  for (const content of [{}, { userId: "bad user!" }, { userId: 7 }]) {
    const store = fakeStore();
    const { fetch, calls } = googleFetch();
    const results = await make({ configFile: configWith(content), store, fetch }).collect({ since: SINCE, until: UNTIL });
    assert.deepEqual(results.map((r) => [r.source, r.status]), [["gmail", "skipped"], ["calendar", "skipped"]]);
    assert.match(results[0].reason, /not configured/);
    assert.equal(store.calls.length, 0);
    assert.equal(calls.length, 0);
  }
});

test("a userId with a store and Google fakes: mail and calendar items come back", async () => {
  const store = fakeStore();
  const { fetch } = googleFetch();
  const results = await make({ configFile: configWith({ userId: "me@example.test" }), store, fetch }).collect({ since: SINCE, until: UNTIL });
  const mail = byName(results, "gmail");
  const events = byName(results, "calendar");
  assert.equal(mail.status, "ok");
  assert.equal(mail.items[0].ref, "gmail:m1");
  assert.match(mail.items[0].text, /^Lunch/);
  assert.equal(events.status, "ok");
  assert.equal(events.items[0].text, "Standup");
  assert.ok(store.calls.every(([userId]) => userId === "me@example.test"));
});

test("a failing source is failed with a scrubbed reason and the other is unaffected", async () => {
  const store = fakeStore();
  const { fetch } = googleFetch({ mailFails: true });
  const results = await make({ configFile: configWith({ userId: "me@example.test" }), store, fetch }).collect({ since: SINCE, until: UNTIL });
  const mail = byName(results, "gmail");
  assert.equal(mail.status, "failed");
  assert.ok(!mail.reason.includes(ACCESS));
  assert.equal(byName(results, "calendar").status, "ok");

  const leaking = async () => {
    throw new Error(`socket closed for Bearer ${ACCESS} ${fake("client-secret")}`);
  };
  const leaked = await make({ configFile: configWith({ userId: "me@example.test" }), store, fetch: leaking }).collect({ since: SINCE, until: UNTIL });
  for (const entry of leaked) {
    assert.equal(entry.status, "failed");
    assert.ok(!entry.reason.includes(ACCESS) && !entry.reason.includes(fake("client-secret")), entry.reason);
  }
});

test("every request carries the timeout signal", async () => {
  const { fetch, calls } = googleFetch();
  await make({ configFile: configWith({ userId: "me@example.test" }), store: fakeStore(), fetch, timeoutMs: 1234 }).collect({ since: SINCE, until: UNTIL });
  assert.ok(calls.length >= 2);
  for (const call of calls) assert.ok(call.init.signal instanceof AbortSignal);
});

test("a second call is served from the cache until the injected clock passes the ttl", async () => {
  let clock = NOW;
  const { fetch, calls } = googleFetch();
  const collector = createOvernightCollector({ configFile: configWith({ userId: "me@example.test" }), env: GOOGLE_ENV, store: fakeStore(), fetch, now: () => clock, ttlMs: 60_000 });
  const first = await collector.collect({ since: SINCE, until: UNTIL });
  const used = calls.length;
  assert.ok(used > 0);
  assert.deepEqual(await collector.collect({ since: SINCE, until: UNTIL }), first);
  assert.equal(calls.length, used);
  clock += 59_000;
  await collector.collect({ since: SINCE, until: UNTIL });
  assert.equal(calls.length, used);
  clock += 2_000;
  await collector.collect({ since: SINCE, until: UNTIL });
  assert.equal(calls.length, used * 2);
  await collector.collect({ since: "2026-12-17T20:00:00.000Z", until: UNTIL });
  assert.equal(calls.length, used * 3);
});

test("a failed collection is cached for at most ten seconds", async () => {
  let clock = NOW;
  const { fetch, calls } = googleFetch({ mailFails: true });
  const collector = createOvernightCollector({ configFile: configWith({ userId: "me@example.test" }), env: GOOGLE_ENV, store: fakeStore(), fetch, now: () => clock, ttlMs: 60_000 });
  await collector.collect({ since: SINCE, until: UNTIL });
  const used = calls.length;
  clock += 9_000;
  await collector.collect({ since: SINCE, until: UNTIL });
  assert.equal(calls.length, used);
  clock += 2_000;
  await collector.collect({ since: SINCE, until: UNTIL });
  assert.ok(calls.length > used);
});

test("two concurrent calls share one collection", async () => {
  const { fetch, calls } = googleFetch();
  const collector = make({ configFile: configWith({ userId: "me@example.test" }), store: fakeStore(), fetch });
  const [a, b] = await Promise.all([collector.collect({ since: SINCE, until: UNTIL }), collector.collect({ since: SINCE, until: UNTIL })]);
  assert.deepEqual(a, b);
  const single = calls.length;
  const again = googleFetch();
  await make({ configFile: configWith({ userId: "me@example.test" }), store: fakeStore(), fetch: again.fetch }).collect({ since: SINCE, until: UNTIL });
  assert.equal(single, again.calls.length);
});

test("the collector never throws on a missing, invalid or odd config, or a store that throws", async () => {
  const { fetch, calls } = googleFetch();
  for (const configFile of [undefined, path.join(os.tmpdir(), "ns-overnight-does-not-exist.json"), configWith("{ not json"), configWith("[]"), configWith("null")]) {
    const results = await make({ configFile, store: fakeStore(), fetch }).collect({ since: SINCE, until: UNTIL });
    assert.ok(results.every((entry) => entry.status === "skipped"));
  }
  const broken = { get: () => { throw new Error("store unreadable"); } };
  const results = await make({ configFile: configWith({ userId: "me@example.test" }), store: broken, fetch }).collect({ since: SINCE, until: UNTIL });
  assert.ok(results.every((entry) => entry.status === "skipped"));
  assert.equal(calls.length, 0);
  const noWindow = await make({ configFile: configWith({ userId: "me@example.test" }), store: fakeStore(), fetch }).collect();
  assert.equal(byName(noWindow, "gmail").status, "failed");
});
