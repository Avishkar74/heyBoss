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

test("the HTML has the viewport, the controls and the reports regions", () => {
  assert.match(html, /<meta name="viewport" content="[^"]*width=device-width[^"]*initial-scale=1[^"]*viewport-fit=cover/);
  assert.equal(count(html, /<input[^>]*type="text"/g), 1);
  assert.match(html, /<input[^>]*type="text"[^>]*enterkeyhint="send"[^>]*autocomplete="off"[^>]*aria-label="Ask about this morning"/);
  assert.equal(count(html, />Send<\/button>/g), 1);
  assert.equal(count(html, /id="mic"/g), 1);
  // The Reports tab no longer embeds the dashboard: no frame, no Open full screen link, one Refresh (Today's).
  assert.equal(count(html, /<iframe/g), 0);
  assert.equal(count(html, />Refresh<\/button>/g), 1);
  assert.match(html, /id="briefing-refresh"[^>]*>Refresh<\/button>/);
  assert.match(html, /id="reports-list"/);
  assert.match(html, /id="reports-detail"/);
  assert.match(html, /role="log"[^>]*aria-live="off"/);
  assert.match(html, /<main>/);
});

test("no external resource and no forbidden constructs", () => {
  for (const [name, text] of [["index.html", html], ["app.js", js], ["app.css", css]]) {
    assert.doesNotMatch(text, /https?:\/\//i, name);
  }
  for (const word of ["innerHTML", "sessionStorage", "document.cookie", "NOSONAR"]) {
    for (const text of [js, html, css]) assert.ok(!text.includes(word), word);
  }
  // The one allowed storage: the theme choice, under the single key devpal-theme.
  assert.ok(!html.includes("localStorage") && !css.includes("localStorage"));
  for (const [, use] of js.matchAll(/localStorage(.{0,40})/g)) assert.match(use, /^\.(?:get|set)Item\("devpal-theme"[,)]/, use);
  assert.doesNotMatch(js, /\beval\s*\(/);
  assert.doesNotMatch(js, /new Function/);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<style/i);
});

test("the HTML references only its own script, styles and logo", () => {
  const refs = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
  // /dashboard/ is no longer linked from the HTML: the script draws the links to it.
  const allowed = new Set(["/app.js", "/app.css", "/logo.svg"]);
  for (const ref of refs) assert.ok(allowed.has(ref), ref);
  assert.ok(refs.includes("/app.js") && refs.includes("/app.css"));
  assert.equal(count(html, /<script/g), 1);
  // The stylesheet and the tab icon.
  assert.equal(count(html, /<link/g), 2);
  assert.match(html, /<link rel="icon" href="\/logo\.svg" type="image\/svg\+xml">/);
  assert.match(html, /<h1 class="mark"><img src="\/logo\.svg"[^>]* alt="">DevPal<\/h1>/);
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

test("relativeAge says just now, minutes and hours", () => {
  const base = new Date("2026-12-20T13:00:00.000Z");
  const later = (minutes) => new Date(base.getTime() + minutes * 60000);
  assert.equal(page.relativeAge(base, later(0)), "just now");
  assert.equal(page.relativeAge(base, later(0.5)), "just now");
  assert.equal(page.relativeAge(base, later(-3)), "just now");
  assert.equal(page.relativeAge(base, later(4)), "4 min ago");
  assert.equal(page.relativeAge(base, later(120)), "2 h ago");
  assert.equal(page.relativeAge(base.toISOString(), later(4).getTime()), "4 min ago");
  assert.equal(page.relativeAge("not a date", later(4)), null);
});

test("formatGenerated and formatModelNote speak in words, including when status failed", () => {
  const iso = "2026-12-20T13:00:00.000Z";
  const now = new Date("2026-12-20T13:04:00.000Z");
  const clock = new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  assert.equal(page.formatGenerated({ dashboardGeneratedAt: iso, modelPath: true }, now), `generated ${clock}, 4 min ago`);
  assert.equal(page.formatGenerated({ dashboardGeneratedAt: null }, now), "not generated yet");
  assert.match(page.formatGenerated(null, now), /not available/);
  assert.equal(page.formatModelNote({ modelPath: true }), "", "model answers on is not a sentence the page prints");
  assert.match(page.formatModelNote({ modelPath: false }), /Model answers are off/);
  assert.match(page.formatModelNote(null), /not available/);
});

test("splitReply keeps the text and a note only when it is a non-empty string", () => {
  assert.deepEqual({ ...page.splitReply({ text: "Answer.", note: "Window: last 7 days.", speech: "x" }) }, { text: "Answer.", note: "Window: last 7 days." });
  assert.deepEqual({ ...page.splitReply({ text: "Answer.", note: null }) }, { text: "Answer.", note: null });
  assert.deepEqual({ ...page.splitReply({ text: "Answer.", note: "  " }) }, { text: "Answer.", note: null });
  assert.deepEqual({ ...page.splitReply({ text: "Answer." }) }, { text: "Answer.", note: null });
  assert.deepEqual({ ...page.splitReply({ note: 5 }) }, { text: "", note: null });
  assert.deepEqual({ ...page.splitReply(null) }, { text: "", note: null });
});

test("phone layout rules are present in the files", () => {
  // The frame and its Open full screen link are gone (the Reports screen draws the night itself).
  assert.doesNotMatch(html, /open-full|Open full screen/);
  assert.doesNotMatch(css, /open-full/);
  // No read-aloud checkbox or Stop reading button (operator's choice): only a spoken question is answered aloud,
  // and the Listen button, which says Stop listening while anything is read, stops it.
  assert.doesNotMatch(html, /Stop reading|Read answers aloud|id="stop"|id="speak"/);
  assert.match(js, /if \(viaVoice && typeof reply\.speech === "string"\) speak\(reply\.speech\);/);
  assert.match(js, /reading \? "Stop listening" : "Listen"/);
  assert.doesNotMatch(html, />Stop<\/button>/);
  assert.doesNotMatch(js, /"Stop"/);
  // The conversation so far goes with each question; only answers that were really given are part of it.
  assert.match(js, /JSON\.stringify\(\{ question: text, history: turns \}\)/);
  assert.match(js, /if \(reply\.model === "answered"\) turns = /);
  // No suggested questions (operator's choice): the person types or speaks their own.
  assert.doesNotMatch(html + css + js, /suggest|chips/);
  assert.doesNotMatch(html, /Try:/);
  // Replies carry no "Nightshift" or "DevPal" label; the user's lines say You.
  assert.doesNotMatch(js, /["'](?:Nightshift|DevPal)["']/);
  assert.match(js, /textContent = "You"/);
  assert.match(js, /setAttribute\("aria-label", "Reply"\)/);
  // The dock (answer panel and composer) is a fixed bar above the bottom tab bar, which keeps the safe area.
  const dockRule = css.match(/\.dock\s*\{([^}]*)\}/)[1];
  assert.match(dockRule, /position:\s*(?:fixed|sticky)/);
  assert.match(dockRule, /bottom:\s*var\(--tabbar-h\)/);
  assert.match(css.match(/\.tabbar\s*\{([^}]*)\}/)[1], /safe-area-inset-bottom/);
  assert.match(html, /<form id="chat-form" class="composer"/);
  assert.doesNotMatch(js, /scrollIntoView/);
  // No frame: no frame fitting, no iframe rule.
  assert.doesNotMatch(js, /frame|fitFrame/i);
  assert.doesNotMatch(css, /iframe/);
  assert.match(js, /ResizeObserver/);
  assert.doesNotMatch(css, /height:\s*60vh/);
  // Note beneath the text, small and muted; header wording.
  assert.match(css, /\.note\s*\{[^}]*font-size:\s*12px[^}]*color:\s*var\(--muted\)/);
  assert.match(html, /<h2 id="chat-title">Ask about this morning<\/h2>/);
  assert.doesNotMatch(html, /Dashboard generated|model answers on/);
  assert.doesNotMatch(html, /id="generated"|id="frame-note"/);
  assert.match(html, /id="model-note"/);
  assert.doesNotMatch(css, /@import|url\(/);
});

test("the answer panel sits in the dock above the form, starts hidden and is the live region", () => {
  const dock = html.match(/<div class="dock">([\s\S]*?)<\/form>\s*<\/div>/);
  assert.ok(dock, "dock contains the form");
  assert.match(dock[1], /<section id="answer" class="answer" aria-live="polite" hidden>/);
  assert.ok(dock[1].indexOf('id="answer"') < dock[1].indexOf('id="chat-form"'));
  assert.equal(count(html, /id="answer"/g), 1);
  assert.match(html, /id="answer-close"[^>]*>Close<\/button>/);
  assert.equal(count(html, /aria-live="polite"/g), 1);
});

test("the script shows Thinking before the fetch, then the reply, note or error, and has Close", () => {
  const ask = js.slice(js.indexOf("async function ask"));
  const thinking = ask.indexOf('showAnswer({ status: "thinking"');
  assert.ok(thinking > 0 && thinking < ask.indexOf('await fetch("/api/chat"'));
  assert.match(ask, /showAnswer\(\{ status: "answered", question: text, text: parts\.text, note: parts\.note \}\)/);
  assert.match(ask, /showAnswer\(\{ status: "failed", question: text, error: failure \}\)/);
  assert.match(js, /\$\("answer-close"\)\.addEventListener\("click"/);
  assert.match(js, /answerPanel\.hidden = true/);
  assert.match(js, /style\.setProperty\("--dock-h"/);
  assert.match(js, /new ResizeObserver\(measureDock\)/);
  assert.doesNotMatch(js, /\.focus\(/);
});

test("the CSS sizes the page from --dock-h and bounds the answer panel", () => {
  assert.match(css, /var\(--dock-h/);
  const answer = css.match(/\.answer\s*\{([^}]*)\}/)[1];
  assert.match(answer, /max-height:\s*\d+dvh/);
  assert.match(answer, /overflow-y:\s*auto/);
  assert.match(answer, /overflow-wrap:\s*anywhere/);
  assert.match(answer, /border-top/);
  assert.match(css, /\.answer-head button\s*\{[^}]*min-height:\s*44px/);
});

test("answerView covers thinking, answered, failed and a null note", () => {
  const view = (state) => ({ ...page.answerView(state) });
  assert.deepEqual(view({ status: "thinking", question: "Why?" }), { head: "You: Why?", body: "Thinking", note: null, failed: false });
  assert.deepEqual(view({ status: "answered", question: "Why?", text: "Because.", note: "Window: 7 days." }), { head: "You: Why?", body: "Because.", note: "Window: 7 days.", failed: false });
  assert.equal(view({ status: "answered", question: "Why?", text: "Because.", note: null }).note, null);
  assert.equal(view({ status: "answered", question: "Why?", text: "Because.", note: "  " }).note, null);
  assert.deepEqual(view({ status: "failed", question: "Why?", error: "The server could not answer; try again" }), { head: "You: Why?", body: "The server could not answer; try again", note: null, failed: true });
  assert.deepEqual(view(null), { head: "", body: "Thinking", note: null, failed: false });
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
