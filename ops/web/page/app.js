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

  // What every request about the night carries: the reader's zone, and the night this page's address picks.
  function pageQuery(zone, search) {
    var night = new URLSearchParams(search).get("night");
    var parts = [];
    if (zone !== "") parts.push("tz=" + encodeURIComponent(zone));
    if (night !== null) parts.push("night=" + encodeURIComponent(night));
    return parts[0] === undefined ? "" : "?" + parts.join("&");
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
    return status.modelPath ? "" : "Model answers are off: no Gemini key is set up, so questions cannot be answered.";
  }

  // The chat reply is { topic, text, note, speech, model }; the note is shown beneath the text, only when it is a non-empty string.
  function splitReply(json) {
    var source = json && typeof json === "object" ? json : {};
    var text = typeof source.text === "string" ? source.text : "";
    var note = typeof source.note === "string" && source.note.trim() !== "" ? source.note : null;
    return { text: text, note: note };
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
    return hash === "#reports" || (typeof hash === "string" && hash.indexOf("#reports/") === 0) ? "reports" : "today";
  }

  // The night id of "#reports/<id>", or "" (only plain ids: letters, digits, underscore, dot, hyphen).
  function reportFromHash(hash) {
    var text = typeof hash === "string" ? hash : "";
    if (text.indexOf("#reports/") !== 0) return "";
    var id = text.slice(9);
    return /^[\w.-]+$/.test(id) ? id : "";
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

  // The sections the briefing can have. A section with no line is not drawn as a box; the page says so once, in one line.
  var NOTHING_RECORDED = "Nothing recorded for this window.";
  var EXPECTED_SECTIONS = [
    { id: "yourDay", title: "Your day" },
    { id: "whileYouSlept", title: "While you slept" },
    { id: "highlights", title: "Highlights" },
    { id: "overnight", title: "Overnight" },
  ];

  // The sections each source fills. When a source was not read, its own note says why, and nothing claims the section is empty.
  var SECTIONS_OF = { calendar: ["yourDay"], mail: ["whileYouSlept", "highlights"] };

  // What stands in a source's place while it is still being read.
  var PENDING = {
    calendar: { id: "yourDay", title: "Your day", text: "Reading your calendar." },
    mail: { id: "whileYouSlept", title: "While you slept", text: "Reading your mail." },
    repo: { id: "yesterday", title: "Yesterday", text: "Reading your commits." },
  };

  // What the page says for a section that has nothing in it: whole sentences, never the section titles strung together.
  var EMPTY_SENTENCE = {
    yourDay: "Nothing is recorded for your day.",
    whileYouSlept: "Nothing is recorded from while you slept.",
    highlights: "There are no highlights to show.",
    overnight: "No overnight run is recorded.",
  };
  var DAY_SECTIONS_EMPTY = "Nothing else is recorded for today beyond the overnight run.";
  var EMPTY_WINDOW_DETAIL = "No run, message or event is recorded in it.";

  function emptyNoteFor(missingIds) {
    if (missingIds.length === 0) return "";
    var day = ["yourDay", "whileYouSlept", "highlights"];
    if (missingIds.length === 3 && day.every(function (id) { return missingIds.indexOf(id) !== -1; })) return DAY_SECTIONS_EMPTY;
    return missingIds.map(function (id) { return EMPTY_SENTENCE[id]; }).join(" ");
  }

  var SOURCE_WHAT = { run: "run", attestation: "attestation", chain: "chain head", calendar: "event", mail: "message", commit: "commit" };

  // The model's reading of yesterday's commits: always labelled as one, and never in place of the commits.
  var READING_LABEL = "Gemini's reading of these commits, not a record";
  var READING_WAIT = "Reading the commits.";
  var READING_NONE = "The reading of these commits is not available right now.";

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
      // The design's pill colours: green when every check passed, amber when some were not computed, plain when one failed.
      var tone = Number(checks.failed) > 0 ? "" : Number(checks.notComputed) > 0 ? "warn" : "ok";
      out.checks = { text: parts.join(", "), tone: tone };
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
    var name = kind === "mail" ? "Mail" : kind === "calendar" ? "Calendar" : kind === "repo" ? "Repository" : String(kind);
    return name + (isPlain(entry) && entry.status === "skipped" ? " was not read: " : " could not be read: ") + reason + ".";
  }

  // A plain object the card is drawn from. Nothing here is counted: every number is a value of the briefing.
  function briefingView(briefing, now) {
    var b = isPlain(briefing) ? briefing : {};
    var verdict = isPlain(b.verdict) ? b.verdict : {};
    var tone = verdict.tone === "good" || verdict.tone === "bad" || verdict.tone === "warn" ? verdict.tone : "neutral";
    var rawSections = Array.isArray(b.sections) ? b.sections : [];
    var sections = [];
    var overnight = null;
    var unread = (Array.isArray(b.unavailable) ? b.unavailable : []).filter(isPlain);
    var pending = (Array.isArray(b.pending) ? b.pending : []).filter(function (kind) { return Object.prototype.hasOwnProperty.call(PENDING, kind); });
    pending.forEach(function (kind) {
      var wait = PENDING[kind];
      sections.push({ id: wait.id, title: wait.title, lines: [{ summary: true, time: "", text: wait.text, source: "" }], card: null, reading: false });
    });
    rawSections.forEach(function (section) {
      if (!isPlain(section)) return;
      var lines = (Array.isArray(section.lines) ? section.lines : []).filter(isPlain).map(function (line) {
        // A summary speaks for the whole section: it has no time and no single message or event behind it.
        if (line.summary === true) return { summary: true, time: "", text: typeof line.text === "string" ? line.text : "", source: "" };
        var parts = splitTime(typeof line.text === "string" ? line.text : "");
        return { time: parts.time, text: parts.text, source: sourceText(line.source), more: line.more === true };
      });
      var card = section.id === "overnight" && isPlain(section.card) ? section.card : null;
      if (lines[0] === undefined && card === null) return;
      if (card !== null && isPlain(card.notComputed) && overnight === null) overnight = card.notComputed;
      sections.push({ id: String(section.id), title: typeof section.title === "string" ? section.title : "", lines: lines, card: cardView(card), reading: section.reading === true });
    });
    var present = {};
    sections.forEach(function (section) { present[section.id] = true; });
    unread.map(function (entry) { return entry.kind; }).concat(pending).forEach(function (kind) {
      if (Object.prototype.hasOwnProperty.call(SECTIONS_OF, kind)) SECTIONS_OF[kind].forEach(function (id) { present[id] = true; });
    });
    var missingIds = EXPECTED_SECTIONS.filter(function (entry) { return present[entry.id] !== true; }).map(function (entry) { return entry.id; });
    return {
      greeting: greetingFor(now),
      day: formatDay(b.generatedAt),
      headline: { text: typeof verdict.text === "string" ? verdict.text : "", tone: tone },
      empty: rawSections[0] === undefined && pending[0] === undefined,
      emptyNote: emptyNoteFor(missingIds),
      notComputed: overnight === null ? null : { count: overnight.count, words: wordsOf(overnight), detail: typeof overnight.detail === "string" ? overnight.detail : "" },
      sections: sections,
      unavailable: unread.map(unavailableText),
      note: typeof b.note === "string" && b.note !== "" ? b.note : null,
      night: isPlain(b.night) && typeof b.night.text === "string" ? b.night.text : "",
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

  // A deliberate empty state: a dashed panel that says what is not there, in the page's own words.
  function emptyState(doc, title, detail) {
    var box = make(doc, "div", "empty-state");
    box.dataset.region = "empty";
    box.appendChild(make(doc, "p", "empty-title", title));
    if (detail) box.appendChild(make(doc, "p", "empty-detail", detail));
    return box;
  }

  // The loudest mark on either screen: a solid block with the count and the words.
  function notComputedBlock(doc, nc) {
    var block = make(doc, "div", "not-computed");
    block.appendChild(make(doc, "span", "count", nc.count));
    block.appendChild(make(doc, "span", "words", nc.words));
    block.appendChild(make(doc, "p", "detail", nc.detail));
    return block;
  }

  function renderCardHead(doc, v) {
    var head = make(doc, "div", "card-head");
    var listen = makeButton(doc, "", "Listen");
    listen.setAttribute("id", "listen");
    head.appendChild(listen);
    head.appendChild(make(doc, "span", "card-date", v.day === undefined ? "" : v.day));
    return head;
  }

  // The reading's box: waiting (null), its text under the label, or one line that says there is none.
  function drawReading(doc, box, result) {
    var answered = isPlain(result) && result.status === "answered" && typeof result.text === "string" && result.text !== "";
    if (result !== null && !answered) {
      box.replaceChildren(make(doc, "p", "fine muted", READING_NONE));
      return;
    }
    box.replaceChildren(make(doc, "p", "reading-label", READING_LABEL), make(doc, "p", answered ? "reading-text" : "reading-text muted", answered ? result.text : READING_WAIT));
  }

  function renderSection(doc, section) {
    var box = make(doc, "section", section.id === "overnight" ? "section overnight" : "section");
    box.dataset.id = section.id;
    box.appendChild(make(doc, "h3", "section-title", section.title));
    section.lines.forEach(function (line) {
      if (line.summary === true) box.appendChild(make(doc, "p", "section-lead", line.text));
    });
    if (section.reading === true) {
      var readingBox = make(doc, "div", "reading");
      readingBox.dataset.region = "reading";
      drawReading(doc, readingBox, null);
      box.appendChild(readingBox);
    }
    var rest = null;
    section.lines.forEach(function (line) {
      if (line.summary === true) return;
      if (line.more === true && rest === null) {
        var closed = fold(doc, "more-lines", [make(doc, "span", "fold-title", "Show the later commits")]);
        rest = make(doc, "div", "line-rows");
        closed.appendChild(rest);
        box.appendChild(closed);
      }
      var row = make(doc, "div", "line");
      row.appendChild(make(doc, "div", "key", line.time));
      var cell = make(doc, "div", "cell");
      cell.appendChild(make(doc, "p", "text", line.text));
      cell.appendChild(make(doc, "p", "src", line.source));
      row.appendChild(cell);
      (line.more === true ? rest : box).appendChild(row);
    });
    if (section.id === "overnight") {
      var card = section.card;
      if (card !== null && (card.pullRequest !== null || card.checks !== null)) {
        var pills = make(doc, "div", "pills");
        if (card.pullRequest !== null) pills.appendChild(make(doc, "span", "pill info", card.pullRequest.text));
        if (card.checks !== null) pills.appendChild(make(doc, "span", card.checks.tone ? "pill " + card.checks.tone : "pill", card.checks.text));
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
    return box;
  }

  // One line for each source that was not read, with the reason.
  function unavailableNotes(doc, v) {
    return (Array.isArray(v.unavailable) ? v.unavailable : []).map(function (text) { return make(doc, "p", "fine muted", text); });
  }

  // Builds the card with createElement and textContent only; `doc` is a parameter so tests can pass a small fake.
  // `kept` holds sections already on the page, by id: they are moved over as they are, open rows and reading included.
  function renderBriefing(doc, root, view, kept) {
    var v = isPlain(view) ? view : {};
    var headline = isPlain(v.headline) ? v.headline : { text: "", tone: "neutral" };
    var nodes = [renderCardHead(doc, v), make(doc, "h2", "greeting", v.greeting === undefined ? "" : v.greeting)];
    var line = make(doc, "p", "headline", headline.text);
    line.dataset.tone = headline.tone;
    // Which night this is, in words, right above what is said about it.
    if (typeof v.night === "string" && v.night !== "") nodes.push(make(doc, "p", "night", v.night));
    nodes.push(line);
    if (v.empty) {
      nodes.push(emptyState(doc, NOTHING_RECORDED, EMPTY_WINDOW_DETAIL));
      unavailableNotes(doc, v).forEach(function (note) { nodes.push(note); });
    } else {
      if (isPlain(v.notComputed)) nodes.push(notComputedBlock(doc, v.notComputed));
      if (typeof v.emptyNote === "string" && v.emptyNote !== "") nodes.push(emptyState(doc, v.emptyNote, ""));
      var grid = make(doc, "div", "briefing-grid");
      (Array.isArray(v.sections) ? v.sections : []).forEach(function (section) {
        grid.appendChild(kept && kept[section.id] ? kept[section.id] : renderSection(doc, section));
      });
      nodes.push(grid);
      unavailableNotes(doc, v).forEach(function (note) { nodes.push(note); });
      if (typeof v.note === "string") nodes.push(make(doc, "p", "fine muted", v.note));
    }
    root.replaceChildren.apply(root, nodes);
  }

  // ---- the Reports screen: the server sends every number, these functions only arrange and draw them ----
  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var NO_REPORTS = "No night reports yet. The first one appears after the first overnight run.";
  var NO_PR_NOTHING_KEPT = "No pull request was opened, because nothing was kept.";
  var NO_PR_RECORDED = "No pull request is recorded for this night.";
  // Read-only: this page shows a proposal when a run made one; it cannot start a run.
  var PROPOSE_HOW = "A run proposes its change as a pull request only when it is started with --propose and NIGHTSHIFT_PROPOSE_TOKEN is set: node ops/cli.mjs run <chore> --propose. This page shows the result and cannot start a run.";
  var OUTCOMES = {
    kept: { word: "Kept", mark: "\u25cf" },
    discarded: { word: "Discarded", mark: "\u2298" },
    skipped: { word: "Examined, not attempted", mark: "\u25cc" },
  };
  var RESULT_MARKS = { "NOT COMPUTED": "\u25a0", FAIL: "\u2715", SKIPPED: "\u25cc" };
  var RESULT_WORDS = { "NOT COMPUTED": "Not computed", FAIL: "Failed", SKIPPED: "Skipped" };
  var CHAIN_MARKS = { verified: "\u2713", unanchored: "\u25cb", broken: "\u2715" };

  function asText(value) {
    return typeof value === "string" ? value : "";
  }

  function has(table, key) {
    return Object.prototype.hasOwnProperty.call(table, key);
  }

  // "Sat 19 Dec" from "2026-12-19"; the text itself when it is not a date.
  function formatNightDate(value) {
    var parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asText(value));
    if (parts === null) return asText(value);
    var d = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
    return DAYS[d.getUTCDay()] + " " + d.getUTCDate() + " " + MONTHS[d.getUTCMonth()];
  }

  // The run's own start, in the reader's time zone: "Sat 19 Dec". The night's recorded date is only the fallback.
  function ownDate(start, date) {
    var d = typeof start === "string" ? toDate(start) : null;
    if (d === null) return formatNightDate(date);
    return DAYS[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()];
  }

  // Local "HH:MM"; "" when the value is not a time.
  function formatClock(value) {
    var d = typeof value === "string" ? toDate(value) : null;
    if (d === null) return "";
    var two = function (n) { return (n < 10 ? "0" : "") + n; };
    return two(d.getHours()) + ":" + two(d.getMinutes());
  }

  // "7h 2m", "42m", "3m 05s", "45s"; "" for null, a non-number or anything not greater than zero.
  function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
    var seconds = Math.round(ms / 1000);
    if (seconds <= 0) return "";
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return s === 0 ? m + "m" : m + "m " + (s < 10 ? "0" : "") + s + "s";
    return s + "s";
  }

  // One night of the list: the lines to draw. The pull request text is the server's.
  function listCardView(item) {
    var i = isPlain(item) ? item : {};
    var pills = [String(i.kept) + " kept", String(i.discarded) + " discarded"];
    if (isPlain(i.pullRequest) && asText(i.pullRequest.text) !== "") pills.push(i.pullRequest.text);
    return {
      id: String(i.id),
      href: "#reports/" + String(i.id),
      date: ownDate(i.start, i.date),
      time: formatClock(i.start),
      kind: asText(i.kindLabel),
      duration: formatDuration(i.durationMs),
      verdict: asText(i.verdict),
      notComputed: Number(i.notComputed) > 0 ? Number(i.notComputed) : 0,
      pills: pills,
    };
  }

  function reportListView(list, selectedId) {
    var nights = isPlain(list) && Array.isArray(list.nights) ? list.nights : [];
    return {
      empty: nights[0] === undefined,
      emptyText: NO_REPORTS,
      selectedId: selectedId === undefined ? "" : String(selectedId),
      cards: nights.filter(isPlain).map(listCardView),
    };
  }

  // A plain object the detail is drawn from: values are copied, nothing is counted or decided here.
  function detailView(detail) {
    var d = isPlain(detail) ? detail : {};
    var chain = isPlain(d.chain) ? d.chain : {};
    var verdict = isPlain(d.verdict) ? d.verdict : {};
    var tiles = isPlain(d.tiles) ? d.tiles : {};
    var checks = isPlain(d.checks) ? d.checks : {};
    var proof = isPlain(d.proof) ? d.proof : {};
    var pr = isPlain(d.pullRequest) ? d.pullRequest : null;
    var nc = isPlain(d.notComputed) ? d.notComputed : null;
    var state = has(CHAIN_MARKS, chain.state) ? chain.state : "unanchored";
    var tone = verdict.tone === "good" || verdict.tone === "bad" || verdict.tone === "warn" ? verdict.tone : "neutral";
    var pills = [{ text: String(checks.passed) + " passed", tone: "ok" }];
    if (Number(checks.failed) > 0) pills.push({ text: String(checks.failed) + " failed" });
    if (Number(checks.notComputed) > 0) pills.push({ text: String(checks.notComputed) + " not computed", tone: "warn" });
    if (Number(checks.skipped) > 0) pills.push({ text: String(checks.skipped) + " skipped" });
    return {
      id: String(d.id),
      chain: { state: state, mark: CHAIN_MARKS[state], text: asText(chain.text) },
      date: ownDate(d.start, d.date),
      time: formatClock(d.start),
      kind: asText(d.kindLabel),
      duration: formatDuration(d.durationMs),
      verdict: { text: asText(verdict.text), tone: tone },
      empty: d.empty === true,
      notComputed: nc === null ? null : { count: nc.count, words: wordsOf(nc), detail: asText(nc.detail) },
      tiles: [
        { label: "Kept", value: String(tiles.kept), sub: "changes kept" },
        { label: "Discarded", value: String(tiles.discarded), sub: "changes discarded" },
        { label: "Not proven", value: String(tiles.notProven), sub: asText(tiles.notProvenText) },
      ],
      pullRequest: pr === null ? null : { text: asText(pr.text), url: secureLink(pr.url) },
      noPullRequest: Number(tiles.kept) === 0 ? NO_PR_NOTHING_KEPT : NO_PR_RECORDED,
      changes: withAttempts((Array.isArray(d.changes) ? d.changes : []).filter(isPlain).map(function (change) {
        var outcome = has(OUTCOMES, change.outcome) ? OUTCOMES[change.outcome] : OUTCOMES.skipped;
        return {
          key: asText(change.key),
          title: asText(change.title),
          outcome: outcome.word,
          mark: outcome.mark,
          summary: asText(change.summary) !== "" ? asText(change.summary) : asText(change.reason),
          reason: asText(change.summary) !== "" ? asText(change.reason) : "",
          size: typeof change.size === "string" ? change.size : "",
          attempt: "",
        };
      })),
      pills: pills,
      attention: (Array.isArray(checks.attention) ? checks.attention : []).filter(isPlain).map(function (item) {
        return {
          mark: has(RESULT_MARKS, item.result) ? RESULT_MARKS[item.result] : "\u25cc",
          result: asText(item.result),
          word: has(RESULT_WORDS, item.result) ? RESULT_WORDS[item.result] : asText(item.result),
          name: asText(item.name),
          evidence: typeof item.evidence === "string" && item.evidence !== "" ? item.evidence : "Not recorded",
        };
      }),
      passedLabel: "Passed checks",
      passedNames: (Array.isArray(checks.passedNames) ? checks.passedNames : []).map(String),
      proof: {
        proves: asText(proof.proves),
        doesNotProve: asText(proof.doesNotProve),
        facts: (Array.isArray(proof.facts) ? proof.facts : []).filter(isPlain).map(function (fact) {
          return { key: asText(fact.key), value: typeof fact.value === "string" && fact.value !== "" ? fact.value : "Not recorded" };
        }),
      },
    };
  }

  // The list column: one card per night, the selected one marked. Built with createElement and textContent only.
  function renderReportList(doc, root, view) {
    var v = isPlain(view) ? view : {};
    var cards = Array.isArray(v.cards) ? v.cards : [];
    if (v.empty || cards[0] === undefined) {
      root.replaceChildren(make(doc, "p", "state-line empty-state", asText(v.emptyText) || NO_REPORTS));
      return;
    }
    root.replaceChildren.apply(root, cards.map(function (c) {
      var card = make(doc, "a", "night-card");
      card.setAttribute("href", c.href);
      if (c.id === v.selectedId) card.setAttribute("aria-current", "true");
      var head = make(doc, "span", "night-head");
      head.appendChild(make(doc, "span", "night-date", c.date));
      if (c.duration !== "") head.appendChild(make(doc, "span", "night-duration", c.duration));
      card.appendChild(head);
      var when = make(doc, "span", "night-kind", c.time === "" ? c.kind : c.time + (c.kind === "" ? "" : " \u00b7 " + c.kind));
      card.appendChild(when);
      var verdictLine = make(doc, "span", "night-verdict", c.verdict);
      verdictLine.setAttribute("title", c.verdict);
      card.appendChild(verdictLine);
      if (c.notComputed > 0) card.appendChild(make(doc, "span", "nc-badge", String(c.notComputed) + " not computed"));
      var pills = make(doc, "span", "card-pills");
      c.pills.forEach(function (text) { pills.appendChild(make(doc, "span", "pill", text)); });
      card.appendChild(pills);
      return card;
    }));
  }

  function region(doc, name, title) {
    var box = make(doc, "section", "region");
    box.dataset.region = name;
    box.appendChild(make(doc, "h3", "region-title", title));
    return box;
  }

  function fullRecordLink(doc, className, text) {
    var link = make(doc, "a", className, text);
    link.setAttribute("href", "/dashboard/");
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
    return link;
  }

  // Several records can name the same change: the harness tried it again. They are separate records (own sequence
  // number, own verdict), so none is merged or hidden; each says which attempt it is, in the order they are listed.
  function withAttempts(changes) {
    var total = {};
    changes.forEach(function (change) { total[change.title] = (total[change.title] || 0) + 1; });
    var seen = {};
    changes.forEach(function (change) {
      if (total[change.title] < 2) return;
      seen[change.title] = (seen[change.title] || 0) + 1;
      change.attempt = "Attempt " + seen[change.title] + " of " + total[change.title] + " at this change";
    });
    return changes;
  }

  // One closed row that opens: the parts of its summary line, then whatever is put inside it.
  function fold(doc, className, parts) {
    var box = make(doc, "details", "fold " + className);
    var line = make(doc, "summary", "");
    parts.forEach(function (part) { line.appendChild(part); });
    box.appendChild(line);
    return box;
  }

  // Records that say the same thing share one row, in the order they first appear. Nothing is dropped: the row
  // opens to every record, and its number is the records listed under it.
  function grouped(items, keyOf) {
    var byKey = new Map();
    items.forEach(function (item) {
      var key = keyOf(item);
      if (!byKey.has(key)) byKey.set(key, { first: item, items: [], count: 0 });
      var group = byKey.get(key);
      group.items.push(item);
      group.count += 1;
    });
    return Array.from(byKey.values());
  }

  function outcomeChip(doc, change) {
    var outcome = make(doc, "span", "change-outcome");
    var mark = make(doc, "span", "mark", change.mark);
    mark.setAttribute("aria-hidden", "true");
    outcome.appendChild(mark);
    outcome.appendChild(make(doc, "span", "word", change.outcome));
    return outcome;
  }

  function changeBody(doc, change) {
    var body = make(doc, "div", "change-body");
    body.appendChild(make(doc, "p", "change-summary", change.summary));
    if (change.reason !== "" && change.reason !== change.summary) {
      var raw = make(doc, "details", "raw");
      raw.appendChild(make(doc, "summary", "", "The checker's own words"));
      raw.appendChild(make(doc, "p", "change-reason fine muted", change.reason));
      body.appendChild(raw);
    }
    if (change.size !== "") body.appendChild(make(doc, "p", "change-size fine muted", change.size));
    return body;
  }

  function renderChanges(doc, v) {
    var box = region(doc, "changes", "What changed");
    if (v.changes[0] === undefined) {
      box.appendChild(make(doc, "p", "empty-state", "No change was recorded for this night."));
      return box;
    }
    var list = make(doc, "div", "folds");
    grouped(v.changes, function (change) { return change.key + "\n" + change.title + "\n" + change.outcome; }).forEach(function (group) {
      var first = group.first;
      var parts = [make(doc, "span", "key", first.key), make(doc, "span", "change-title", first.title), outcomeChip(doc, first)];
      if (group.count > 1) {
        var all = fold(doc, "change-group", parts.concat([make(doc, "span", "fold-count", group.count + " attempts")]));
        var inside = make(doc, "div", "fold-body");
        group.items.forEach(function (change) {
          var one = fold(doc, "change", [make(doc, "span", "change-attempt", change.attempt)]);
          one.appendChild(changeBody(doc, change));
          inside.appendChild(one);
        });
        all.appendChild(inside);
        list.appendChild(all);
        return;
      }
      if (first.attempt !== "") parts.push(make(doc, "span", "change-attempt", first.attempt));
      var single = fold(doc, "change", parts);
      single.appendChild(changeBody(doc, first));
      list.appendChild(single);
    });
    box.appendChild(list);
    return box;
  }

  function renderChecks(doc, v) {
    var box = region(doc, "checks", "Checks");
    var pills = make(doc, "div", "pills");
    v.pills.forEach(function (pill) { pills.appendChild(make(doc, "span", pill.tone ? "pill " + pill.tone : "pill", pill.text)); });
    box.appendChild(pills);
    var list = make(doc, "div", "folds");
    grouped(v.attention, function (item) { return item.name + "\n" + item.result; }).forEach(function (group) {
      var first = group.first;
      var mark = make(doc, "span", "mark", first.mark);
      mark.setAttribute("aria-hidden", "true");
      var parts = [mark, make(doc, "span", "attention-name", first.name), make(doc, "span", "attention-result", first.word)];
      if (group.count > 1) parts.push(make(doc, "span", "fold-count", group.count + " times"));
      var row = fold(doc, "attention", parts);
      row.dataset.result = first.result;
      var inside = make(doc, "div", "fold-body");
      group.items.forEach(function (item) { inside.appendChild(make(doc, "p", "attention-evidence", item.evidence)); });
      row.appendChild(inside);
      list.appendChild(row);
    });
    if (v.passedNames[0] !== undefined) {
      var details = fold(doc, "passed-checks", [make(doc, "span", "fold-title", v.passedLabel)]);
      var names = make(doc, "ul", "passed-list");
      v.passedNames.forEach(function (name) { names.appendChild(make(doc, "li", "", name)); });
      details.appendChild(names);
      list.appendChild(details);
    }
    box.appendChild(list);
    return box;
  }

  function renderPullRequest(doc, v) {
    var box = region(doc, "pull-request", "Pull request");
    box.className = "region pr-card";
    if (v.pullRequest === null) {
      box.appendChild(make(doc, "p", "pr-none", v.noPullRequest));
      box.appendChild(make(doc, "p", "pr-how fine muted", PROPOSE_HOW));
      return box;
    }
    var pills = make(doc, "div", "pills");
    pills.appendChild(make(doc, "span", "pill", v.pullRequest.text));
    box.appendChild(pills);
    var actions = make(doc, "div", "section-actions");
    if (v.pullRequest.url !== "") {
      var open = make(doc, "a", "button", "Open pull request");
      open.setAttribute("href", v.pullRequest.url);
      open.setAttribute("target", "_blank");
      open.setAttribute("rel", "noopener");
      actions.appendChild(open);
    }
    actions.appendChild(fullRecordLink(doc, "button", "See the full record"));
    box.appendChild(actions);
    return box;
  }

  function renderProof(doc, v) {
    var box = region(doc, "proof", "Proof");
    var list = make(doc, "div", "folds");
    var add = function (title, content) {
      var row = fold(doc, "proof-row", [make(doc, "span", "fold-title", title)]);
      row.appendChild(content);
      list.appendChild(row);
    };
    add("What the chain proves", make(doc, "p", "proves", v.proof.proves));
    add("What it does not prove", make(doc, "p", "does-not-prove", v.proof.doesNotProve));
    var facts = make(doc, "dl", "facts");
    v.proof.facts.forEach(function (fact) {
      facts.appendChild(make(doc, "dt", "", fact.key));
      facts.appendChild(make(doc, "dd", "", fact.value));
    });
    add("Run details", facts);
    box.appendChild(list);
    box.appendChild(make(doc, "p", "")).appendChild(fullRecordLink(doc, "", "Open the full record"));
    return box;
  }

  // The detail column, in this order: chain row, verdict, not-computed block, tiles, pull request, changes, checks, proof.
  // An empty night is the chain row and the verdict line only.
  function renderReportDetail(doc, root, view) {
    var v = isPlain(view) ? view : {};
    var head = make(doc, "div", "report-head");
    var chip = make(doc, "span", "pill chain");
    chip.dataset.state = v.chain.state;
    var chainMark = make(doc, "span", "mark", v.chain.mark);
    chainMark.setAttribute("aria-hidden", "true");
    chip.appendChild(chainMark);
    chip.appendChild(make(doc, "span", "chain-text", v.chain.text));
    head.appendChild(chip);
    head.appendChild(make(doc, "span", "when-date", v.date));
    if (v.time !== "") head.appendChild(make(doc, "span", "when-time", v.time));
    if (v.duration !== "") head.appendChild(make(doc, "span", "when-duration", v.duration));
    if (v.kind !== "") head.appendChild(make(doc, "span", "kind-label", v.kind));
    var verdict = make(doc, "h2", "verdict", v.verdict.text);
    verdict.setAttribute("title", v.verdict.text);
    verdict.dataset.tone = v.verdict.tone;
    var nodes = [head, verdict];
    if (!v.empty) {
      if (isPlain(v.notComputed)) nodes.push(notComputedBlock(doc, v.notComputed));
      var tiles = make(doc, "div", "tiles");
      tiles.dataset.region = "tiles";
      v.tiles.forEach(function (tile) {
        var box = make(doc, "div", "tile");
        box.appendChild(make(doc, "span", "tile-label", tile.label));
        box.appendChild(make(doc, "span", "tile-value", tile.value));
        box.appendChild(make(doc, "span", "tile-sub fine muted", tile.sub));
        tiles.appendChild(box);
      });
      nodes.push(tiles, renderPullRequest(doc, v), renderChanges(doc, v), renderChecks(doc, v), renderProof(doc, v));
    }
    root.replaceChildren.apply(root, nodes);
  }

  var api = {
    nextTheme: nextTheme,
    tabFromHash: tabFromHash,
    reportFromHash: reportFromHash,
    formatDuration: formatDuration,
    listCardView: listCardView,
    reportListView: reportListView,
    detailView: detailView,
    renderReportList: renderReportList,
    renderReportDetail: renderReportDetail,
    greetingFor: greetingFor,
    formatDay: formatDay,
    sourceText: sourceText,
    splitTime: splitTime,
    briefingView: briefingView,
    briefingSpeech: briefingSpeech,
    renderBriefing: renderBriefing,
    drawReading: drawReading,
    NOTHING_RECORDED: NOTHING_RECORDED,
    answerView: answerView,
    speechSupport: speechSupport,
    recognitionErrorMessage: recognitionErrorMessage,
    httpErrorMessage: httpErrorMessage,
    pageQuery: pageQuery,
    relativeAge: relativeAge,
    formatGenerated: formatGenerated,
    formatModelNote: formatModelNote,
    splitReply: splitReply,
    appendCapped: appendCapped,
    MAX_MESSAGES: MAX_MESSAGES,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.NightshiftPage = api;

  if (typeof document === "undefined") return;

  // ---- DOM wiring ------------------------------------------------------------
  var $ = function (id) { return document.getElementById(id); };
  var modelNote = $("model-note");
  var log = $("log");
  var form = $("chat-form");
  var input = $("question");
  var sendButton = $("send");
  var micButton = $("mic");
  var micNote = $("mic-note");

  var support = speechSupport(window);
  var Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var messages = [];
  var busy = false;
  var listening = false;
  var recognition = null;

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
    // The newest message is the one in view, as in the design's thread.
    log.scrollTop = log.scrollHeight;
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

  // Reads the briefing or a spoken question's reply. While it reads, the Listen button is the one that stops it.
  function speak(text) {
    if (!support.synthesis || typeof window.SpeechSynthesisUtterance !== "function" || !text) return;
    try {
      window.speechSynthesis.cancel();
      var utterance = new window.SpeechSynthesisUtterance(String(text));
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
      // Voice output is optional.
      currentUtterance = null;
      setReading(false);
    }
  }

  // ---- chat -------------------------------------------------------------------------
  // The answered turns of this page's conversation, sent with each question so that follow-ups make sense.
  var turns = [];

  async function ask(question, viaVoice) {
    if (busy) return;
    var text = String(question || "").trim();
    if (text === "") return;
    addMessage("you", text);
    showAnswer({ status: "thinking", question: text });
    setBusy(true);
    var failure = null;
    var reply = null;
    try {
      var res = await fetch("/api/chat" + zoneQuery(), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: text, history: turns }),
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
    if (reply.model === "answered") turns = turns.concat([{ question: text, answer: parts.text }]).slice(-8);
    addMessage("bot", parts.text, parts.note);
    showAnswer({ status: "answered", question: text, text: parts.text, note: parts.note });
    // A spoken question gets a spoken reply; a typed one is answered on screen only.
    if (viaVoice && typeof reply.speech === "string") speak(reply.speech);
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    ask(input.value, false);
  });

  // ---- microphone ----------------------------------------------------------------------
  function setMicState() {
    micButton.setAttribute("aria-pressed", listening ? "true" : "false");
    // Only the words change; the icon beside them stays.
    var micLabel = listening ? "Listening, tap to stop" : "Microphone";
    $("mic-text").textContent = micLabel;
    micButton.setAttribute("title", micLabel);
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

  // ---- status ----------------------------------------------------------------
  var lastStatus = null;

  function showStatus() {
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
      modelNote.textContent = "Status is not available: the server did not answer, so it is not known whether model answers are on.";
    }
  }

  // ---- theme: light or dark, remembered under one key ----
  var themeButton = $("theme");
  var root = document.documentElement;

  function systemTheme() {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function applyTheme(theme) {
    root.dataset.theme = theme;
    var next = nextTheme(theme);
    $("theme-text").textContent = next === "dark" ? "Dark" : "Light";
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
    // A hash that already names this tab ("#reports/<id>") is left alone.
    if (writeHash && tabFromHash(location.hash) !== selected) location.hash = "#" + selected;
    if (selected === "reports") syncReports();
  }

  Array.prototype.forEach.call(tabButtons, function (button) {
    button.addEventListener("click", function () { selectTab(button.dataset.tab, true); });
  });
  window.addEventListener("hashchange", function () { selectTab(tabFromHash(location.hash), false); });

  // ---- reports: the list, and the night shown beside it (desktop) or instead of it (phone) ----
  var reportsGrid = $("reports-grid");
  var listBox = $("reports-list");
  var detailBox = $("reports-detail");
  var detailCol = $("reports-detail-col");
  var reportsList = null;
  var loadingList = false;
  var shownId = "";
  var detailToken = 0;
  var wide = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 900px)") : null;

  function stateNodes(text, action) {
    var nodes = [make(document, "p", "state-line", text)];
    if (action) {
      var again = makeButton(document, "", "Try again");
      again.dataset.action = action;
      nodes.push(again);
    }
    return nodes;
  }

  function showDetailState(text, action) {
    var nodes = stateNodes(text, action);
    detailBox.replaceChildren.apply(detailBox, nodes);
  }

  function showListState(text, action) {
    var nodes = stateNodes(text, action);
    listBox.replaceChildren.apply(listBox, nodes);
  }

  async function loadDetail(id) {
    detailToken += 1;
    var mine = detailToken;
    shownId = id;
    showDetailState("Loading the reports.", null);
    var failure = null;
    var missing = false;
    var data = null;
    try {
      var res = await fetch("/api/reports/" + encodeURIComponent(id), { credentials: "same-origin" });
      if (res.ok) data = await res.json();
      else if (res.status === 404) missing = true;
      else failure = httpErrorMessage(res.status);
    } catch (error) {
      failure = httpErrorMessage(0);
    }
    if (mine !== detailToken) return;
    if (missing) {
      showDetailState("That night is not in the log.", null);
      return;
    }
    if (failure === null && (!isPlain(data) || !isPlain(data.verdict) || !isPlain(data.chain))) failure = httpErrorMessage(503);
    if (failure !== null) {
      showDetailState(failure, "retry-detail");
      return;
    }
    renderReportDetail(document, detailBox, detailView(data));
    detailCol.scrollTop = 0;
  }

  // The night to show: the one in the hash; with none, the newest on the desktop and nothing on the phone.
  function wantedId() {
    var id = reportFromHash(location.hash);
    if (id !== "" || !wide || !wide.matches || reportsList === null) return id;
    var newest = Array.isArray(reportsList.nights) ? reportsList.nights[0] : undefined;
    return isPlain(newest) ? String(newest.id) : "";
  }

  function syncReports() {
    if (selected !== "reports") return;
    if (reportsList === null) {
      if (!loadingList) loadReports();
      return;
    }
    var id = wantedId();
    reportsGrid.dataset.mode = reportFromHash(location.hash) !== "" ? "detail" : "list";
    renderReportList(document, listBox, reportListView(reportsList, id));
    if (id === "") {
      detailToken += 1;
      shownId = "";
      detailBox.replaceChildren();
      return;
    }
    if (id !== shownId) loadDetail(id);
    if (reportFromHash(location.hash) !== "") window.scrollTo(0, 0);
  }

  async function loadReports() {
    loadingList = true;
    showListState("Loading the reports.", null);
    var failure = null;
    var data = null;
    try {
      var res = await fetch("/api/reports", { credentials: "same-origin" });
      if (res.ok) data = await res.json();
      else failure = httpErrorMessage(res.status);
    } catch (error) {
      failure = httpErrorMessage(0);
    }
    if (failure === null && (!isPlain(data) || !Array.isArray(data.nights))) failure = httpErrorMessage(503);
    loadingList = false;
    if (failure !== null) {
      showListState(failure, "retry-list");
      return;
    }
    reportsList = data;
    shownId = "";
    syncReports();
  }

  document.getElementById("view-reports").addEventListener("click", function (event) {
    var target = event.target && event.target.closest ? event.target.closest("button") : null;
    if (!target) return;
    if (target.id === "reports-back") location.hash = "#reports";
    else if (target.dataset.action === "retry-list") loadReports();
    else if (target.dataset.action === "retry-detail") loadDetail(shownId);
  });
  if (wide && typeof wide.addEventListener === "function") wide.addEventListener("change", syncReports);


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
    speak(briefingSpeech(lastBriefing));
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

  // The chat is told the same times as the card shows.
  function zoneQuery() {
    var zone = zoneName();
    return pageQuery(zone, location.search);
  }

  function zoneName() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (error) {
      return "";
    }
  }

  // { data } or { failure }. Without `whole` the server answers at once and names what it is still reading.
  async function getBriefing(whole) {
    var zone = zoneQuery();
    var data = null;
    try {
      var res = await fetch("/api/briefing" + zone + (whole ? "" : (zone === "" ? "?" : "&") + "wait=0"), { credentials: "same-origin" });
      if (!res.ok) return { failure: httpErrorMessage(res.status) };
      data = await res.json();
    } catch (error) {
      return { failure: httpErrorMessage(0) };
    }
    return isPlain(data) && isPlain(data.verdict) ? { data: data } : { failure: httpErrorMessage(503) };
  }

  function drawBriefing(data, kept) {
    lastBriefing = data;
    dateLine.textContent = formatDay(data.generatedAt);
    renderBriefing(document, briefingBody, briefingView(data), kept);
    syncListen();
  }

  // The mail and calendar, put in their places. The other sections stay the same nodes, and a reader who has
  // scrolled down to them keeps their place when rows appear above.
  function drawLate(data, late) {
    var kept = {};
    ["yesterday", "overnight"].forEach(function (id) {
      if (id === "yesterday" && late.indexOf("repo") !== -1) return;
      var node = briefingBody.querySelector('[data-id="' + id + '"]');
      if (node !== null) kept[id] = node;
    });
    var anchor = kept.yesterday || kept.overnight;
    var before = anchor ? anchor.getBoundingClientRect().top : 0;
    drawBriefing(data, kept);
    if (!anchor || before > 100) return;
    var column = briefingBody.closest(".briefing-col");
    var scroller = getComputedStyle(column).overflowY === "auto" ? column : document.scrollingElement;
    scroller.scrollTop += anchor.getBoundingClientRect().top - before;
  }

  async function loadBriefing() {
    if (loadingBriefing) return;
    loadingBriefing = true;
    lastLoadAt = Date.now();
    showState("Loading the briefing.", false);
    var first = await getBriefing(false);
    if (first.failure !== undefined) {
      loadingBriefing = false;
      showState(first.failure, true);
      return;
    }
    drawBriefing(first.data);
    loadReading();
    var late = Array.isArray(first.data.pending) ? first.data.pending : [];
    if (late[0] !== undefined) {
      var whole = await getBriefing(true);
      if (whole.failure === undefined) drawLate(whole.data, late);
      else {
        // What is on the page stays; what never came says so.
        var failed = late.map(function (kind) { return { kind: kind, status: "failed", reason: "the page got no answer" }; });
        drawLate(Object.assign({}, first.data, { pending: [], unavailable: failed.concat(first.data.unavailable) }), late);
      }
      if (late.indexOf("repo") !== -1) loadReading();
    }
    loadingBriefing = false;
  }

  // After the commits are on the page, never before: a slow or missing model leaves them as they are.
  async function loadReading() {
    var box = briefingBody.querySelector('[data-region="reading"]');
    if (box === null) return;
    var result = {};
    try {
      var res = await fetch("/api/reading" + zoneQuery(), { credentials: "same-origin" });
      if (res.ok) result = await res.json();
    } catch (error) {
      result = {};
    }
    drawReading(document, box, result);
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
  setMicState();
  render();
  loadStatus();
  loadBriefing();
})();
