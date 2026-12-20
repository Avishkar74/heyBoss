// A model answer on top of the rules-only ones, for questions no topic matches. It only produces text:
// nothing here reads or writes files, runs commands or touches state, and the injected fetch is its only
// network access. The model sees the report text and the question, nothing else. Its reply is checked
// mechanically against the report before anyone reads it. The key goes in a header and is never logged.
// No model name is built in: it is the operator's, or the first suitable one in the API's own list.
import { redactText } from "../harness/redact.mjs";

export const MAX_REPLY = 400;
export const TIMEOUT_MS = 30_000;
const API = "https://generativelanguage.googleapis.com/v1beta/models";
const LIST_PAGES = 3;
// A listed name holding one of these is not a plain text model.
const NOT_TEXT_MODEL = ["tts", "image", "transcribe", "live", "robotics", "computer", "omni", "nano", "lyria", "customtools", "embedding"];

export const SYSTEM = [
  "You answer questions about one night-run report.",
  "State only facts that appear in the REPORT.",
  "Every number, file name and commit must be copied from the report. Write numbers as digits.",
  "If the report does not cover the question, say so in one sentence and say what the report does cover.",
  "No outside knowledge, no inference about the project, no guessing, no advice, no praise.",
  "If nothing was kept, say that plainly and briefly; never describe a night with nothing kept as successful or progress.",
  "Plain text, at most 3 short sentences.",
].join("\n");

// One pair of surrounding quotes is stripped, as a quoted .env value would be.
function unquoted(value) {
  const text = String(value ?? "").trim();
  const quoted = text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0];
  return quoted ? text.slice(1, -1).trim() : text;
}

const modelKey = (env) => unquoted(env?.NIGHTSHIFT_GEMINI_API_KEY) || unquoted(env?.GEMINI_API_KEY);

/** Whether askModel has a key to send. Says nothing else about it. */
export const modelKeyPresent = (env) => modelKey(env) !== "";

class TimedOut extends Error {}

// Runs work(signal) for at most ms, or until `outer` aborts. The race holds even when work ignores the
// signal and never settles; whatever it produces afterwards is dropped. The timer is always cleared.
async function within(ms, work, outer) {
  const controller = new AbortController();
  let expire;
  const late = new Promise((_resolve, reject) => {
    expire = () => {
      // Rejected before the abort, so the race reports the timeout and not the aborted fetch.
      reject(new TimedOut());
      controller.abort();
    };
  });
  const timer = setTimeout(expire, ms);
  outer?.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([work(controller.signal), late]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", expire);
  }
}

const isOk = (response) => response.status >= 200 && response.status < 300;

function textModel(entry) {
  if (!entry?.supportedGenerationMethods?.includes?.("generateContent")) return null;
  const name = String(entry.name ?? "").replace(/^models\//, "");
  const lower = name.toLowerCase();
  return lower.includes("flash") && !NOT_TEXT_MODEL.some((word) => lower.includes(word)) ? name : null;
}

async function listedModel(key, fetch, signal) {
  const unavailable = { status: "failed", reason: "model list unavailable" };
  let pageToken = "";
  for (let page = 0; page < LIST_PAGES; page += 1) {
    signal.throwIfAborted();
    const next = pageToken === "" ? "" : `&pageToken=${encodeURIComponent(pageToken)}`;
    const response = await fetch(`${API}?pageSize=200${next}`, { method: "GET", headers: { "x-goog-api-key": key }, signal });
    if (!isOk(response)) return unavailable;
    const body = await response.json();
    for (const entry of Array.isArray(body?.models) ? body.models : []) {
      const model = textModel(entry);
      if (model !== null) return { status: "ok", model };
    }
    pageToken = typeof body?.nextPageToken === "string" ? body.nextPageToken : "";
    if (pageToken === "") break;
  }
  return { status: "failed", reason: "no flash model listed" };
}

// The name chosen from the list, per fetch function: a process has one, so it lists once.
// A failure is not kept, so the next question tries again.
const chosen = new WeakMap();

/** { status: "ok", model } or { status: "failed", reason }. Never throws. */
export async function pickModel({ key, fetch = globalThis.fetch, env = process.env, timeoutMs = TIMEOUT_MS, signal }) {
  const override = String(env.NIGHTSHIFT_GEMINI_MODEL ?? "").trim() || String(env.GEMINI_MODEL ?? "").trim();
  if (override !== "") return { status: "ok", model: override };
  if (chosen.has(fetch)) return { status: "ok", model: chosen.get(fetch) };
  try {
    const picked = await within(timeoutMs, (own) => listedModel(key, fetch, own), signal);
    if (picked.status === "ok") chosen.set(fetch, picked.model);
    return picked;
  } catch (error) {
    // The error is not passed on: its message may hold the key or the response.
    return { status: "failed", reason: error instanceof TimedOut ? "timeout" : "model list unavailable" };
  }
}

/**
 * { status: "absent" }, { status: "failed", reason } or { status: "ok", text }, the last two with the
 * `model` name once one was chosen. The whole call, and each request in it, ends within timeoutMs.
 * Never throws.
 */
export async function askModel({
  question,
  reportText,
  env = process.env,
  fetch = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
  pickModel: pick = pickModel,
}) {
  const key = modelKey(env);
  if (key === "") return { status: "absent" };
  let model;
  const named = () => (model === undefined ? {} : { model });
  const failed = (reason) => ({ status: "failed", reason: redactText(reason, { env }), ...named() });

  async function generate(whole) {
    const picked = await pick({ key, fetch, env, timeoutMs, signal: whole });
    if (picked.status !== "ok") return failed(picked.reason);
    model = picked.model;
    // A name that arrives after the timeout must not start a request.
    whole.throwIfAborted();
    const request = async (signal) => {
      const response = await fetch(`${API}/${encodeURIComponent(picked.model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: "user", parts: [{ text: `REPORT:\n${reportText}\n\nQUESTION:\n${question}` }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 300 },
        }),
        signal,
      });
      return isOk(response) ? { body: await response.json() } : null;
    };
    const answer = await within(timeoutMs, request, whole);
    if (answer === null) return failed("http error");
    const candidate = answer.body?.candidates?.[0];
    const text = candidate?.content?.parts?.[0]?.text;
    // A reply cut off part way could end inside a number or a name.
    const cutOff = candidate?.finishReason !== undefined && candidate.finishReason !== "STOP";
    if (typeof text !== "string" || text.trim() === "" || cutOff) return failed("unusable body");
    return { status: "ok", text: text.trim(), ...named() };
  }

  try {
    return await within(timeoutMs, generate);
  } catch (error) {
    // The error is not passed on: its message may hold the key or the response.
    if (error instanceof TimedOut) return failed("timeout");
    return failed(error instanceof SyntaxError ? "unusable body" : "request failed");
  }
}

const NOT_PLAIN = /[^\n\x20-\x7e]/;
const HEX_RUN = /[0-9a-f]{7,}/gi;
const DIGIT_RUN = /\d+(?:\.\d+)?/g;
// A dot followed by a letter, or a slash.
const NAME_MARK = /\.[a-z]|[/\\]/i;
const PRAISE =
  /\b(?:success|successful|successfully|achieved|accomplished|great|good\s+progress|improved|working\s+well|went\s+well|went\s+smoothly)\b/i;
// No leading dot here: it belongs to names such as .env.
const BEFORE = new Set(["(", "[", "{", "<", '"', "'", "`", "*"]);
const AFTER = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", ">", '"', "'", "`", "*"]);

function bare(token) {
  let start = 0;
  let end = token.length;
  while (start < end && BEFORE.has(token[start])) start += 1;
  while (end > start && AFTER.has(token[end - 1])) end -= 1;
  return token.slice(start, end);
}

/** { ok: true } when everything checkable in the reply is in the report, else { ok: false, reason }. */
export function checkGrounding(reply, reportText) {
  const text = String(reply ?? "");
  const report = String(reportText ?? "");
  const no = (reason) => ({ ok: false, reason });
  if (text.length > MAX_REPLY) return no("length");
  if (NOT_PLAIN.test(text)) return no("tone");
  const lower = report.toLowerCase();
  if ((text.match(HEX_RUN) ?? []).some((run) => !lower.includes(run.toLowerCase()))) return no("commit");
  const names = text.split(/\s+/).map(bare).filter((token) => NAME_MARK.test(token));
  if (names.some((name) => !report.includes(name))) return no("name");
  const numbers = new Set(report.match(DIGIT_RUN) ?? []);
  if ((text.match(DIGIT_RUN) ?? []).some((run) => !numbers.has(run))) return no("number");
  const nothingKept = report.includes("accepted 0") || report.startsWith("Nothing was kept");
  if (nothingKept && PRAISE.test(text)) return no("tone");
  return { ok: true };
}
