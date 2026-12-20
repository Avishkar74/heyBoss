// A model answer on top of the rules-only ones, for questions no topic matches. It only produces text:
// nothing here reads or writes files, runs commands or touches state, and the injected fetch is its only
// network access. The model sees the report text and the question, nothing else. Its reply is checked
// mechanically against the report before anyone reads it. The key goes in a header and is never logged.
import { redactText } from "../harness/redact.mjs";

export const DEFAULT_MODEL = "gemini-2.5-flash";
export const MAX_REPLY = 400;
const TIMEOUT_MS = 15_000;
const API = "https://generativelanguage.googleapis.com/v1beta/models";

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

/** { status: "absent" }, { status: "failed", reason } or { status: "ok", text }. Never throws. */
export async function askModel({ question, reportText, env = process.env, fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS }) {
  const failed = (reason) => ({ status: "failed", reason: redactText(reason, { env }) });
  const key = modelKey(env);
  if (key === "") return { status: "absent" };
  const signal = AbortSignal.timeout(timeoutMs);
  let body;
  try {
    const model = String(env.NIGHTSHIFT_GEMINI_MODEL ?? "").trim() || String(env.GEMINI_MODEL ?? "").trim() || DEFAULT_MODEL;
    const response = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: `REPORT:\n${reportText}\n\nQUESTION:\n${question}` }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 300 },
      }),
      signal,
    });
    if (response.status < 200 || response.status >= 300) return failed("http error");
    body = await response.json();
  } catch (error) {
    // The error is not passed on: its message may hold the key or the response.
    if (signal.aborted) return failed("timeout");
    return failed(error instanceof SyntaxError ? "unusable body" : "request failed");
  }
  const candidate = body?.candidates?.[0];
  const text = candidate?.content?.parts?.[0]?.text;
  // A reply cut off part way could end inside a number or a name.
  const cutOff = candidate?.finishReason !== undefined && candidate.finishReason !== "STOP";
  if (typeof text !== "string" || text.trim() === "" || cutOff) return failed("unusable body");
  return { status: "ok", text: text.trim() };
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
