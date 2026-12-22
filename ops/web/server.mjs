// The local web server behind the phone page: the page, the dashboard and a chat endpoint, from one process.
//
//   node ops/web/server.mjs [--port 8787] [--runs <dir>]
//
// A separate process from the Telegram listener: it never touches runs/assistant/. It listens on 127.0.0.1 only
// (a tunnel connects locally) and every request needs the access token printed once at startup.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { respond } from "../assistant/respond.mjs";
import { toSpeech } from "../assistant/answers.mjs";
import { modelKeyPresent } from "../assistant/model-answer.mjs";
import { readCommits } from "../assistant/reading.mjs";
import { generate } from "../dashboard/generate.mjs";
import { collect, NOT_RECORDED } from "../dashboard/collect.mjs";
import { reportDetail, reportList } from "../dashboard/reports.mjs";
import { redactText } from "../harness/redact.mjs";
import { stripControls } from "../report/morning.mjs";
import { loadEnvFile } from "../report/envfile.mjs";
import { currentReport, latestNight, overnightSince, pickedNight } from "../report/window.mjs";
import { buildBriefing } from "../report/briefing.mjs";
import { createOvernightCollector } from "../report/overnight.mjs";
import { readDiffs, readWork as readLocalWork } from "../report/yesterday.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(here, "..", "..");
const PAGE_DIR = path.join(here, "page");

export const DEFAULT_PORT = 8787;
// Room for a question and the turns before it.
const MAX_BODY = 32_768;
const MAX_QUESTION = 500;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const REGEN_MIN_MS = 10_000;
const COOKIE = "ns_k";
const COOKIE_MAX_AGE = 12 * 60 * 60;
const APP_CSP = "default-src 'self'; frame-ancestors 'self'";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const PAGE_FILES = { "/": "index.html", "/app.js": "app.js", "/app.css": "app.css", "/logo.svg": "logo.svg" };
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
// What generate writes: nothing else is ever served from a dashboard folder.
const DASHBOARD_FILE = /^(?:index\.html|page\.css|page\.js|chain\.js|night-[A-Za-z0-9_-][A-Za-z0-9._-]*\.html)$/;

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest();
const sameToken = (given, token) => typeof given === "string" && crypto.timingSafeEqual(sha256(given), sha256(token));

const NEEDS_LINK =
  "This page needs its access link: open the link printed in the server's terminal again (the key changes each time the server restarts), and if you just did and still see this, your browser is refusing the cookie, so allow cookies for this site.";
const KEY_MIN = 16;

const isKeyChar = (code) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95;

// The first path segment and what follows it, by a linear scan.
function firstSegment(rawPath) {
  if (!rawPath.startsWith("/")) return { segment: "", rest: "" };
  const next = rawPath.indexOf("/", 1);
  return next < 0 ? { segment: rawPath.slice(1), rest: "" } : { segment: rawPath.slice(1, next), rest: rawPath.slice(next) };
}

function looksLikeKey(segment) {
  if (segment.length < KEY_MIN) return false;
  for (let i = 0; i < segment.length; i += 1) if (!isKeyChar(segment.charCodeAt(i))) return false;
  return true;
}

// What the request log may print: a candidate key in the first segment is never shown.
function loggedPath(rawPath) {
  const { segment, rest } = firstSegment(rawPath);
  const shown = looksLikeKey(segment) ? (rest === "" || rest === "/" ? "/<key>" : `/<key>${rest}`) : rawPath;
  return shown.replace(/[^\x21-\x7e]/g, "?").slice(0, 200);
}

function cookieValue(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        finish({ tooLarge: true });
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => finish({ body: Buffer.concat(chunks) }));
    req.on("close", () => finish({ aborted: true }));
    req.on("error", (error) => {
      if (!done) {
        done = true;
        reject(error);
      }
    });
  });
}

// How long the first part of the page waits for git. An idle machine needs about half of this; a busy one, seconds.
const GIT_WAIT_MS = 500;
const LATE = Symbol("late");

export function createWebServer({
  repo = DEFAULT_REPO,
  runs = path.join(repo, "runs"),
  env = process.env,
  fetch = globalThis.fetch,
  now = () => new Date().toISOString(),
  log = console.log,
  token,
  outDir,
  timeoutMs,
  clock = Date.now,
  overnight,
  // The repository whose commits of yesterday are shown; null shows none.
  workRepo = repo,
  readWork = readLocalWork,
} = {}) {
  if (typeof token !== "string" || token === "") throw new Error("an access token is required");
  const attestationsFile = path.join(runs, "attestations.jsonl");
  const baseDir = path.resolve(outDir ?? path.join(os.tmpdir(), `nightshift-web-dashboard-${process.pid}-${crypto.randomBytes(3).toString("hex")}`));
  const serverStartedAt = String(now());
  const logged = new Set();
  const hits = [];
  let inFlight = false;
  const dash = { dir: null, previous: null, sig: null, generatedAt: null, lastAttempt: null, failed: false };

  const clean = (text) => stripControls(redactText(text, { env })).split(token).join("[redacted]");
  const reportConfig = path.join(repo, "ops", "nightshift.report.json");
  const collector = overnight ?? createOvernightCollector({ configFile: reportConfig, env, fetch, now: clock });

  // A copy of a value with every string in it cleaned.
  const cleanDeep = (value) => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(cleanDeep);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanDeep(item)]));
    return value;
  };

  const zoneOf = (query) => {
    const given = new URLSearchParams(query).get("tz");
    if (given !== null && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(given)) {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: given });
        return given;
      } catch {
        // Not a zone this runtime knows: the server's own.
      }
    }
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  };

  // ---- responses -----------------------------------------------------------
  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    res.end(body);
  }
  const plain = (res, status, sentence, headers = {}) =>
    send(res, status, `${sentence}\n`, { "Content-Type": "text/plain; charset=utf-8", ...headers });
  const json = (res, status, value, headers = {}) =>
    send(res, status, JSON.stringify(value), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });

  // ---- the dashboard ---------------------------------------------------------
  function signature() {
    let attested = "none";
    try {
      const stat = fs.statSync(attestationsFile);
      attested = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // No log yet: generate decides what that means.
    }
    let latest = 0;
    try {
      for (const name of fs.readdirSync(runs)) {
        try {
          latest = Math.max(latest, fs.statSync(path.join(runs, name)).mtimeMs);
        } catch {
          // Gone between the listing and the stat.
        }
      }
    } catch {
      // No runs directory.
    }
    return `${attested}|${latest}`;
  }

  // Regenerates into a fresh subfolder and points at it only when generate finished, so a half-written folder is never served.
  function ensureDashboard() {
    const at = clock();
    const sig = signature();
    const throttled = dash.lastAttempt !== null && at - dash.lastAttempt < REGEN_MIN_MS;
    const due = dash.dir === null ? !throttled : sig !== dash.sig && !throttled;
    if (!due) return;
    dash.lastAttempt = at;
    fs.mkdirSync(baseDir, { recursive: true });
    const fresh = fs.mkdtempSync(path.join(baseDir, "gen-"));
    try {
      generate({ root: repo, runsDir: runs, attestationsFile, out: fresh });
    } catch {
      fs.rmSync(fresh, { recursive: true, force: true });
      dash.failed = true;
      return;
    }
    if (dash.previous) fs.rmSync(dash.previous, { recursive: true, force: true });
    dash.previous = dash.dir;
    dash.dir = fresh;
    dash.sig = sig;
    dash.generatedAt = String(now());
    dash.failed = false;
  }

  function serveDashboard(res, rawName) {
    let name;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return plain(res, 404, "Not found.");
    }
    if (name === "") name = "index.html";
    if (name.includes("..") || /[\\/\0]/.test(name) || !DASHBOARD_FILE.test(name)) return plain(res, 404, "Not found.");
    try {
      ensureDashboard();
    } catch {
      dash.failed = true;
    }
    if (dash.dir === null) return plain(res, 503, "The dashboard cannot be generated right now.", { "Retry-After": "10", "Cache-Control": "no-store" });
    const file = path.resolve(dash.dir, name);
    if (!file.startsWith(dash.dir + path.sep)) return plain(res, 404, "Not found.");
    let content;
    try {
      content = fs.readFileSync(file);
    } catch {
      return plain(res, 404, "Not found.");
    }
    return send(res, 200, content, {
      "Content-Type": TYPES[path.extname(name)] ?? "application/octet-stream",
      "Content-Security-Policy": APP_CSP,
      "Cache-Control": "no-cache",
      "X-Generated-At": dash.generatedAt,
      ...(dash.failed ? { "X-Dashboard-Status": "stale" } : {}),
    });
  }

  // The night on the page: the one named by ?night=2026-12-19, else the latest. The page, the chat and the words that
  // say which night it is all come from here, so they cannot disagree.
  async function nightOf(query) {
    const date = new URLSearchParams(query).get("night");
    if (date !== null) return pickedNight({ runs, date, now, env, timeZone: zoneOf(query) });
    const report = await currentReport({ runs, now, env });
    return { report, night: latestNight(report, zoneOf(query)) };
  }

  // The briefing the page shows: the same window, sources, time zone and cleaning wherever it is used.
  // Reading a mailbox takes seconds, so the chat reuses what the page was last given for this window: it answers
  // without that wait, and never from other mail than the page shows.
  // With wait: false nobody waits for the mail or calendar either, and for git only for a moment: the briefing comes
  // back without them, `pending` names them, and the request that asks for the whole briefing next gets them.
  let shown = { since: null, sources: null };
  async function briefingOf({ report, night }, query, { reuse = false, wait = true } = {}) {
    // Picking an old night changes the run that is shown, not whose morning it is: mail stays that of last night.
    const since = (night.picked ? null : report?.window?.since) ?? overnightSince(now(), { configFile: reportConfig });
    const working = workOf(query);
    let sources = reuse && shown.since === since ? shown.sources : null;
    if (sources === null) {
      const collecting = collector.collect({ since, until: now() }).then((results) => {
        shown = { since, sources: results };
        sources = results;
      });
      if (wait) await collecting;
      else collecting.catch(() => {});
    }
    let timer;
    const moment = new Promise((resolve) => { timer = setTimeout(resolve, GIT_WAIT_MS, LATE); });
    const read = wait ? await working : await Promise.race([working, moment]);
    clearTimeout(timer);
    const work = read === LATE ? undefined : cleanDeep(read);
    // A cached or skipped source has settled by now, and is not called pending.
    if (sources === null) await new Promise((resolve) => setImmediate(resolve));
    const built = { ...cleanDeep(buildBriefing({ report, sources: sources ?? [], work, timeZone: zoneOf(query) })), night: cleanDeep(night) };
    const pending = [...(sources === null ? ["calendar", "mail"] : []), ...(read === LATE ? ["repo"] : [])];
    return { briefing: pending.length > 0 ? { ...built, pending } : built, work };
  }

  const workOf = (query) => (workRepo === null ? undefined : readWork({ repo: workRepo, now: Date.parse(now()), timeZone: zoneOf(query) }));

  // ---- the reading of yesterday's commits ---------------------------------------
  // Asked for by the page after the commits are on it. One reading is kept for as long as the facts are the same.
  let lastReading = { key: null, promise: null };
  // The reading the page was last given and the commits it is about, for the chat.
  let shownReading = { commits: null, text: null };
  const commitsKey = (work) => JSON.stringify([work.day, work.commits.map((commit) => commit.sha)]);

  async function newReading(work) {
    const diffs = modelKeyPresent(env) ? await readDiffs({ repo: workRepo, commits: work.commits }) : [];
    // Tabs are control characters, which the cleaning drops: two spaces keep the indentation.
    const shownDiffs = diffs.map((diff) => ({ ...diff, text: clean(diff.text.replaceAll("\t", "  ")) }));
    return readCommits({ work, diffs: shownDiffs, env, fetch, timeoutMs, log: (line) => log(clean(line)), clean });
  }

  async function reading(res, query) {
    try {
      const work = cleanDeep(await workOf(query));
      if (work?.status !== "ok" || work.commits.length === 0) return json(res, 200, { status: "none", text: null });
      const key = JSON.stringify([work.day, work.commits, work.branches, work.head]);
      if (lastReading.key !== key) {
        const entry = { key, promise: newReading(work) };
        lastReading = entry;
        const drop = () => {
          if (lastReading === entry) lastReading = { key: null, promise: null };
        };
        entry.promise.then((result) => result.status === "answered" || drop(), drop);
      }
      const result = await lastReading.promise;
      log(`web: reading ${result.status}`);
      const text = result.text === null ? null : clean(result.text);
      if (text !== null) shownReading = { commits: commitsKey(work), text };
      return json(res, 200, { status: result.status, text });
    } catch {
      return json(res, 500, { error: "The reading is not available right now." });
    }
  }

  // A question about the run is still answered when the briefing cannot be built.
  async function briefingForChat(shownNight, query) {
    if (!modelKeyPresent(env)) return {};
    try {
      const { briefing: built, work } = await briefingOf(shownNight, query, { reuse: true });
      const sameCommits = work?.status === "ok" && shownReading.commits === commitsKey(work);
      return { briefing: built, reading: sameCommits ? shownReading.text : null };
    } catch {
      log("web: chat without the briefing, which could not be built");
      return {};
    }
  }

  // ---- chat -----------------------------------------------------------------
  async function chat(req, res, query) {
    const at = clock();
    while (hits.length > 0 && at - hits[0] >= RATE_WINDOW_MS) hits.shift();
    if (hits.length >= RATE_LIMIT) {
      const wait = Math.max(1, Math.ceil((hits[0] + RATE_WINDOW_MS - at) / 1000));
      return json(res, 429, { error: "Too many questions; try again shortly." }, { "Retry-After": String(wait) });
    }
    hits.push(at);
    if (!/^application\/json\s*(?:;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
      return json(res, 400, { error: "Send a JSON body." });
    }
    const length = Number(req.headers["content-length"]);
    if (Number.isFinite(length) && length > MAX_BODY) return json(res, 413, { error: "That request is too large." }, { Connection: "close" });
    const read = await readBody(req);
    if (read.aborted) return;
    if (read.tooLarge) return json(res, 413, { error: "That request is too large." }, { Connection: "close" });
    let parsed;
    try {
      parsed = JSON.parse(read.body.toString("utf8"));
    } catch {
      return json(res, 400, { error: "Send a JSON body." });
    }
    const question = typeof parsed?.question === "string" ? parsed.question.trim() : "";
    if (question === "" || question.length > MAX_QUESTION) {
      return json(res, 400, { error: `Ask a question of 1 to ${MAX_QUESTION} characters.` });
    }
    if (inFlight) return json(res, 429, { error: "Still answering the last question." }, { "Retry-After": "5" });
    inFlight = true;
    try {
      const shownNight = await nightOf(query);
      const { report, night } = shownNight;
      const answer = await respond({ text: question, report, night: night.picked ? clean(night.text) : undefined, ...(await briefingForChat(shownNight, query)), history: parsed.history, env, fetch, timeoutMs, log: (line) => log(clean(line)), clean, logged });
      // The window note closes the answer; the page shows it as small print and it is not read aloud.
      const whole = clean(answer.text);
      const noted = typeof report?.note === "string" ? clean(report.note) : "";
      const hasNote = noted !== "" && whole.endsWith(`\n\n${noted}`);
      const text = hasNote ? whole.slice(0, whole.length - noted.length - 2) : whole;
      // With a picked night every answer names it, whatever it is about.
      const note = night.picked ? clean(night.text) : hasNote ? noted : null;
      log(`web: chat topic ${clean(answer.topic)}${answer.model === undefined ? "" : ` model ${clean(answer.model)}`}`);
      return json(res, 200, { topic: answer.topic, text, note, speech: toSpeech(text), model: answer.model });
    } catch {
      return json(res, 500, { error: "The assistant could not answer right now." });
    } finally {
      inFlight = false;
    }
  }

  // ---- briefing --------------------------------------------------------------
  async function briefing(res, query) {
    try {
      const { briefing: built } = await briefingOf(await nightOf(query), query, { wait: new URLSearchParams(query).get("wait") !== "0" });
      const ids = built.sections.map((section) => section.id);
      log(`web: briefing sections ${ids.length > 0 ? ids.join(",") : "none"}${built.pending ? `, still reading ${built.pending.join(",")}` : ""}`);
      return json(res, 200, built);
    } catch {
      return json(res, 500, { error: "The briefing could not be built right now." });
    }
  }

  // ---- reports ---------------------------------------------------------------
  // Built from collect() on every request; a missing log is an empty one, not an error.
  function reports(res, id) {
    try {
      const model = fs.existsSync(attestationsFile)
        ? collect({ runsDir: runs, attestationsFile })
        : { chain: [], anchor: NOT_RECORDED, entries: [], nights: [] };
      if (id === null) {
        log("web: reports list");
        return json(res, 200, cleanDeep(reportList(model, { now: now() })));
      }
      const detail = reportDetail(model, id, { now: now() });
      if (detail === null) return plain(res, 404, "Not found.");
      log(`web: reports night ${clean(id)}`);
      return json(res, 200, cleanDeep(detail));
    } catch {
      return json(res, 500, { error: "The reports could not be read right now." });
    }
  }

  // ---- routing ---------------------------------------------------------------
  function isAuthorized(req) {
    return sameToken(cookieValue(req.headers.cookie, COOKIE), token);
  }

  // The night in an access link is kept, so one link both signs in and picks the night.
  function signIn(req, res, query) {
    const date = new URLSearchParams(query).get("night");
    const secure = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase() === "https" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`);
    return plain(res, 302, "Signed in.", { Location: date === null ? "/" : `/?night=${encodeURIComponent(date.slice(0, 40))}`, "Cache-Control": "no-store" });
  }

  async function route(req, res, rawPath, query) {
    const method = req.method;
    if (method === "GET" && rawPath === "/") {
      const given = new URLSearchParams(query).get("k");
      if (given !== null && sameToken(given, token)) return signIn(req, res, query);
    }
    if (method === "GET") {
      const { segment, rest } = firstSegment(rawPath);
      if ((rest === "" || rest === "/") && looksLikeKey(segment) && sameToken(segment, token)) return signIn(req, res, query);
    }
    if (!isAuthorized(req)) return plain(res, 401, NEEDS_LINK, { "Cache-Control": "no-store" });

    if (Object.hasOwn(PAGE_FILES, rawPath)) {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      const name = PAGE_FILES[rawPath];
      let content;
      try {
        content = fs.readFileSync(path.join(PAGE_DIR, name));
      } catch {
        return plain(res, 404, "Not found.");
      }
      return send(res, 200, content, {
        "Content-Type": TYPES[path.extname(name)],
        "Content-Security-Policy": APP_CSP,
        "Cache-Control": "no-cache",
      });
    }
    if (rawPath === "/api/status") {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      return json(res, 200, { dashboardGeneratedAt: dash.generatedAt, modelPath: modelKeyPresent(env), serverStartedAt });
    }
    if (rawPath === "/api/briefing") {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      return briefing(res, query);
    }
    if (rawPath === "/api/reports" || rawPath.startsWith("/api/reports/")) {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      if (rawPath === "/api/reports") return reports(res, null);
      let id;
      try {
        id = decodeURIComponent(rawPath.slice("/api/reports/".length));
      } catch {
        return plain(res, 404, "Not found.");
      }
      if (!/^[\w.-]+$/.test(id)) return plain(res, 404, "Not found.");
      return reports(res, id);
    }
    if (rawPath === "/api/reading") {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      return reading(res, query);
    }
    if (rawPath === "/api/chat") {
      if (method !== "POST") return plain(res, 405, "Method not allowed.", { Allow: "POST" });
      return chat(req, res, query);
    }
    if (rawPath === "/dashboard") {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      return plain(res, 302, "See /dashboard/.", { Location: "/dashboard/" });
    }
    if (rawPath.startsWith("/dashboard/")) {
      if (method !== "GET") return plain(res, 405, "Method not allowed.", { Allow: "GET" });
      return serveDashboard(res, rawPath.slice("/dashboard/".length));
    }
    return plain(res, 404, "Not found.");
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const target = String(req.url ?? "/");
    const mark = target.indexOf("?");
    const rawPath = mark < 0 ? target : target.slice(0, mark);
    const query = mark < 0 ? "" : target.slice(mark + 1);
    res.on("finish", () => {
      const shown = loggedPath(rawPath);
      log(`web: ${String(req.method).replace(/[^A-Z]/g, "?").slice(0, 10)} ${shown} ${res.statusCode} ${Date.now() - started}`);
    });
    try {
      await route(req, res, rawPath, query);
    } catch {
      if (!res.headersSent) plain(res, 500, "Something went wrong.");
      else res.destroy();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.on("close", () => fs.rmSync(baseDir, { recursive: true, force: true }));
  return server;
}

function gitSha(repo, exec) {
  return new Promise((resolve) => {
    exec("git", ["rev-parse", "HEAD"], { cwd: repo, timeout: 5_000 }, (error, stdout) => {
      const sha = error ? "" : String(stdout).trim();
      resolve(/^[0-9a-f]{40,}$/.test(sha) ? sha.slice(0, 12) : "unknown");
    });
  });
}

/**
 * Starts listening on loopback and prints the startup lines. The token is printed on the "open" line only.
 * Returns { server, token, port, close }. The extra options exist for tests.
 */
export async function startWeb({
  port = DEFAULT_PORT,
  host = "127.0.0.1",
  repo = DEFAULT_REPO,
  runs,
  env,
  fetch,
  now = () => new Date().toISOString(),
  log = console.log,
  exec = execFile,
  signals = true,
  ...rest
} = {}) {
  if (!LOOPBACK.has(host)) throw new Error("the web server listens on loopback only");
  const fullEnv = env ?? loadEnvFile(path.join(repo, ".env.local"));
  const configured = String(fullEnv.NIGHTSHIFT_WEB_TOKEN ?? "").trim();
  const token = configured.length >= 16 ? configured : crypto.randomBytes(24).toString("base64url");
  const startedAt = now();
  const server = createWebServer({ ...rest, repo, runs: runs ?? path.join(repo, "runs"), env: fullEnv, fetch, now, log, token });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  const base = `http://127.0.0.1:${actual}`;
  const stop = () => {
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 2_000).unref();
  };
  if (signals) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.once("close", () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    });
  }
  log(`web: listening on ${base}`);
  log(`web: open ${base}/?k=${token}`);
  log(`web: model path ${modelKeyPresent(fullEnv) ? "on" : "off (no key)"}`);
  log(`web: code ${await gitSha(repo, exec)} started ${startedAt}`);
  return { server, token, port: actual, close: stop };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!["--port", "--runs"].includes(name) || value === undefined) {
      throw new Error("usage: node ops/web/server.mjs [--port 8787] [--runs <dir>]");
    }
    if (name === "--port") {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 0 || number > 65535) throw new Error("--port must be a whole number from 0 to 65535");
      options.port = number;
    } else {
      options.runs = path.resolve(value);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await startWeb(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`web: cannot start: ${error.message}`);
    process.exitCode = 1;
  }
}
