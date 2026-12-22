// The local web server. Real http on port 0, a fake model fetch, fixtures in a temp dir and every time injected.
// No real network and no real key: keys are built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NO_ANSWER, NO_KEY, NO_MODEL } from "../assistant/respond.mjs";
import { appendAttestation } from "../harness/attest.mjs";
import { createWebServer, startWeb } from "../web/server.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/dashboard/", import.meta.url));
const TOKEN = ["tok", "z".repeat(30)].join("-");
const KEY = ["fake", "gemini", "k".repeat(24)].join("-");
const KEY_ENV = { NIGHTSHIFT_GEMINI_API_KEY: KEY };
const NOW = "2026-12-20T13:00:00.000Z";
const NOTE_START = "Showing the most recent ";
const MARKER = "zebra-marker-question";
const COOKIE = { cookie: `ns_k=${TOKEN}` };
const JSON_TYPE = { "content-type": "application/json" };

const temps = [];
const open = [];
after(async () => {
  for (const close of open) await close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

// A runs directory holding the synthetic attestation log and the files the dashboard tests use.
function runsDir() {
  const dir = path.join(tmp("ns-web-"), "runs");
  fs.cpSync(FIXTURES, dir, { recursive: true });
  fs.rmSync(path.join(dir, "real-night-attestations.jsonl"));
  fs.renameSync(path.join(dir, "synthetic-attestations.jsonl"), path.join(dir, "attestations.jsonl"));
  return dir;
}

const reply = (status, body) => ({ status, json: async () => body });
const LIST = { models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] };
const says = (text) => async () => reply(200, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });

// A Gemini fake: the model list is answered, `generate` answers the generateContent call.
function gemini(generate = says("Nothing was kept.")) {
  const calls = [];
  const fetch = async (url, init) => {
    if (new URL(url).pathname === "/v1beta/models") return reply(200, LIST);
    calls.push(String(url));
    return generate(url, init);
  };
  return { fetch, calls };
}

function request(port, { method = "GET", target = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const ask = (port, question, headers = COOKIE) =>
  request(port, { method: "POST", target: "/api/chat", headers: { ...JSON_TYPE, ...headers }, body: JSON.stringify({ question }) });

// An injected overnight collector: no test of the server reaches Google or the connection store.
function collectorOf(results) {
  const calls = [];
  return { calls, collect: async (window) => (calls.push(window), results) };
}

async function boot(options = {}) {
  const ctl = { clock: 1_000_000, now: NOW };
  const logs = [];
  const runs = options.runs ?? runsDir();
  const server = createWebServer({
    repo: ROOT,
    runs,
    env: KEY_ENV,
    fetch: gemini().fetch,
    now: () => ctl.now,
    log: (line) => logs.push(String(line)),
    token: TOKEN,
    outDir: path.join(tmp("ns-web-out-"), "dashboard"),
    timeoutMs: 2_000,
    clock: () => ctl.clock,
    overnight: collectorOf([]),
    workRepo: null,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  open.push(close);
  return { port: server.address().port, ctl, logs, runs, close, server };
}

const listing = (dir) => {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else out.push(`${path.relative(dir, file)}:${fs.statSync(file).size}:${fs.statSync(file).mtimeMs}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
};

test("no token, or a wrong one, is 401 on every route", async () => {
  const { port } = await boot();
  const routes = [
    ["GET", "/"], ["GET", "/app.js"], ["GET", "/app.css"], ["GET", "/logo.svg"], ["GET", "/api/status"], ["POST", "/api/chat"],
    ["GET", "/dashboard/"], ["GET", "/dashboard/index.html"], ["GET", "/nothing"], ["DELETE", "/"],
    ["GET", "/api/reports"], ["GET", "/api/reports/night-20261220-r1"],
  ];
  for (const [method, target] of routes) {
    for (const headers of [{}, { cookie: "ns_k=wrong" }, { cookie: `other=${TOKEN}` }]) {
      const res = await request(port, { method, target, headers });
      assert.equal(res.status, 401, `${method} ${target}`);
      assert.doesNotMatch(res.text, new RegExp(TOKEN));
    }
  }
  assert.equal((await request(port, { target: "/?k=wrong" })).status, 401);
  // The query only counts on GET /.
  assert.equal((await request(port, { target: `/api/status?k=${TOKEN}` })).status, 401);
});

test("?k= sets the cookie and redirects, then the cookie works", async () => {
  const { port } = await boot();
  const res = await request(port, { target: `/?k=${TOKEN}` });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/");
  const cookie = res.headers["set-cookie"][0];
  assert.ok(cookie.startsWith(`ns_k=${TOKEN};`));
  for (const part of ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=43200"]) assert.ok(cookie.includes(part), part);
  assert.ok(!cookie.includes("Secure"));
  const secure = await request(port, { target: `/?k=${TOKEN}`, headers: { "x-forwarded-proto": "https" } });
  assert.ok(secure.headers["set-cookie"][0].includes("; Secure"));

  const page = await request(port, { headers: { cookie: cookie.split(";")[0] } });
  assert.equal(page.status, 200);
  assert.match(page.text, /<main>/);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.equal(page.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'self'");
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  // The page's script and styles exist now; anything else is 404 or 405.
  assert.equal((await request(port, { target: "/app.js", headers: COOKIE })).status, 200);
  assert.equal((await request(port, { target: "/app.css", headers: COOKIE })).status, 200);
  const logo = await request(port, { target: "/logo.svg", headers: COOKIE });
  assert.equal(logo.status, 200);
  assert.equal(logo.headers["content-type"], "image/svg+xml");
  assert.match(logo.text, /^<svg /);
  assert.doesNotMatch(logo.text, /<script|\son[a-z]+=/i);
  assert.equal((await request(port, { target: "/other", headers: COOKIE })).status, 404);
  assert.equal((await request(port, { method: "POST", target: "/", headers: COOKIE })).status, 405);
  assert.equal((await request(port, { target: "/api/chat", headers: COOKIE })).status, 405);
});

const NEEDS_LINK =
  "This page needs its access link: open the link printed in the server's terminal again (the key changes each time the server restarts), and if you just did and still see this, your browser is refusing the cookie, so allow cookies for this site.";

test("the cookie is Lax, HttpOnly, Path=/, twelve hours, and Secure only behind https", async () => {
  const { port } = await boot();
  for (const target of [`/?k=${TOKEN}`, `/${TOKEN}/`]) {
    const plainRes = await request(port, { target });
    const cookie = plainRes.headers["set-cookie"][0];
    for (const part of ["SameSite=Lax", "HttpOnly", "Path=/", "Max-Age=43200"]) assert.ok(cookie.includes(part), part);
    assert.ok(!cookie.includes("SameSite=Strict"));
    assert.ok(!cookie.includes("Secure"));
    const https = await request(port, { target, headers: { "x-forwarded-proto": "https" } });
    assert.ok(https.headers["set-cookie"][0].includes("Secure"));
  }
});

test("the key as the first path segment signs in without a query string", async () => {
  const { port } = await boot();
  for (const target of [`/${TOKEN}/`, `/${TOKEN}`]) {
    assert.ok(!target.includes("?"));
    const res = await request(port, { target });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, "/");
    assert.equal(res.headers["cache-control"], "no-store");
    const cookie = res.headers["set-cookie"][0];
    assert.ok(cookie.startsWith(`ns_k=${TOKEN};`));
    const page = await request(port, { headers: { cookie: cookie.split(";")[0] } });
    assert.equal(page.status, 200);
    assert.match(page.text, /<main>/);
  }
});

test("a wrong, short or extended key path reveals nothing and sets no cookie", async () => {
  const { port } = await boot();
  const wrong = ["tok", "y".repeat(30)].join("-");
  for (const target of [`/${wrong}/`, "/short/", `/${TOKEN}/extra`, `/${TOKEN}/extra/`]) {
    const res = await request(port, { target });
    assert.equal(res.status, 401, target);
    assert.equal(res.text, `${NEEDS_LINK}\n`);
    assert.equal(res.headers["set-cookie"], undefined);
    assert.ok(!JSON.stringify(res.headers).includes(TOKEN));
  }
  const withCookie = await request(port, { target: `/${TOKEN}/extra`, headers: COOKIE });
  assert.equal(withCookie.status, 404);
  assert.ok(!withCookie.text.includes(TOKEN));
});

test("every 401 is the one sentence, and a POST to the key path is not a sign-in", async () => {
  const { port } = await boot();
  for (const [method, target] of [["GET", "/"], ["GET", "/api/status"], ["POST", "/api/chat"], ["GET", "/dashboard/"]]) {
    const res = await request(port, { method, target });
    assert.equal(res.status, 401, target);
    assert.equal(res.text, `${NEEDS_LINK}\n`);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.match(res.headers["content-type"], /^text\/plain; charset=utf-8/i);
  }
  const post = await request(port, { method: "POST", target: `/${TOKEN}/` });
  assert.ok([401, 405].includes(post.status));
  assert.equal(post.headers["set-cookie"], undefined);
});

test("the log never shows a key in the path", async () => {
  const { port, logs } = await boot();
  const wrong = ["tok", "y".repeat(30)].join("-");
  await request(port, { target: `/${TOKEN}/` });
  await request(port, { target: `/${wrong}/` });
  await request(port, { target: `/${wrong}/more` });
  await request(port, { target: `/${TOKEN}/extra`, headers: COOKIE });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const text = logs.join("\n");
  assert.ok(!text.includes(TOKEN));
  assert.ok(!text.includes(wrong));
  assert.ok(logs.some((line) => line.includes("GET /<key> 302")));
  assert.ok(logs.some((line) => line.includes("GET /<key> 401")));
});

test("status reports the model path and the start time", async () => {
  const on = await boot();
  const status = await request(on.port, { target: "/api/status", headers: COOKIE });
  assert.equal(status.status, 200);
  assert.equal(status.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(status.text), { dashboardGeneratedAt: null, modelPath: true, serverStartedAt: NOW });
  const off = await boot({ env: {} });
  assert.equal(JSON.parse((await request(off.port, { target: "/api/status", headers: COOKIE })).text).modelPath, false);
});

test("a usual question is answered by the model, and what is read aloud is that answer", async () => {
  const model = gemini(says("Nothing was kept."));
  const { port } = await boot({ fetch: model.fetch });
  const res = await ask(port, "what was rejected");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const body = JSON.parse(res.text);
  assert.deepEqual([body.topic, body.model, body.text, body.speech], ["model", "answered", "Nothing was kept.", "Nothing was kept."]);
  assert.equal(model.calls.length, 1);
  // Slash commands are text here: they are questions like any other.
  assert.equal((await ask(port, "/help")).status, 200);
  assert.equal(model.calls.length, 2);
});

test("the turns the page sends reach the model, and anything else in their place is ignored", async () => {
  const bodies = [];
  const fetch = gemini(async (url, init) => {
    bodies.push(JSON.parse(init.body).contents.map((c) => c.parts[0].text));
    return says("Nothing was kept.")();
  }).fetch;
  const { port } = await boot({ fetch });
  const send = (body) => request(port, { method: "POST", target: "/api/chat", headers: { ...JSON_TYPE, ...COOKIE }, body: JSON.stringify(body) });
  assert.equal((await send({ question: "and?", history: [{ question: "a", answer: "b" }] })).status, 200);
  assert.equal((await send({ question: "and?", history: "nonsense" })).status, 200);
  assert.deepEqual(bodies, [["a", "b", "and?"], ["and?"]]);
});

test("a model reply that fails grounding is discarded", async () => {
  const { port } = await boot({ fetch: gemini(says("word ".repeat(200))).fetch });
  const body = JSON.parse((await ask(port, `tell me a story ${MARKER}`)).text);
  assert.equal(body.model, "discarded");
  assert.equal(body.text, NO_ANSWER);
  assert.ok(body.speech.length > 0);
});

test("a grounded model reply is answered, and without a key the model is absent", async () => {
  const { port } = await boot({ fetch: gemini(says("Nothing was kept.")).fetch });
  const body = JSON.parse((await ask(port, "and then?")).text);
  assert.equal(body.model, "answered");
  assert.equal(body.topic, "model");
  const absent = await boot({ env: {} });
  const none = JSON.parse((await ask(absent.port, "and then?")).text);
  assert.equal(none.model, "absent");
  assert.equal(none.text, NO_KEY);
});

test("a model that never answers fails within the timeout, and the reply says so", async () => {
  const { port } = await boot({ fetch: () => new Promise(() => {}), timeoutMs: 100 });
  const started = Date.now();
  const body = JSON.parse((await ask(port, "and then?")).text);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(body.model, "failed");
  assert.equal(body.text, NO_MODEL);
});

// A runs directory with one finished session and its attested runs, all days before the window.
function sessionRuns() {
  const runs = path.join(tmp("ns-web-old-"), "runs");
  fs.mkdirSync(runs, { recursive: true });
  const write = (name, state, events = []) => {
    fs.mkdirSync(path.join(runs, name), { recursive: true });
    fs.writeFileSync(path.join(runs, name, "state.json"), JSON.stringify(state));
    if (events.length) fs.writeFileSync(path.join(runs, name, "log.ndjson"), events.map((e) => JSON.stringify(e)).join("\n"));
  };
  const started = "2026-12-10T22:00:00.000Z";
  const ended = "2026-12-10T23:30:00.000Z";
  write("s1", { runId: "s1", chore: "schedule", status: "done", createdAt: started, steps: {} }, [{ ts: ended, event: "session_end", endedAt: ended }]);
  const chain = path.join(runs, "attestations.jsonl");
  for (const [id, at] of [["s1-c1", started], ["s1-c2", ended]]) {
    const entry = appendAttestation(
      chain,
      { runId: id, chore: "fake-chore", candidate: { id: "c1", key: "k1", family: "f", title: "Bump" }, commit: "c".repeat(40), branch: null, gate: { pass: false, digest: "0".repeat(64), stages: [] }, decision: "reject", reason: "tests got worse" },
      () => at,
    );
    write(id, { runId: id, chore: "fake-chore", status: "done", createdAt: at, steps: { attest: { status: "done", result: { ...entry, decision: "reject" } } }, summary: { decision: "reject", reason: "tests got worse" } });
  }
  return runs;
}

// Two nights: s1 on 10 December with two cycles, and a later one on 19 December that was opened twice.
function twoNights() {
  const runs = sessionRuns();
  const write = (id, createdAt, ended, cycles) => {
    const steps = Object.fromEntries(Array.from({ length: cycles }, (_, i) => [`cycle-${i + 1}`, { status: "done", attempts: 1, result: { ok: true } }]));
    fs.mkdirSync(path.join(runs, id));
    fs.writeFileSync(path.join(runs, id, "state.json"), JSON.stringify({ runId: id, chore: "schedule", status: "done", createdAt, steps }));
    if (ended) fs.writeFileSync(path.join(runs, id, "log.ndjson"), JSON.stringify({ ts: ended, event: "session_end", endedAt: ended }));
  };
  write("s2-first", "2026-12-19T13:00:00.000Z", "2026-12-19T13:05:00.000Z", 1);
  write("s2", "2026-12-19T19:00:00.000Z", "2026-12-20T01:15:00.000Z", 3);
  // The page only falls back to a session that has a run of its own.
  fs.mkdirSync(path.join(runs, "s2-c1"));
  fs.writeFileSync(path.join(runs, "s2-c1", "state.json"), JSON.stringify({ runId: "s2-c1", chore: "fake-chore", status: "done", createdAt: "2026-12-19T19:00:01.000Z", steps: {} }));
  write("cut-short", "2026-12-15T19:00:00.000Z", null, 2);
  return runs;
}

const PICKED = "Showing the night of Thursday 10 December 2026, the one you picked: run s1, 22:00 to 23:30.";

test("?night= puts that night on the page and in the chat, and both say so in words", async () => {
  const overnight = collectorOf([]);
  let told = "";
  const fetch = gemini(async (url, init) => {
    told = init.body;
    return says(JSON.stringify({ about_run: true, about_day: false, about_yesterday: false, reply: "The gate refused 2 changes." }))();
  }).fetch;
  const { port } = await boot({ runs: twoNights(), overnight, fetch });
  const of = async (query) => JSON.parse((await briefingGet(port, query)).text);

  const picked = await of("?tz=UTC&night=2026-12-10");
  assert.deepEqual(picked.night, { picked: true, found: true, text: PICKED });
  assert.match(picked.verdict.text, /2/);
  assert.ok(picked.sections.some((section) => section.id === "overnight"));
  assert.ok(overnight.calls.at(-1).since > "2026-12-19", "the mail stays that of last night");

  const latest = await of("?tz=UTC");
  assert.equal(latest.night.text, "Showing the latest night, Saturday 19 December 2026: run s2, 19:00 to 01:15.");
  assert.equal((await of("?tz=UTC&night=2026-12-19")).night.text, "Showing the night of Saturday 19 December 2026, the one you picked: run s2, 19:00 to 01:15.");
  assert.match((await of("?tz=UTC&night=2026-12-15")).night.text, /run cut-short, 19:00 to no recorded end\.$/);
  // The date is the reader's: 22:00 UTC on the 10th is the 11th in India.
  assert.equal((await of("?tz=Asia/Kolkata&night=2026-12-11")).night.text, "Showing the night of Friday 11 December 2026, the one you picked: run s1, 03:30 to 05:00.");

  const chat = await request(port, { method: "POST", target: "/api/chat?tz=UTC&night=2026-12-10", headers: { ...JSON_TYPE, ...COOKIE }, body: JSON.stringify({ question: "what happened last night?" }) });
  assert.equal(JSON.parse(chat.text).note, PICKED);
  assert.ok(told.includes(`${PICKED} When the developer says last night`));
});

test("a night with no run, or an address that is no date, says so and never shows another night", async () => {
  const { port } = await boot({ runs: twoNights() });
  for (const [night, words] of [
    ["2026-12-12", "No overnight run is recorded for the night of Saturday 12 December 2026, the one you picked."],
    ["yesterday", "The night in this address is not a date. Write it as 2026-12-19."],
    ["2026-13-45", "The night in this address is not a date. Write it as 2026-12-19."],
  ]) {
    const body = JSON.parse((await briefingGet(port, `?tz=UTC&night=${night}`)).text);
    assert.deepEqual(body.night, { picked: true, found: false, text: words });
    assert.ok(!JSON.stringify(body.sections).includes("s1-c1"));
  }
  const bare = await boot({ runs: emptyRuns() });
  assert.equal(JSON.parse((await briefingGet(bare.port, "?tz=UTC")).text).night.text, "No night is shown: no overnight run is recorded.");
  const single = await boot({ runs: nightRuns() });
  assert.match(JSON.parse((await briefingGet(single.port, "?tz=UTC")).text).night.text, /^Showing the latest runs\. They were started one by one/);
});

test("an access link keeps the night it names", async () => {
  const { port } = await boot();
  for (const target of [`/${TOKEN}?night=2026-12-19`, `/?k=${TOKEN}&night=2026-12-19`]) {
    assert.equal((await request(port, { target })).headers.location, "/?night=2026-12-19");
  }
  assert.equal((await request(port, { target: `/${TOKEN}?night=//evil.example` })).headers.location, "/?night=%2F%2Fevil.example");
  assert.equal((await request(port, { target: `/${TOKEN}` })).headers.location, "/");
});

test("an empty window names the session it reads, or says nothing ran when there is none", async () => {
  const { port } = await boot({ runs: sessionRuns() });
  const body = JSON.parse((await ask(port, "status")).text);
  const note = `${NOTE_START}session, s1, 2026-12-10 22:00 to 2026-12-10 23:30 UTC; nothing ran in the last overnight window.`;
  assert.equal(body.note, note);
  assert.ok(!body.text.includes("nothing ran in the last overnight window"));
  assert.ok(!body.speech.includes("nothing ran in the last overnight window"));
  assert.ok(body.text.length > 0);
  assert.notEqual(body.text.split("\n")[0], note);

  const bare = path.join(tmp("ns-web-none-"), "runs");
  fs.mkdirSync(bare, { recursive: true });
  const nothing = await boot({ runs: bare });
  const none = JSON.parse((await ask(nothing.port, "status")).text);
  assert.equal(none.note, null);
});

test("bad requests are refused with fixed sentences", async () => {
  const { port } = await boot();
  const post = (headers, body) => request(port, { method: "POST", target: "/api/chat", headers: { ...COOKIE, ...headers }, body });
  assert.equal((await post(JSON_TYPE, "x".repeat(33_000))).status, 413);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: "a".repeat(33_000) }))).status, 413);
  assert.equal((await post(JSON_TYPE, "{not json")).status, 400);
  assert.equal((await post(JSON_TYPE, "")).status, 400);
  assert.equal((await post({ "content-type": "text/plain" }, JSON.stringify({ question: "status" }))).status, 400);
  assert.equal((await post({}, JSON.stringify({ question: "status" }))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: "" }))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: "   " }))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: 7 }))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify([]))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: "a".repeat(501) }))).status, 400);
  assert.equal((await post(JSON_TYPE, JSON.stringify({ question: "a".repeat(500) }))).status, 200);
  const bad = await post(JSON_TYPE, "{not json");
  assert.doesNotMatch(bad.text, /SyntaxError|at |\.mjs/);
});

test("the 21st request in a minute is 429, and the limit frees with the clock", async () => {
  const { port, ctl } = await boot();
  for (let i = 0; i < 20; i += 1) assert.equal((await ask(port, "what was rejected")).status, 200, `request ${i + 1}`);
  const limited = await ask(port, "what was rejected");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  ctl.clock += 61_000;
  assert.equal((await ask(port, "what was rejected")).status, 200);
});

test("a second request while one is in flight is 429", async () => {
  let release;
  let entered;
  const gate = new Promise((resolve) => (release = resolve));
  const reached = new Promise((resolve) => (entered = resolve));
  const model = gemini(async () => {
    entered();
    await gate;
    return says("Nothing was kept.")();
  });
  const { port } = await boot({ fetch: model.fetch });
  const first = ask(port, "and then?");
  await reached;
  const second = await ask(port, "what was rejected");
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers["retry-after"]) >= 1);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await ask(port, "what was rejected")).status, 200);
});

test("the dashboard regenerates when the log changes, at most every 10 seconds, and serves only generated files", async () => {
  const tracked = path.join(ROOT, "dashboard");
  const before = listing(tracked);
  const { port, ctl, runs } = await boot();
  const get = (target) => request(port, { target, headers: COOKIE });

  ctl.now = "2026-12-20T13:00:01.000Z";
  const first = await get("/dashboard/");
  assert.equal(first.status, 200);
  assert.match(first.headers["content-type"], /text\/html/);
  assert.equal(first.headers["x-generated-at"], "2026-12-20T13:00:01.000Z");
  assert.equal(first.headers["x-dashboard-status"], undefined);
  assert.match(first.text, /<html/);
  assert.equal((await get("/dashboard/index.html")).status, 200);
  for (const asset of ["page.css", "page.js", "chain.js"]) assert.equal((await get(`/dashboard/${asset}`)).status, 200, asset);
  assert.match((await get("/dashboard/page.css")).headers["content-type"], /text\/css/);
  assert.match((await get("/dashboard/page.js")).headers["content-type"], /javascript/);
  assert.equal(JSON.parse((await request(port, { target: "/api/status", headers: COOKIE })).text).dashboardGeneratedAt, "2026-12-20T13:00:01.000Z");

  ctl.clock += 1_000;
  ctl.now = "2026-12-20T13:00:02.000Z";
  assert.equal((await get("/dashboard/")).headers["x-generated-at"], "2026-12-20T13:00:01.000Z");

  const log = path.join(runs, "attestations.jsonl");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(log, later, later);
  ctl.clock += 4_000;
  ctl.now = "2026-12-20T13:00:06.000Z";
  assert.equal((await get("/dashboard/")).headers["x-generated-at"], "2026-12-20T13:00:01.000Z", "within 10 seconds");
  ctl.clock += 7_000;
  ctl.now = "2026-12-20T13:00:13.000Z";
  assert.equal((await get("/dashboard/")).headers["x-generated-at"], "2026-12-20T13:00:13.000Z");
  ctl.clock += 60_000;
  ctl.now = "2026-12-20T13:01:13.000Z";
  assert.equal((await get("/dashboard/")).headers["x-generated-at"], "2026-12-20T13:00:13.000Z", "nothing changed");

  for (const target of [
    "/dashboard/../package.json", "/dashboard/%2e%2e%2fpackage.json", "/dashboard/..%2f..%2fpackage.json", "/dashboard/%2e%2e/package.json",
    "/dashboard/..%5cpackage.json", "/dashboard/%2Fetc%2Fpasswd", "/dashboard/night-..%2fx.html", "/dashboard/%00", "/dashboard/%zz",
    "/dashboard/unknown.html", "/dashboard/night-nothing.html", "/dashboard/gen-x/index.html", "/dashboard/package.json",
  ]) {
    assert.equal((await get(target)).status, 404, target);
  }
  assert.equal((await get("/dashboard/night-synthetic-night.html")).status, 200);
  assert.equal((await request(port, { method: "POST", target: "/dashboard/", headers: COOKIE })).status, 405);
  assert.deepEqual(listing(tracked), before, "the tracked dashboard folder is untouched");
});

test("an empty log gives 503 with a sentence, and a stale copy is served when regeneration fails", async () => {
  const runs = runsDir();
  const log = path.join(runs, "attestations.jsonl");
  const good = fs.readFileSync(log);
  fs.writeFileSync(log, "");
  const { port, ctl } = await boot({ runs });
  const get = () => request(port, { target: "/dashboard/", headers: COOKIE });
  const empty = await get();
  assert.equal(empty.status, 503);
  assert.match(empty.text, /^The dashboard cannot be generated right now\./);
  assert.doesNotMatch(empty.text, /attestation|\.jsonl|\.mjs/);

  fs.writeFileSync(log, good);
  ctl.clock += 11_000;
  ctl.now = "2026-12-20T13:00:30.000Z";
  assert.equal((await get()).status, 200);

  fs.writeFileSync(log, "");
  ctl.clock += 11_000;
  const stale = await get();
  assert.equal(stale.status, 200);
  assert.equal(stale.headers["x-dashboard-status"], "stale");
  assert.equal(stale.headers["x-generated-at"], "2026-12-20T13:00:30.000Z");
});

test("startup prints the four lines, the token only on the open line, and logs stay clean", async () => {
  const runs = runsDir();
  const lines = [];
  const sha = "a1b2c3d4e5f6".padEnd(40, "0");
  const started = await startWeb({
    port: 0,
    repo: ROOT,
    runs,
    env: KEY_ENV,
    fetch: gemini(says("word ".repeat(200))).fetch,
    now: () => NOW,
    log: (line) => lines.push(String(line)),
    exec: (_cmd, _args, _options, done) => done(null, `${sha}\n`),
    signals: false,
    outDir: path.join(tmp("ns-web-out-"), "dashboard"),
  });
  open.push(async () => {
    started.server.closeAllConnections();
    await new Promise((resolve) => started.server.close(resolve));
  });
  const { port, token } = started;
  assert.ok(token.length >= 32);
  const base = `http://127.0.0.1:${port}`;
  assert.deepEqual(lines.slice(0, 4), [
    `web: listening on ${base}`,
    `web: open ${base}/?k=${token}`,
    "web: model path on",
    `web: code a1b2c3d4e5f6 started ${NOW}`,
  ]);
  assert.equal(lines.length, 4);

  const cookie = { cookie: `ns_k=${token}` };
  assert.equal((await request(port, { target: "/", headers: cookie })).status, 200);
  assert.equal((await ask(port, `tell me ${MARKER}`, cookie)).status, 200);
  assert.equal((await request(port, { target: `/?k=${token}` })).status, 302);
  assert.equal((await request(port, { target: "/dashboard/", headers: cookie })).status, 200);
  const after = lines.slice(4);
  assert.ok(after.length >= 4);
  for (const line of after) {
    assert.doesNotMatch(line, new RegExp(`${token}|${KEY}|${MARKER}|ns_k`), line);
    assert.match(line, /^(web: [A-Z]+ \/\S* \d{3} \d+|web: chat topic \w+( model \w+)?|assistant: .*)$/, line);
  }
  assert.ok(after.some((line) => line.startsWith("web: GET /dashboard/ 200 ")));
  assert.ok(after.some((line) => line === "web: GET / 302 " + line.split(" ").at(-1)));
  assert.ok(after.some((line) => line.startsWith("web: chat topic unknown model discarded")));
});

test("a configured token is used, a short one is not, and two instances run side by side", async () => {
  const configured = ["configured", "t".repeat(20)].join("-");
  const make = async (env) => {
    const started = await startWeb({ port: 0, repo: ROOT, runs: runsDir(), env, now: () => NOW, log: () => {}, exec: (_c, _a, _o, done) => done(new Error("no git")), signals: false });
    open.push(async () => {
      started.server.closeAllConnections();
      await new Promise((resolve) => started.server.close(resolve));
    });
    return started;
  };
  const one = await make({ NIGHTSHIFT_WEB_TOKEN: configured });
  const two = await make({ NIGHTSHIFT_WEB_TOKEN: "short" });
  assert.equal(one.token, configured);
  assert.notEqual(two.token, "short");
  assert.notEqual(one.port, two.port);
  const status = (started, token) => request(started.port, { target: "/api/status", headers: { cookie: `ns_k=${token}` } });
  assert.equal((await status(one, one.token)).status, 200);
  assert.equal((await status(two, two.token)).status, 200);
  assert.equal((await status(one, two.token)).status, 401);
  assert.equal((await status(two, one.token)).status, 401);
  await assert.rejects(() => startWeb({ port: 0, host: "0.0.0.0", repo: ROOT, runs: runsDir(), env: {}, log: () => {}, signals: false }), /loopback/);
});

// ---- /api/briefing -----------------------------------------------------------------------------------

const briefingGet = (port, query = "", headers = COOKIE) => request(port, { target: `/api/briefing${query}`, headers });
const sourceResult = (source, items, status = "ok", reason = null) => ({ source, status, reason, items });

// One attested rejected run, a minute before NOW, with a pull request and an unavailable check.
function nightRuns() {
  const runs = path.join(tmp("ns-web-night-"), "runs");
  fs.mkdirSync(runs, { recursive: true });
  const chain = path.join(runs, "attestations.jsonl");
  const runId = "night-20261220-r1-c1";
  const at = "2026-12-20T12:59:00.000Z";
  const stages = [{ name: "scope", status: "passed", detail: "ok" }, { name: "static-analysis", status: "unavailable", detail: "none" }];
  const entry = appendAttestation(
    chain,
    { runId, chore: "fake-chore", candidate: { title: "Tidy notes" }, commit: "ab".repeat(20), branch: `nightshift/${runId}`, gate: { stages }, decision: "reject", reason: "gate red", proposal: { number: 7, url: "https://github.com/o/r/pull/7", closed: false } },
    () => at,
  );
  const done = (result) => ({ status: "done", attempts: 1, result });
  const steps = { triage: done({ pick: { title: "Tidy notes" } }), build: done({ ok: true, attempts: [{ attempt: 1, code: 0 }] }), gate: done({ stages }), attest: done({ ...entry }) };
  fs.mkdirSync(path.join(runs, runId));
  fs.writeFileSync(path.join(runs, runId, "state.json"), JSON.stringify({ runId, chore: "fake-chore", status: "done", createdAt: at, steps, summary: { decision: "reject" } }));
  return runs;
}

const MAIL_ITEM = (text, ref = "gmail:m1") => ({ at: "2026-12-20T05:00:00.000Z", who: "Ann <ann@x.org>", text, ref });
const EVENT_ITEM = { at: "2026-12-20T09:00:00.000Z", who: "boss@x.org", text: "Standup", ref: "calendar:e1" };
const emptyRuns = () => {
  const dir = path.join(tmp("ns-web-bare-"), "runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "attestations.jsonl"), "");
  return dir;
};

test("/api/briefing needs the cookie, and the body is the briefing itself with the sections in order", async () => {
  const overnight = collectorOf([sourceResult("gmail", [MAIL_ITEM("Urgent \u2014 call me")]), sourceResult("calendar", [EVENT_ITEM])]);
  const { port, logs } = await boot({ runs: nightRuns(), overnight });
  const denied = await briefingGet(port, "", {});
  assert.equal(denied.status, 401);
  assert.equal(overnight.calls.length, 0);

  const res = await briefingGet(port, "?tz=UTC");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const body = JSON.parse(res.text);
  assert.deepEqual(Object.keys(body).sort(), ["generatedAt", "night", "note", "sections", "unavailable", "verdict", "window"]);
  assert.deepEqual(body.sections.map((s) => s.id), ["yourDay", "whileYouSlept", "highlights", "overnight"]);
  assert.equal(body.sections[0].lines[0].text, "09:00 Standup");
  const card = body.sections[3].card;
  assert.equal(card.pullRequest.label, "Pull request #7 open");
  assert.equal(card.checks.total, 2);
  assert.equal(card.notComputed.text, "1 check not computed");
  assert.equal(overnight.calls.length, 1);
  assert.ok(typeof overnight.calls[0].since === "string" && overnight.calls[0].until === NOW);
  assert.ok(logs.includes("web: briefing sections yourDay,whileYouSlept,highlights,overnight"));
  assert.ok(logs.every((line) => !line.includes("call me") && !line.includes("Standup")));
});

test("the chat is told the mail and calendar lines the briefing shows, in the reader's time zone and cleaned", async () => {
  const overnight = collectorOf([sourceResult("gmail", [MAIL_ITEM(`Urgent ${KEY} \u2014 call me`)]), sourceResult("calendar", [EVENT_ITEM])]);
  let told = "";
  const fetch = gemini(async (url, init) => {
    told = JSON.parse(init.body).systemInstruction.parts[0].text;
    return says(JSON.stringify({ about_run: false, about_day: true, reply: "You have 1 message, from Ann." }))();
  }).fetch;
  const { port, logs } = await boot({ runs: nightRuns(), overnight, fetch });
  const shown = JSON.parse((await briefingGet(port, "?tz=Asia/Kolkata")).text);
  const res = await request(port, { method: "POST", target: "/api/chat?tz=Asia/Kolkata", headers: { ...JSON_TYPE, ...COOKIE }, body: JSON.stringify({ question: "any mail?" }) });
  assert.deepEqual([JSON.parse(res.text).model, JSON.parse(res.text).text], ["answered", "You have 1 message, from Ann."]);
  const section = told.slice(told.indexOf("\n\nMAIL AND CALENDAR\n"));
  for (const line of shown.sections.filter((s) => s.id !== "overnight").flatMap((s) => s.lines)) assert.ok(section.includes(`- ${line.text}`), line.text);
  assert.ok(section.includes("- 14:30 Standup"));
  assert.ok(!told.includes(KEY));
  // The page's own mail is reused, however long ago it was read; a page that is loaded again reads it again.
  assert.equal(overnight.calls.length, 1);
  await briefingGet(port);
  assert.equal(overnight.calls.length, 2);
  // A question asked before any page was loaded reads the same window.
  const early = collectorOf([sourceResult("calendar", [EVENT_ITEM])]);
  const first = await boot({ runs: nightRuns(), overnight: early });
  await ask(first.port, "any mail?");
  assert.deepEqual(early.calls, [overnight.calls[0]]);
  assert.ok(logs.every((line) => !line.includes("Ann") && !line.includes("Standup")));
});

test("the chat still answers about the run when the briefing cannot be built", async () => {
  const { port, logs } = await boot({ overnight: { collect: async () => { throw new Error("boom"); } } });
  assert.equal(JSON.parse((await ask(port, "what was rejected")).text).model, "answered");
  assert.ok(logs.includes("web: chat without the briefing, which could not be built"));
});

test("/api/briefing: mail only has no your day; read and empty says so; skipped and failed are only in unavailable", async () => {
  const mailOnly = await boot({ runs: emptyRuns(), overnight: collectorOf([sourceResult("gmail", [MAIL_ITEM("Hello \u2014 hi")]), sourceResult("calendar", [], "skipped", "not configured")]) });
  const mail = JSON.parse((await briefingGet(mailOnly.port)).text);
  assert.deepEqual(mail.sections.map((s) => s.id), ["whileYouSlept"]);
  assert.deepEqual(mail.unavailable, [{ kind: "calendar", status: "skipped", reason: "not configured" }]);

  const skipped = await boot({ runs: emptyRuns(), overnight: collectorOf([sourceResult("gmail", [], "skipped", "not configured"), sourceResult("calendar", [], "skipped", "not configured")]) });
  const none = JSON.parse((await briefingGet(skipped.port)).text);
  assert.deepEqual(none.sections, []);
  assert.deepEqual(none.unavailable.map((entry) => [entry.kind, entry.status]), [["calendar", "skipped"], ["mail", "skipped"]]);
  assert.match(none.verdict.text, /^Nothing was recorded for /);
  assert.ok(skipped.logs.includes("web: briefing sections none"));

  const failing = await boot({ runs: nightRuns(), overnight: collectorOf([sourceResult("gmail", [], "failed", "gmail request failed"), sourceResult("calendar", [], "ok")]) });
  const failed = JSON.parse((await briefingGet(failing.port)).text);
  // The calendar was read and has no event: its section says so. The mail failed: no section, only the reason.
  assert.deepEqual(failed.sections.map((s) => s.id), ["yourDay", "overnight"]);
  assert.deepEqual(failed.unavailable, [{ kind: "mail", status: "failed", reason: "gmail request failed" }]);
});

test("/api/briefing: the access token and secrets in mail text never reach the response", async () => {
  const hostile = `Urgent \u2014 open ${TOKEN} and ${KEY}`;
  const { port } = await boot({ runs: emptyRuns(), overnight: collectorOf([sourceResult("gmail", [MAIL_ITEM(hostile)])]) });
  const res = await briefingGet(port);
  assert.equal(res.status, 200);
  assert.ok(!res.text.includes(TOKEN));
  assert.ok(!res.text.includes(KEY));
  assert.ok(res.text.includes("[redacted]") || !res.text.includes("open"));
});

// A runs directory the collector accepts (nightRuns above is thinner than the dashboard reads): one rejected run
// with a pull request and an uncomputed check, a minute after its session was created.
function reportRuns() {
  const runs = path.join(tmp("ns-web-report-"), "runs");
  const runId = "night-20261220-r1-c1";
  fs.mkdirSync(path.join(runs, "night-20261220-r1"), { recursive: true });
  fs.writeFileSync(path.join(runs, "night-20261220-r1", "state.json"), JSON.stringify({ status: "done", createdAt: "2026-12-20T12:58:00.000Z", steps: {} }));
  const stages = [{ name: "scope", status: "passed", detail: "ok" }, { name: "static-analysis", status: "unavailable", detail: "none" }];
  appendAttestation(
    path.join(runs, "attestations.jsonl"),
    { runId, chore: "fake-chore", candidate: { id: "c-1", title: "Tidy notes" }, baseCommit: "ab".repeat(20), gate: { pass: false, digest: "e".repeat(64), stages }, decision: "reject", reason: "gate red", proposal: { number: 7, url: "https://github.com/o/r/pull/7", closed: false } },
    () => "2026-12-20T12:59:00.000Z",
  );
  return runs;
}

// ---- /api/reports ------------------------------------------------------------------------------------
const reportsGet = (port, target = "/api/reports", headers = COOKIE) => request(port, { target, headers });

test("/api/reports and /api/reports/<id>: 401 without the cookie, JSON with it, cached never", async () => {
  const { port, logs } = await boot({ runs: reportRuns() });
  for (const target of ["/api/reports", "/api/reports/night-20261220-r1"]) assert.equal((await reportsGet(port, target, {})).status, 401, target);

  const list = await reportsGet(port);
  assert.equal(list.status, 200);
  assert.match(list.headers["content-type"], /^application\/json/);
  assert.equal(list.headers["cache-control"], "no-store");
  const body = JSON.parse(list.text);
  assert.equal(body.generatedAt, NOW);
  assert.deepEqual(body.nights.map((n) => n.id), ["night-20261220-r1"]);
  assert.deepEqual(body.nights[0].pullRequest, { number: 7, url: "https://github.com/o/r/pull/7", state: "open", text: "Pull request #7 open" });
  assert.equal(body.nights[0].notComputed, 1);

  const one = await reportsGet(port, "/api/reports/night-20261220-r1");
  assert.equal(one.status, 200);
  assert.equal(one.headers["cache-control"], "no-store");
  const detail = JSON.parse(one.text);
  assert.equal(detail.id, "night-20261220-r1");
  assert.equal(detail.durationMs, 60000);
  assert.equal(detail.notComputed.text, "1 check not computed");
  assert.deepEqual(detail.changes.map((c) => [c.key, c.outcome]), [["CHANGE", "discarded"]]);
  assert.deepEqual(logs.filter((line) => line.startsWith("web: reports")), ["web: reports list", "web: reports night night-20261220-r1"]);
});

test("/api/reports: only GET is allowed, and a bad or unknown id is 404", async () => {
  const { port } = await boot({ runs: reportRuns() });
  for (const target of ["/api/reports", "/api/reports/night-20261220-r1"]) {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await request(port, { method, target, headers: COOKIE });
      assert.equal(res.status, 405, `${method} ${target}`);
      assert.equal(res.headers.allow, "GET");
    }
  }
  for (const target of ["/api/reports/nope", "/api/reports/", "/api/reports/a%20b", "/api/reports/a%2Fb", "/api/reports/%E0%A4%A", "/api/reports/night-20261220-r1/x", "/api/reports/.."]) {
    const res = await reportsGet(port, target);
    assert.equal(res.status, 404, target);
    assert.equal(res.text, "Not found.\n", target);
  }
});

test("/api/reports: an empty or missing log gives no nights, a broken one the fixed 500", async () => {
  const empty = await boot({ runs: emptyRuns() });
  const none = await reportsGet(empty.port);
  assert.equal(none.status, 200);
  assert.deepEqual(JSON.parse(none.text), { generatedAt: NOW, nights: [] });
  assert.equal((await reportsGet(empty.port, "/api/reports/anything")).status, 404);

  const missing = path.join(tmp("ns-web-missing-"), "runs");
  const absent = await boot({ runs: missing });
  assert.deepEqual(JSON.parse((await reportsGet(absent.port)).text), { generatedAt: NOW, nights: [] });

  const broken = emptyRuns();
  fs.writeFileSync(path.join(broken, "attestations.jsonl"), "{not json\n");
  const bad = await boot({ runs: broken });
  for (const target of ["/api/reports", "/api/reports/x"]) {
    const res = await reportsGet(bad.port, target);
    assert.equal(res.status, 500, target);
    assert.deepEqual(JSON.parse(res.text), { error: "The reports could not be read right now." });
  }
});

test("/api/reports: the access token and secrets in a record never reach the response or the log", async () => {
  const runs = reportRuns();
  const file = path.join(runs, "attestations.jsonl");
  appendAttestation(file, { runId: "night-20261220-r1-c2", chore: "fake-chore", candidate: { id: "c-2", title: `Open ${TOKEN}` }, gate: { pass: false, digest: "f".repeat(64), stages: [{ name: "scope", status: "passed", detail: `key ${KEY} token ${TOKEN}` }, { name: "sonar", status: "unavailable", detail: `leak ${TOKEN}` }] }, decision: "reject", reason: `gate red: ${TOKEN} ${KEY}` }, () => "2026-12-20T12:59:30.000Z");
  const { port, logs } = await boot({ runs });
  for (const target of ["/api/reports", "/api/reports/night-20261220-r1"]) {
    const res = await reportsGet(port, target);
    assert.equal(res.status, 200, target);
    assert.ok(!res.text.includes(TOKEN), target);
    assert.ok(!res.text.includes(KEY), target);
  }
  assert.ok((await reportsGet(port, "/api/reports/night-20261220-r1")).text.includes("[redacted]"));
  assert.ok(logs.every((line) => !line.includes(TOKEN) && !line.includes(KEY)));
});

test("/dashboard/ routes are unchanged by the reports routes", async () => {
  const { port } = await boot();
  const index = await request(port, { target: "/dashboard/", headers: COOKIE });
  assert.equal(index.status, 200);
  assert.match(index.headers["content-type"], /^text\/html/);
  assert.equal((await request(port, { target: "/dashboard", headers: COOKIE })).status, 302);
  assert.equal((await request(port, { method: "POST", target: "/dashboard/", headers: COOKIE })).headers.allow, "GET");
});

test("/api/briefing: only GET is allowed", async () => {
  const { port } = await boot();
  for (const method of ["POST", "PUT", "DELETE"]) {
    const res = await request(port, { method, target: "/api/briefing", headers: COOKIE });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, "GET");
  }
});

test("/api/briefing: the tz parameter sets calendar clock times and a bad one falls back without an error", async () => {
  const overnight = collectorOf([sourceResult("calendar", [EVENT_ITEM])]);
  const { port } = await boot({ runs: emptyRuns(), overnight });
  const line = async (query) => {
    const res = await briefingGet(port, query);
    assert.equal(res.status, 200, query);
    return JSON.parse(res.text).sections[0].lines[0].text;
  };
  assert.equal(await line("?tz=UTC"), "09:00 Standup");
  assert.equal(await line("?tz=Asia/Kolkata"), "14:30 Standup");
  const own = new Intl.DateTimeFormat("en-GB", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(EVENT_ITEM.at));
  for (const bad of ["?tz=Not/AZone", "?tz=..%2F..%2Fx", "?tz=", "?tz=%00", "?tz=A/B/C/D"]) {
    assert.equal(await line(bad), `${own} Standup`, bad);
  }
  assert.equal(await line(""), `${own} Standup`);
});

test("/api/briefing: a collector that throws gives the fixed 500", async () => {
  const { port } = await boot({ overnight: { collect: async () => { throw new Error(`boom ${TOKEN}`); } } });
  const res = await briefingGet(port);
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.text), { error: "The briefing could not be built right now." });
});

test("/api/briefing without an injected collector and a config without userId fetches nothing", async () => {
  const repo = tmp("ns-web-repo-");
  fs.mkdirSync(path.join(repo, "ops"), { recursive: true });
  fs.writeFileSync(path.join(repo, "ops", "nightshift.report.json"), JSON.stringify({ window: { overnightFromHour: 18 } }));
  const { fetch, calls } = gemini();
  const { port } = await boot({ repo, runs: nightRuns(), overnight: undefined, fetch, env: { ...KEY_ENV, NIGHTSHIFT_CONNECTIONS_FILE: path.join(repo, "must-not-exist.json") } });
  const res = await briefingGet(port);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text).sections.map((s) => s.id), ["overnight"]);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(repo, "must-not-exist.json")), false);
});

test("nothing is written under runs/assistant and the Telegram files are not imported", async () => {
  const { port, runs } = await boot();
  await ask(port, "what was rejected");
  await request(port, { target: "/dashboard/", headers: COOKIE });
  assert.equal(fs.existsSync(path.join(runs, "assistant")), false);
  const source = fs.readFileSync(fileURLToPath(new URL("../web/server.mjs", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /^import .*telegram/im);
});
