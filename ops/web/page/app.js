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

  function formatStatus(status, now) {
    if (!status || typeof status !== "object") {
      return "Status is not available: the server did not report its state.";
    }
    var model = status.modelPath ? "model answers on" : "model answers off";
    var generated = "Dashboard not generated yet";
    var at = status.dashboardGeneratedAt ? new Date(status.dashboardGeneratedAt) : null;
    if (at && !Number.isNaN(at.getTime())) {
      generated = "Dashboard generated " + at.toLocaleString();
      var current = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
      var minutes = Math.floor((current.getTime() - at.getTime()) / 60000);
      if (Number.isFinite(minutes) && minutes >= 1) {
        generated += minutes < 90 ? " (" + minutes + " min ago)" : " (" + Math.round(minutes / 60) + " h ago)";
      }
    }
    return generated + "; " + model;
  }

  function appendCapped(list, item, max) {
    var next = Array.isArray(list) ? list.slice() : [];
    next.push(item);
    var cap = Math.max(1, Math.floor(max) || 1);
    return next.length > cap ? next.slice(next.length - cap) : next;
  }

  var api = {
    speechSupport: speechSupport,
    recognitionErrorMessage: recognitionErrorMessage,
    httpErrorMessage: httpErrorMessage,
    formatStatus: formatStatus,
    appendCapped: appendCapped,
    MAX_MESSAGES: MAX_MESSAGES,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.NightshiftPage = api;

  if (typeof document === "undefined") return;

  // ---- DOM wiring ------------------------------------------------------------
  var $ = function (id) { return document.getElementById(id); };
  var statusLine = $("status");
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
      var who = document.createElement("span");
      who.className = "who";
      who.textContent = m.kind === "you" ? "You" : "Nightshift";
      var body = document.createElement("div");
      body.className = "body";
      body.textContent = m.text;
      row.appendChild(who);
      row.appendChild(body);
      return row;
    });
    if (busy) {
      var wait = document.createElement("div");
      wait.className = "msg bot";
      var label = document.createElement("span");
      label.className = "who";
      label.textContent = "Nightshift";
      var thinking = document.createElement("div");
      thinking.className = "body";
      thinking.textContent = "Thinking";
      wait.appendChild(label);
      wait.appendChild(thinking);
      nodes.push(wait);
    }
    log.replaceChildren.apply(log, nodes);
    log.scrollTop = log.scrollHeight;
  }

  function addMessage(kind, text) {
    messages = appendCapped(messages, { kind: kind, text: text }, MAX_MESSAGES);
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
      return;
    }
    input.value = "";
    addMessage("bot", reply.text);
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
  async function loadStatus() {
    try {
      var res = await fetch("/api/status", { credentials: "same-origin" });
      if (!res.ok) throw new Error("status " + res.status);
      statusLine.textContent = formatStatus(await res.json(), Date.now());
    } catch (error) {
      statusLine.textContent = "Status is not available: the server did not answer.";
    }
  }

  $("refresh").addEventListener("click", function () {
    try {
      frame.contentWindow.location.reload();
    } catch (error) {
      frame.src = "/dashboard/";
    }
    loadStatus();
  });

  setMicState();
  render();
  loadStatus();
})();
