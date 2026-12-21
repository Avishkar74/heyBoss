// The Nightshift phone page. Plain script, same-origin requests only, nothing stored.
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

  var api = {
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

  setMicState();
  render();
  loadStatus();
})();
