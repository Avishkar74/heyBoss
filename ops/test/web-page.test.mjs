// The phone page: static checks over the three files, unit tests for the pure helpers, and one server integration check.
// No browser is started: the layout at phone width is not exercised by an automated browser.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { createWebServer } from "../web/server.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PAGE = path.join(ROOT, "ops", "web", "page");
const read = (name) => fs.readFileSync(path.join(PAGE, name), "utf8");
const html = read("index.html");
const js = read("app.js");
const css = read("app.css");
// ops/package.json is type module, so require() would not give CommonJS; run the script in a context with a `module`.
const sandbox = { module: { exports: {} } };
vm.runInNewContext(js, sandbox);
const page = sandbox.module.exports;
const count = (text, pattern) => (text.match(pattern) ?? []).length;

test("the HTML has the viewport, the controls and the frame", () => {
  assert.match(html, /<meta name="viewport" content="[^"]*width=device-width[^"]*initial-scale=1[^"]*viewport-fit=cover/);
  assert.equal(count(html, /<input[^>]*type="text"/g), 1);
  assert.match(html, /<input[^>]*type="text"[^>]*enterkeyhint="send"[^>]*autocomplete="off"[^>]*aria-label="Ask about the last report"/);
  assert.equal(count(html, />Send<\/button>/g), 1);
  assert.equal(count(html, /id="mic"/g), 1);
  assert.equal(count(html, /<iframe/g), 1);
  assert.match(html, /<iframe[^>]*src="\/dashboard\/"[^>]*title="Nightshift dashboard"/);
  assert.match(html, /<a[^>]*href="\/dashboard\/"[^>]*target="_blank"[^>]*rel="noopener"[^>]*>Open full screen</);
  assert.match(html, />Refresh<\/button>/);
  assert.match(html, /role="log"[^>]*aria-live="polite"/);
  assert.match(html, /<main>/);
});

test("no external resource and no forbidden constructs", () => {
  for (const [name, text] of [["index.html", html], ["app.js", js], ["app.css", css]]) {
    assert.doesNotMatch(text, /https?:\/\//i, name);
  }
  for (const word of ["innerHTML", "localStorage", "sessionStorage", "document.cookie", "NOSONAR"]) {
    for (const text of [js, html, css]) assert.ok(!text.includes(word), word);
  }
  assert.doesNotMatch(js, /\beval\s*\(/);
  assert.doesNotMatch(js, /new Function/);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<style/i);
});

test("the HTML references only /app.js and /app.css", () => {
  const refs = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
  const allowed = new Set(["/app.js", "/app.css", "/dashboard/"]);
  for (const ref of refs) assert.ok(allowed.has(ref), ref);
  assert.ok(refs.includes("/app.js") && refs.includes("/app.css"));
  assert.equal(count(html, /<script/g), 1);
  assert.equal(count(html, /<link/g), 1);
});

test("the CSS has the side-by-side query, the dark scheme and 16px inputs", () => {
  assert.match(css, /@media \(min-width: \d+px\)/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /color-scheme: light dark/);
  assert.match(css, /input\[type="text"\][^{]*\{[^}]*font:\s*400 (?:1[6-9]|[2-9]\d)px/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /safe-area-inset-top/);
  assert.match(css, /100dvh/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /:focus-visible/);
});

test("without `module` the helpers attach to one global, and without `document` no DOM code runs", () => {
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(js, context);
  assert.deepEqual(Object.keys(context.NightshiftPage).sort(), Object.keys(page).sort());
});

test("speechSupport detects recognition and synthesis separately", () => {
  const support = (win) => ({ ...page.speechSupport(win) });
  assert.deepEqual(support({ webkitSpeechRecognition: function () {}, speechSynthesis: {} }), { recognition: true, synthesis: true });
  assert.deepEqual(support({ SpeechRecognition: function () {} }), { recognition: true, synthesis: false });
  assert.deepEqual(support({ speechSynthesis: {} }), { recognition: false, synthesis: true });
  assert.deepEqual(support({}), { recognition: false, synthesis: false });
  assert.deepEqual(support(undefined), { recognition: false, synthesis: false });
});

test("every recognition error code gives a sentence that says what to do", () => {
  const cases = {
    "not-allowed": /allow it in the browser's site settings, or type/,
    "service-not-allowed": /allow it in the browser's site settings, or type/,
    "no-speech": /try again/,
    "audio-capture": /No microphone found/,
    network: /type instead/,
  };
  for (const [code, pattern] of Object.entries(cases)) assert.match(page.recognitionErrorMessage(code), pattern, code);
  assert.equal(page.recognitionErrorMessage("aborted"), "aborted");
  assert.notEqual(page.recognitionErrorMessage(undefined), "");
});

test("httpErrorMessage maps statuses to plain sentences", () => {
  assert.match(page.httpErrorMessage(401), /needs its access link: open the link printed in the server's terminal again.*allow cookies for this site/);
  assert.match(page.httpErrorMessage(429), /Too many questions; wait a few seconds/);
  assert.equal(page.httpErrorMessage(413), "That question could not be sent");
  assert.equal(page.httpErrorMessage(400), "That question could not be sent");
  assert.equal(page.httpErrorMessage(503), "The server could not answer; try again");
  assert.equal(page.httpErrorMessage(0), "The server could not answer; try again");
  assert.match(page.httpErrorMessage(500), /500/);
});

test("formatStatus names the time and the model path, and failures in words", () => {
  const iso = "2026-12-20T13:00:00.000Z";
  const now = new Date("2026-12-20T13:05:00.000Z");
  const on = page.formatStatus({ dashboardGeneratedAt: iso, modelPath: true, serverStartedAt: iso }, now);
  assert.ok(on.startsWith(`Dashboard generated ${new Date(iso).toLocaleString()}`));
  assert.match(on, /5 min ago/);
  assert.match(on, /model answers on$/);
  assert.match(page.formatStatus({ dashboardGeneratedAt: iso, modelPath: false }, now), /model answers off$/);
  assert.match(page.formatStatus({ dashboardGeneratedAt: null, modelPath: true }, now), /^Dashboard not generated yet; model answers on$/);
  assert.match(page.formatStatus(null, now), /not available/);
});

test("appendCapped never exceeds max and keeps the newest", () => {
  let list = [];
  for (let i = 0; i < 120; i += 1) {
    list = page.appendCapped(list, i, 50);
    assert.ok(list.length <= 50);
  }
  assert.equal(list.length, 50);
  assert.equal(list[0], 70);
  assert.equal(list.at(-1), 119);
  const small = [1, 2, 3];
  assert.deepEqual(page.appendCapped(small, 4, 3), [2, 3, 4]);
  assert.deepEqual(small, [1, 2, 3]);
});

// ---- the server serves the page ---------------------------------------------------------------
const TOKEN = ["tok", "p".repeat(30)].join("-");
const COOKIE = { cookie: `ns_k=${TOKEN}` };
const temps = [];
const open = [];
after(async () => {
  for (const close of open) await close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function get(port, target, headers = COOKIE) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: target, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the server serves the page, the script and the styles under its CSP", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-page-"));
  temps.push(dir);
  const server = createWebServer({
    repo: ROOT,
    runs: path.join(dir, "runs"),
    env: {},
    fetch: async () => {
      throw new Error("no network in tests");
    },
    now: () => "2026-12-20T13:00:00.000Z",
    log: () => {},
    token: TOKEN,
    outDir: path.join(dir, "dashboard"),
    timeoutMs: 1_000,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();

  const index = await get(port, "/");
  assert.equal(index.status, 200);
  assert.match(index.headers["content-type"], /^text\/html/);
  const csp = index.headers["content-security-policy"];
  assert.equal(csp, "default-src 'self'; frame-ancestors 'self'");
  assert.equal(index.text, html);
  // default-src 'self' without 'unsafe-inline': the page must have no inline script, style or handler.
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.doesNotMatch(index.text, /<script(?![^>]*\ssrc=)/i);
  assert.doesNotMatch(index.text, /<style|\sstyle\s*=|\son[a-z]+\s*=/i);

  const script = await get(port, "/app.js");
  assert.equal(script.status, 200);
  assert.match(script.headers["content-type"], /^text\/javascript/);
  assert.equal(script.text, js);
  const styles = await get(port, "/app.css");
  assert.equal(styles.status, 200);
  assert.match(styles.headers["content-type"], /^text\/css/);
  assert.equal(styles.text, css);
  assert.equal((await get(port, "/app.js", {})).status, 401);
});
