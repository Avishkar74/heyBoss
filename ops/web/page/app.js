// The DevPal page. Plain script, same-origin requests only; the only thing stored is the chosen theme.
// The page renders the briefing object and never computes a count: every number printed comes from it.
// The pure helpers are exported when `module` exists (tests) and attached to one global otherwise.
(function () {
  "use strict";

  var MAX_MESSAGES = 50;

  function speechSupport(win) {
    var w = win || {};
    return {
      recognition: Boolean(w.SpeechRecognition || w.webkitSpeechRecognition),
      synthesis: Boolean(w.speechSynthesis),
    };
  }

  function recognitionErrorMessage(code) {
    switch (code) {
      case "not-allowed":
      case "service-not-allowed":
        return "Microphone permission was refused; allow it in the browser's site settings, or type";
      case "no-speech":
        return "I heard nothing; tap the microphone and try again";
      case "audio-capture":
        return "No microphone found";
      case "network":
        return "Speech recognition needs the browser's online speech service; type instead";
      default:
        return String(code || "unknown error");
    }
  }

  function httpErrorMessage(status) {
    switch (status) {
      case 401:
        return "This page needs its access link: open the link printed in the server's terminal again (the key changes whenever the server restarts); if you just did, your browser is refusing the cookie, so allow cookies for this site";
      case 429:
        return "Too many questions; wait a few seconds";
      case 413:
      case 400:
        return "That question could not be sent";
      case 503:
      case 0:
      case undefined:
      case null:
        return "The server could not answer; try again";
      default:
        return "The server answered with status " + status;
    }
  }

  function toDate(value) {
    var date = value instanceof Date ? value : new Date(value === undefined ? Date.now() : value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  // "just now", "4 min ago", "2 h ago"; null when either time is not a valid date.
  function relativeAge(then, now) {
    var from = toDate(then);
    var to = toDate(now);
    if (from === null || to === null) return null;
    var minutes = Math.floor((to.getTime() - from.getTime()) / 60000);
    if (!(minutes >= 1)) return "just now";
    return minutes < 90 ? minutes + " min ago" : Math.round(minutes / 60) + " h ago";
  }

  // Small print for the Dashboard heading: "generated 5:29 PM, 4 min ago" (local time).
  function formatGenerated(status, now) {
    if (!status || typeof status !== "object") return "generated time is not available: the server did not report its state";
    var at = status.dashboardGeneratedAt ? toDate(status.dashboardGeneratedAt) : null;
    if (at === null) return "not generated yet";
    var clock = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    var age = relativeAge(at, now === undefined ? Date.now() : now);
    return "generated " + clock + (age === null ? "" : ", " + age);
  }

  // Small print under the chat heading.
  function formatModelNote(status) {
    if (!status || typeof status !== "object") return "Status is not available: the server did not report its state, so it is not known whether model answers are on.";
    return status.modelPath ? "Model answers on." : "Model answers off.";
  }

  // The chat reply is { topic, text, note, speech, model }; the note is shown beneath the text, only when it is a non-empty string.
  function splitReply(json) {
    var source = json && typeof json === "object" ? json : {};
    var text = typeof source.text === "string" ? source.text : "";
    var note = typeof source.note === "string" && source.note.trim() !== "" ? source.note : null;
    return { text: text, note: note };
  }

  // Height for the frame: its content height, never below the floor.
  function fitFrameHeight(contentHeight, floor) {
    var base = Math.max(0, Math.floor(floor) || 0);
    var height = Math.ceil(Number(contentHeight));
    return Number.isFinite(height) ? Math.max(base, height) : base;
  }

  function appendCapped(list, item, max) {
    var next = Array.isArray(list) ? list.slice() : [];
    next.push(item);
    var cap = Math.max(1, Math.floor(max) || 1);
    return next.length > cap ? next.slice(next.length - cap) : next;
  }

  // What the answer panel shows: state is "thinking", "answered" or "failed"; the note only when it is a non-empty string.
  function answerView(state) {
    var s = state && typeof state === "object" ? state : {};
    var question = typeof s.question === "string" ? s.question : "";
    var head = question === "" ? "" : "You: " + question;
    if (s.status === "answered") {
      var text = typeof s.text === "string" ? s.text : "";
      var note = typeof s.note === "string" && s.note.trim() !== "" ? s.note : null;
      return { head: head, body: text, note: note, failed: false };
    }
    if (s.status === "failed") {
      return { head: head, body: typeof s.error === "string" ? s.error : "", note: null, failed: true };
    }
    return { head: head, body: "Thinking", note: null, failed: false };
  }

  // ---- theme ----
  function nextTheme(current) {
    return current === "dark" ? "light" : "dark";
  }

  // ---- tabs: a missing or unknown hash is Today ----
  function tabFromHash(hash) {
    return hash === "#reports" ? "reports" : "today";
  }

  // ---- the briefing ----
  function greetingFor(date) {
    var d = toDate(date === undefined ? Date.now() : date) || new Date();
    var hour = d.getHours();
    if (hour < 12) return "Good morning";
    return hour < 18 ? "Good afternoon" : "Good evening";
  }

  // "Monday 21 December" in the reader's language; today when the value is not a date.
  function formatDay(value) {
    var d = toDate(value === undefined || value === null ? Date.now() : value) || new Date();
    try {
      return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    } catch (error) {
      return d.toDateString();
    }
  }

  var SOURCE_WHAT = { run: "run", attestation: "attestation", chain: "chain head", calendar: "event", mail: "message" };

  // The line printed under a line: "<label> \u00b7 <what> <ref>". A chain ref that is the file name is printed as the file name alone.
  function sourceText(source) {
    var s = source && typeof source === "object" ? source : {};
    var label = typeof s.label === "string" ? s.label : "";
    var ref = s.ref === undefined || s.ref === null ? "" : String(s.ref);
    var what = Object.prototype.hasOwnProperty.call(SOURCE_WHAT, s.kind) ? SOURCE_WHAT[s.kind] : "";
    var detail = s.kind === "chain" && ref === "attestations.jsonl" ? ref : (what + " " + ref).trim();
    return [label, detail].filter(function (part) { return part !== ""; }).join(" \u00b7 ");
  }

  // A calendar line starts with "HH:MM " or "All day: "; the rest is its text.
  function splitTime(line) {
    var text = typeof line === "string" ? line : "";
    var clock = /^(\d{2}:\d{2}) ([\s\S]*)$/.exec(text);
    if (clock) return { time: clock[1], text: clock[2] };
    if (text.startsWith("All day: ")) return { time: "All day", text: text.slice(9) };
    return { time: "", text: text };
  }

  // Only a link that starts with the secure scheme is offered as a button.
  function secureLink(value) {
    return typeof value === "string" && /^https:\/\/\S+$/i.test(value) ? value : "";
  }

  function isPlain(value) {
    return value !== null && typeof value === "object";
  }

  function cardView(card) {
    if (!isPlain(card)) return null;
    var out = { pullRequest: null, checks: null };
    var pr = card.pullRequest;
    if (isPlain(pr) && typeof pr.label === "string" && pr.label !== "") {
      out.pullRequest = { text: pr.label + (Number(pr.more) > 0 ? " and " + String(pr.more) + " more" : ""), url: secureLink(pr.url) };
    }
    var checks = card.checks;
    if (isPlain(checks)) {
      var parts = [String(checks.passed) + " passed"];
      if (Number(checks.failed) > 0) parts.push(String(checks.failed) + " failed");
      if (Number(checks.notComputed) > 0) parts.push(String(checks.notComputed) + " not computed");
      out.checks = { text: parts.join(", ") };
    }
    return out;
  }

  // The words beside the big number: the briefing's text, without its own leading copy of the number.
  function wordsOf(notComputed) {
    var text = typeof notComputed.text === "string" ? notComputed.text : "";
    var lead = String(notComputed.count) + " ";
    return text.startsWith(lead) ? text.slice(lead.length) : text;
  }

  function unavailableText(entry) {
    var kind = isPlain(entry) ? entry.kind : "";
    var reason = isPlain(entry) && typeof entry.reason === "string" ? entry.reason : "";
    var name = kind === "mail" ? "Mail" : kind === "calendar" ? "Calendar" : String(kind);
    return name + " could not be read: " + reason + ".";
  }

  // A plain object the card is drawn from. Nothing here is counted: every number is a value of the briefing.
  function briefingView(briefing, now) {
    var b = isPlain(briefing) ? briefing : {};
    var verdict = isPlain(b.verdict) ? b.verdict : {};
    var tone = verdict.tone === "good" || verdict.tone === "bad" ? verdict.tone : "neutral";
    var rawSections = Array.isArray(b.sections) ? b.sections : [];
    var sections = [];
    var overnight = null;
    rawSections.forEach(function (section) {
      if (!isPlain(section)) return;
      var lines = (Array.isArray(section.lines) ? section.lines : []).filter(isPlain).map(function (line) {
        var parts = splitTime(typeof line.text === "string" ? line.text : "");
        return { time: parts.time, text: parts.text, source: sourceText(line.source) };
      });
      var card = section.id === "overnight" && isPlain(section.card) ? section.card : null;
      if (lines[0] === undefined && card === null) return;
      if (card !== null && isPlain(card.notComputed) && overnight === null) overnight = card.notComputed;
      sections.push({ id: String(section.id), title: typeof section.title === "string" ? section.title : "", lines: lines, card: cardView(card) });
    });
    return {
      greeting: greetingFor(now),
      day: formatDay(b.generatedAt),
      headline: { text: typeof verdict.text === "string" ? verdict.text : "", tone: tone },
      empty: rawSections[0] === undefined,
      notComputed: overnight === null ? null : { count: overnight.count, words: wordsOf(overnight), detail: typeof overnight.detail === "string" ? overnight.detail : "" },
      sections: sections,
      unavailable: (Array.isArray(b.unavailable) ? b.unavailable : []).filter(isPlain).map(unavailableText),
      note: typeof b.note === "string" && b.note !== "" ? b.note : null,
    };
  }

  // The briefing read aloud: the verdict and every line's text, as sentences; no sources, no links.
  function briefingSpeech(briefing) {
    var b = isPlain(briefing) ? briefing : {};
    var spoken = [isPlain(b.verdict) ? b.verdict.text : ""];
    (Array.isArray(b.sections) ? b.sections : []).forEach(function (section) {
      (isPlain(section) && Array.isArray(section.lines) ? section.lines : []).forEach(function (line) {
        if (isPlain(line)) spoken.push(line.text);
      });
    });
    var sentences = spoken
      .map(function (text) { return typeof text === "string" ? text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "").trim().replace(/[.\s]+$/, "") : ""; })
      .filter(function (text) { return text !== ""; });
    return sentences.join(". ") + (sentences[0] === undefined ? "" : ".");
  }

  function make(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function makeButton(doc, className, text) {
    var button = make(doc, "button", className, text);
    button.setAttribute("type", "button");
    return button;
  }

  function renderCardHead(doc, v) {
    var head = make(doc, "div", "card-head");
    var listen = makeButton(doc, "", "Listen");
    listen.setAttribute("id", "listen");
    head.appendChild(listen);
    head.appendChild(make(doc, "span", "card-date", v.day === undefined ? "" : v.day));
    return head;
  }

  function renderSection(doc, section) {
    var box = make(doc, "section", section.id === "overnight" ? "section overnight" : "section");
    box.dataset.id = section.id;
    box.appendChild(make(doc, "h3", "section-title", section.title));
    if (section.id === "overnight") {
      var card = section.card;
      if (card !== null && (card.pullRequest !== null || card.checks !== null)) {
        var pills = make(doc, "div", "pills");
        if (card.pullRequest !== null) pills.appendChild(make(doc, "span", "pill", card.pullRequest.text));
        if (card.checks !== null) pills.appendChild(make(doc, "span", "pill", card.checks.text));
        box.appendChild(pills);
      }
      var actions = make(doc, "div", "section-actions");
      if (card !== null && card.pullRequest !== null && card.pullRequest.url !== "") {
        var open = make(doc, "a", "button", "Open pull request");
        open.setAttribute("href", card.pullRequest.url);
        open.setAttribute("target", "_blank");
        open.setAttribute("rel", "noopener");
        actions.appendChild(open);
      }
      var full = makeButton(doc, "", "See the full report");
      full.dataset.action = "reports";
      actions.appendChild(full);
      box.appendChild(actions);
    }
    section.lines.forEach(function (line) {
      var row = make(doc, "div", "line");
      row.appendChild(make(doc, "div", "key", line.time));
      var cell = make(doc, "div", "cell");
      cell.appendChild(make(doc, "p", "text", line.text));
      cell.appendChild(make(doc, "p", "src", line.source));
      row.appendChild(cell);
      box.appendChild(row);
    });
    return box;
  }

  // Builds the card with createElement and textContent only; `doc` is a parameter so tests can pass a small fake.
  function renderBriefing(doc, root, view) {
    var v = isPlain(view) ? view : {};
    var headline = isPlain(v.headline) ? v.headline : { text: "", tone: "neutral" };
    var nodes = [renderCardHead(doc, v), make(doc, "h2", "greeting", v.greeting === undefined ? "" : v.greeting)];
    var line = make(doc, "p", "headline", headline.text);
    line.dataset.tone = headline.tone;
    nodes.push(line);
    if (!v.empty) {
      if (isPlain(v.notComputed)) {
        var block = make(doc, "div", "not-computed");
        block.appendChild(make(doc, "span", "count", v.notComputed.count));
        block.appendChild(make(doc, "span", "words", v.notComputed.words));
        block.appendChild(make(doc, "p", "detail", v.notComputed.detail));
        nodes.push(block);
      }
      var grid = make(doc, "div", "briefing-grid");
      (Array.isArray(v.sections) ? v.sections : []).forEach(function (section) {
        grid.appendChild(renderSection(doc, section));
      });
      nodes.push(grid);
      (Array.isArray(v.unavailable) ? v.unavailable : []).forEach(function (text) {
        nodes.push(make(doc, "p", "fine muted", text));
      });
      if (typeof v.note === "string") nodes.push(make(doc, "p", "fine muted", v.note));
    }
    root.replaceChildren.apply(root, nodes);
  }

  var api = {
    nextTheme: nextTheme,
    tabFromHash: tabFromHash,
    greetingFor: greetingFor,
    formatDay: formatDay,
    sourceText: sourceText,
    splitTime: splitTime,
    briefingView: briefingView,
    briefingSpeech: briefingSpeech,
    renderBriefing: renderBriefing,
    answerView: answerView,
    speechSupport: speechSupport,
    recognitionErrorMessage: recognitionErrorMessage,
    httpErrorMessage: httpErrorMessage,
    relativeAge: relativeAge,
    formatGenerated: formatGenerated,
    formatModelNote: formatModelNote,
    splitReply: splitReply,
    fitFrameHeight: fitFrameHeight,
    appendCapped: appendCapped,
    MAX_MESSAGES: MAX_MESSAGES,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.NightshiftPage = api;

  if (typeof document === "undefined") return;

  // ---- DOM wiring ------------------------------------------------------------
  var $ = function (id) { return document.getElementById(id); };
  var generatedLine = $("generated");
  var modelNote = $("model-note");
  var frameNote = $("frame-note");
  var frame = $("dashboard");
  var log = $("log");
  var form = $("chat-form");
  var input = $("question");
  var sendButton = $("send");
  var micButton = $("mic");
  var micNote = $("mic-note");
  var speakBox = $("speak");
  var stopButton = $("stop");
  var speakNote = $("speak-note");

  var support = speechSupport(window);
  var Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var messages = [];
  var busy = false;
  var listening = false;
  var recognition = null;
  var autoEnabled = false;

  function render() {
    var nodes = messages.map(function (m) {
      var row = document.createElement("div");
      row.className = "msg " + m.kind;
      if (m.kind === "you") {
        var who = document.createElement("span");
        who.className = "who";
        who.textContent = "You";
        row.appendChild(who);
      } else if (m.kind === "bot") {
        row.setAttribute("role", "group");
        row.setAttribute("aria-label", "Reply");
      }
      var body = document.createElement("div");
      body.className = "body";
      body.textContent = m.text;
      row.appendChild(body);
      if (typeof m.note === "string" && m.note !== "") {
        var note = document.createElement("div");
        note.className = "note";
        note.textContent = m.note;
        row.appendChild(note);
      }
      return row;
    });
    if (busy) {
      var wait = document.createElement("div");
      wait.className = "msg bot";
      wait.setAttribute("role", "group");
      wait.setAttribute("aria-label", "Reply");
      var thinking = document.createElement("div");
      thinking.className = "body";
      thinking.textContent = "Thinking";
      wait.appendChild(thinking);
      nodes.push(wait);
    }
    log.replaceChildren.apply(log, nodes);
  }

  // ---- answer panel (inside the dock, always in view) ----
  var dock = document.querySelector(".dock");
  var answerPanel = $("answer");
  var answerQ = $("answer-q");
  var answerBody = $("answer-body");
  var answerNote = $("answer-note");

  function showAnswer(state) {
    var view = answerView(state);
    answerQ.textContent = view.head;
    answerBody.textContent = view.body;
    answerBody.className = view.failed ? "answer-body error" : "answer-body";
    answerNote.textContent = view.note === null ? "" : view.note;
    answerPanel.hidden = false;
  }

  $("answer-close").addEventListener("click", function () {
    answerPanel.hidden = true;
  });

  // The dock's height changes with the panel; keep room under the page content.
  function measureDock() {
    document.documentElement.style.setProperty("--dock-h", Math.ceil(dock.getBoundingClientRect().height) + "px");
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(measureDock).observe(dock);
  measureDock();

  function addMessage(kind, text, note) {
    messages = appendCapped(messages, { kind: kind, text: text, note: note || null }, MAX_MESSAGES);
    render();
  }

  function setBusy(value) {
    busy = value;
    sendButton.disabled = value;
    render();
  }

  // ---- speech output ------------------------------------------------------------
  function stopSpeaking() {
    if (support.synthesis) window.speechSynthesis.cancel();
    setReading(false);
  }

  function warmUp() {
    if (!support.synthesis || typeof window.SpeechSynthesisUtterance !== "function") return;
    try {
      window.speechSynthesis.speak(new window.SpeechSynthesisUtterance(""));
    } catch (error) {
      // Voice output is optional.
    }
  }

  function speak(text) {
    if (!support.synthesis || typeof window.SpeechSynthesisUtterance !== "function" || !text) return;
    try {
      window.speechSynthesis.cancel();
      setReading(false);
      var utterance = new window.SpeechSynthesisUtterance(String(text));
      utterance.lang = navigator.language || "en-US";
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      // Voice output is optional.
    }
  }

  // ---- chat -------------------------------------------------------------------------
  async function ask(question, viaVoice) {
    if (busy) return;
    var text = String(question || "").trim();
    if (text === "") return;
    if (speakBox.checked) warmUp();
    addMessage("you", text);
    showAnswer({ status: "thinking", question: text });
    setBusy(true);
    var failure = null;
    var reply = null;
    try {
      var res = await fetch("/api/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: text }),
      });
      if (res.ok) reply = await res.json();
      else failure = httpErrorMessage(res.status);
    } catch (error) {
      failure = httpErrorMessage(0);
    }
    if (reply !== null && (typeof reply !== "object" || typeof reply.text !== "string")) {
      reply = null;
      failure = httpErrorMessage(503);
    }
    setBusy(false);
    if (failure !== null) {
      addMessage("error", failure);
      showAnswer({ status: "failed", question: text, error: failure });
      return;
    }
    input.value = "";
    var parts = splitReply(reply);
    addMessage("bot", parts.text, parts.note);
    showAnswer({ status: "answered", question: text, text: parts.text, note: parts.note });
    if (viaVoice && !autoEnabled && support.synthesis) {
      autoEnabled = true;
      speakBox.checked = true;
    }
    if (speakBox.checked && typeof reply.speech === "string") speak(reply.speech);
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    ask(input.value, false);
  });

  Array.prototype.forEach.call(document.querySelectorAll("button.suggest"), function (button) {
    button.addEventListener("click", function () {
      input.value = button.textContent;
      ask(button.textContent, false);
    });
  });

  // ---- microphone ----------------------------------------------------------------------
  function setMicState() {
    micButton.setAttribute("aria-pressed", listening ? "true" : "false");
    micButton.textContent = listening ? "Listening, tap to stop" : "Microphone";
  }

  function startListening() {
    stopSpeaking();
    if (support.synthesis) warmUp();
    micNote.textContent = "";
    var rec = new Recognition();
    var submitted = false;
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = navigator.language || "en-US";
    rec.onresult = function (event) {
      var heard = "";
      var final = false;
      for (var i = event.resultIndex; i < event.results.length; i += 1) {
        heard += event.results[i][0].transcript;
        if (event.results[i].isFinal) final = true;
      }
      input.value = heard;
      if (final && !submitted) {
        submitted = true;
        ask(heard, true);
      }
    };
    rec.onerror = function (event) {
      micNote.textContent = recognitionErrorMessage(event && event.error);
    };
    rec.onend = function () {
      listening = false;
      recognition = null;
      setMicState();
    };
    recognition = rec;
    listening = true;
    setMicState();
    try {
      rec.start();
    } catch (error) {
      listening = false;
      recognition = null;
      setMicState();
      micNote.textContent = recognitionErrorMessage(error && error.name);
    }
  }

  if (support.recognition) {
    micButton.addEventListener("click", function () {
      if (listening && recognition) recognition.stop();
      else startListening();
    });
  } else {
    micButton.disabled = true;
    micNote.textContent = "Voice input is not available in this browser; type instead";
  }

  if (support.synthesis) {
    stopButton.addEventListener("click", stopSpeaking);
  } else {
    speakBox.disabled = true;
    stopButton.disabled = true;
    speakNote.textContent = "Voice output is not available in this browser; read the answers on screen";
  }

  // ---- dashboard and status ----------------------------------------------------------------
  var FRAME_FLOOR = 320;
  var lastStatus = null;
  var frameObserver = null;

  function showStatus() {
    generatedLine.textContent = formatGenerated(lastStatus, Date.now());
    modelNote.textContent = formatModelNote(lastStatus);
  }

  async function loadStatus() {
    try {
      var res = await fetch("/api/status", { credentials: "same-origin" });
      if (!res.ok) throw new Error("status " + res.status);
      lastStatus = await res.json();
      showStatus();
    } catch (error) {
      lastStatus = null;
      generatedLine.textContent = "generated time is not available: the status request failed";
      modelNote.textContent = "Status is not available: the server did not answer, so it is not known whether model answers are on.";
    }
  }

  // Size the frame to its content so the page scrolls once. The frame is same-origin; if it cannot be read, keep a fixed height with its own scroll and say so.
  function fitFrame() {
    try {
      var doc = frame.contentDocument;
      if (!doc || !doc.documentElement) throw new Error("no frame document");
      frame.style.height = FRAME_FLOOR + "px";
      frame.style.height = fitFrameHeight(doc.documentElement.scrollHeight, FRAME_FLOOR) + "px";
      frameNote.textContent = "";
    } catch (error) {
      frame.scrolling = "yes";
      frame.style.height = "70vh";
      frameNote.textContent = "The dashboard could not be measured, so it scrolls inside its own box here; use Open full screen.";
    }
  }

  function watchFrame() {
    if (frameObserver) frameObserver.disconnect();
    frameObserver = null;
    fitFrame();
    try {
      var doc = frame.contentDocument;
      if (typeof ResizeObserver === "function" && doc && doc.documentElement) {
        frameObserver = new ResizeObserver(fitFrame);
        frameObserver.observe(doc.documentElement);
        if (doc.body) frameObserver.observe(doc.body);
      }
    } catch (error) {
      // fitFrame already reported it.
    }
  }

  frame.addEventListener("load", watchFrame);
  window.addEventListener("resize", fitFrame);

  $("refresh").addEventListener("click", function () {
    try {
      frame.contentWindow.location.reload();
    } catch (error) {
      frame.src = "/dashboard/";
    }
    loadStatus();
    fitFrame();
  });

  setInterval(showStatus, 60000);
  fitFrame();

  // ---- theme: light or dark, remembered under one key ----
  var themeButton = $("theme");
  var root = document.documentElement;

  function systemTheme() {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function applyTheme(theme) {
    root.dataset.theme = theme;
    var next = nextTheme(theme);
    themeButton.textContent = next === "dark" ? "Dark" : "Light";
    themeButton.setAttribute("title", "Switch to the " + next + " theme");
  }

  var chosen = null;
  try {
    chosen = localStorage.getItem("devpal-theme");
  } catch (error) {
    chosen = null;
  }
  applyTheme(chosen === "dark" || chosen === "light" ? chosen : systemTheme());

  themeButton.addEventListener("click", function () {
    var theme = nextTheme(root.dataset.theme);
    applyTheme(theme);
    try {
      localStorage.setItem("devpal-theme", theme);
    } catch (error) {
      // The choice just is not remembered.
    }
  });

  // ---- tabs: both sets of buttons follow one selected state ----
  var tabButtons = document.querySelectorAll("[data-tab]");
  var viewToday = $("view-today");
  var viewReports = $("view-reports");
  var selected = "today";

  function selectTab(name, writeHash) {
    selected = name === "reports" ? "reports" : "today";
    viewToday.hidden = selected !== "today";
    viewReports.hidden = selected !== "reports";
    Array.prototype.forEach.call(tabButtons, function (button) {
      button.setAttribute("aria-selected", button.dataset.tab === selected ? "true" : "false");
    });
    if (writeHash && location.hash !== "#" + selected) location.hash = "#" + selected;
    if (selected === "reports") fitFrame();
    else updateFade();
  }

  Array.prototype.forEach.call(tabButtons, function (button) {
    button.addEventListener("click", function () { selectTab(button.dataset.tab, true); });
  });
  window.addEventListener("hashchange", function () { selectTab(tabFromHash(location.hash), false); });

  // ---- suggestion chips: the fade at the right edge goes away at the end of the row ----
  var chipsRow = document.querySelector(".chips");
  var chipsWrap = document.querySelector(".chips-wrap");

  function updateFade() {
    var atEnd = chipsRow.scrollWidth - chipsRow.scrollLeft - chipsRow.clientWidth <= 2;
    chipsWrap.dataset.atEnd = atEnd ? "true" : "false";
  }
  chipsRow.addEventListener("scroll", updateFade);
  window.addEventListener("resize", updateFade);

  // ---- the briefing ----
  var briefingBody = $("briefing-body");
  var dateLine = $("today-date");
  var listenNote = $("listen-note");
  var lastBriefing = null;
  var lastLoadAt = 0;
  var loadingBriefing = false;
  var reading = false;
  var currentUtterance = null;

  function setReading(value) {
    reading = value;
    var button = $("listen");
    if (button) button.textContent = reading ? "Stop listening" : "Listen";
  }

  function syncListen() {
    var button = $("listen");
    if (!button) return;
    if (support.synthesis && typeof window.SpeechSynthesisUtterance === "function") {
      listenNote.textContent = "";
      setReading(reading);
    } else {
      button.disabled = true;
      listenNote.textContent = "Reading aloud is not available in this browser.";
    }
  }

  function toggleListen() {
    if (!support.synthesis || typeof window.SpeechSynthesisUtterance !== "function") return;
    if (reading) {
      stopSpeaking();
      return;
    }
    if (lastBriefing === null) return;
    try {
      window.speechSynthesis.cancel();
      var utterance = new window.SpeechSynthesisUtterance(briefingSpeech(lastBriefing));
      utterance.lang = navigator.language || "en-US";
      var finish = function () {
        if (currentUtterance === utterance) {
          currentUtterance = null;
          setReading(false);
        }
      };
      utterance.onend = finish;
      utterance.onerror = finish;
      currentUtterance = utterance;
      setReading(true);
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      currentUtterance = null;
      setReading(false);
    }
  }

  function showState(text, retry) {
    var line = document.createElement("p");
    line.className = "state-line";
    line.textContent = text;
    var nodes = [line];
    if (retry) {
      var again = document.createElement("button");
      again.setAttribute("type", "button");
      again.dataset.action = "retry";
      again.textContent = "Try again";
      nodes.push(again);
    }
    briefingBody.replaceChildren.apply(briefingBody, nodes);
  }

  function zoneName() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (error) {
      return "";
    }
  }

  async function loadBriefing() {
    if (loadingBriefing) return;
    loadingBriefing = true;
    lastLoadAt = Date.now();
    showState("Loading the briefing.", false);
    var zone = zoneName();
    var failure = null;
    var data = null;
    try {
      var res = await fetch("/api/briefing" + (zone === "" ? "" : "?tz=" + encodeURIComponent(zone)), { credentials: "same-origin" });
      if (res.ok) data = await res.json();
      else failure = httpErrorMessage(res.status);
    } catch (error) {
      failure = httpErrorMessage(0);
    }
    if (failure === null && (data === null || typeof data !== "object" || data.verdict === null || typeof data.verdict !== "object")) {
      failure = httpErrorMessage(503);
    }
    loadingBriefing = false;
    if (failure !== null) {
      showState(failure, true);
      return;
    }
    lastBriefing = data;
    dateLine.textContent = formatDay(data.generatedAt);
    renderBriefing(document, briefingBody, briefingView(data));
    syncListen();
  }

  briefingBody.addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target.closest("button") : null;
    if (!target) return;
    if (target.id === "listen") toggleListen();
    else if (target.dataset.action === "reports") selectTab("reports", true);
    else if (target.dataset.action === "retry") loadBriefing();
  });
  $("briefing-refresh").addEventListener("click", loadBriefing);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && Date.now() - lastLoadAt > 60000) loadBriefing();
  });

  dateLine.textContent = formatDay();
  selectTab(tabFromHash(location.hash), false);
  updateFade();
  setMicState();
  render();
  loadStatus();
  loadBriefing();
})();
