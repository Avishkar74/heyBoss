// The inbound Telegram assistant: long-polls the bot and answers the operator's follow-up questions
// about the last report. Only a private chat with the configured chat id is answered. The token is
// put in the URL at call time and is redacted from every message that leaves this module. The journal
// holds ids, topics and statuses, never message text or names.
// A question no topic matches may go to a model (model-answer.mjs), with the briefing as its only context.
// Environment: the Telegram token (required); NIGHTSHIFT_GEMINI_API_KEY or GEMINI_API_KEY (optional,
// without one the help list is sent) and NIGHTSHIFT_GEMINI_MODEL or GEMINI_MODEL (optional; without
// either, the model is picked from the API's list).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TELEGRAM_HOST, splitMessage } from "../report/adapters/telegram.mjs";
import { writeFileAtomic } from "../report/envfile.mjs";
import { renderPlainText, stripControls } from "../report/morning.mjs";
import { ENV, isSet, redact } from "../report/notify.mjs";
import { answerQuestion, topicOf } from "./answers.mjs";
import { askModel, checkGrounding } from "./model-answer.mjs";

export const POLL_SECONDS = 25;
// getUpdates returns at most this many, so a full batch means more may be waiting.
export const BATCH_LIMIT = 100;
const SEND_TIMEOUT_MS = 30_000;
const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export const HELP_TEXT = [
  "You can ask me about the last report:",
  "- what happened? (or hi, status, summary) for the whole briefing",
  "- what was rejected?",
  "- why was it rejected?",
  "- what needs a human?",
  "- what went wrong?",
  "- what changed?",
  "- is the integrity chain verified?",
  "/report sends the whole report. /help shows this list.",
].join("\n");
export const NOT_TEXT = "I only read text.";
export const NOT_FOLLOWED = "I did not follow that. ";

export class TelegramError extends Error {}
export class NetworkError extends Error {}

function readOffset(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw new Error(`could not read offset file ${file}: ${error?.code ?? "read error"}`);
  }
  let offset;
  try {
    offset = JSON.parse(text)?.offset;
  } catch {
    offset = undefined;
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`offset file ${file} does not hold an offset`);
  return offset;
}

function saveOffset(file, offset) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  writeFileAtomic(file, `${JSON.stringify({ offset })}\n`, { mode: 0o600, temp });
}

// Why a message is not acted on, or null when it is the operator's own private chat.
function refusal(message, chat) {
  if (!message) return "not_a_message";
  if (message.chat?.type !== "private") return "not_private_chat";
  if (String(message.chat.id) !== chat) return "wrong_chat";
  if (message.from?.id === undefined) return "missing_sender";
  if (String(message.from.id) !== chat) return "wrong_sender";
  return null;
}

export function createAssistant({
  env = process.env,
  chatId,
  buildReport,
  fetch = globalThis.fetch,
  journalFile,
  offsetFile,
  now = () => new Date().toISOString(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
  log = console.log,
  modelTimeoutMs,
}) {
  if (!isSet(env?.[ENV.TELEGRAM_TOKEN])) throw new Error(`${ENV.TELEGRAM_TOKEN} is not set`);
  if (!isSet(chatId)) throw new Error("the Telegram chat id is not set");
  const chat = String(chatId).trim();
  const token = () => String(env[ENV.TELEGRAM_TOKEN]).trim();
  const clean = (text) => stripControls(redact(text, [token(), env[ENV.TELEGRAM_TOKEN]])).replace(/\s+/g, " ");

  async function call(method, { query = "", body, signal, timeoutMs }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let status;
    let answer;
    try {
      const response = await fetch(`${TELEGRAM_HOST}/bot${token()}/${method}${query}`, {
        ...(body === undefined
          ? { method: "GET" }
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = response.status;
      try {
        answer = await response.json();
      } catch (error) {
        // A success whose body was cut off is a network fault; an error page keeps its status.
        if (status >= 200 && status < 300) throw error;
      }
    } catch (error) {
      // Only the message: the error's cause may hold the URL.
      throw new NetworkError(clean(`telegram ${method} could not be reached: ${error?.message ?? error}`));
    }
    if (status < 200 || status >= 300 || answer?.ok !== true) {
      const description = typeof answer?.description === "string" ? answer.description : "no description";
      const message = clean(`telegram ${method} failed with status ${status}: ${description}`);
      // A rate limit or a server fault passes by itself; run() waits and tries again.
      if (status !== 429 && (status < 500 || status > 599)) throw new TelegramError(message);
      const failure = new NetworkError(message);
      const wait = status === 429 ? answer?.parameters?.retry_after : undefined;
      if (Number.isInteger(wait) && wait >= 1 && wait <= 60) failure.retryAfterMs = wait * 1000;
      throw failure;
    }
    return answer.result;
  }

  function journal(entry) {
    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.appendFileSync(journalFile, `${JSON.stringify({ at: String(now()), ...entry })}\n`);
  }

  async function answerTo(message) {
    if (typeof message.text !== "string") return { topic: "non_text", text: NOT_TEXT };
    const text = message.text.trim();
    const command = text.split(/\s/, 1)[0].split("@", 1)[0].toLowerCase();
    if (command === "/start" || command === "/help") return { topic: "help", text: HELP_TEXT };
    const report = await buildReport();
    if (command === "/report") return { topic: "report", text: renderPlainText(report) };
    const topic = topicOf(text);
    if (topic === null) return modelAnswer(text, report);
    return { topic, text: answerQuestion(text, report) };
  }

  const modelsLogged = new Set();

  // The model's reply when it is grounded in the briefing, otherwise the help list.
  async function modelAnswer(question, report) {
    const reportText = renderPlainText(report);
    const answer = await askModel({ question, reportText, env, fetch, timeoutMs: modelTimeoutMs, log: (line) => log(clean(line)) });
    const help = { topic: "unknown", text: `${NOT_FOLLOWED}${HELP_TEXT}` };
    if (answer.status === "absent") return { ...help, model: "absent" };
    const named = answer.model === undefined ? {} : { modelName: clean(answer.model) };
    if (answer.tried?.length > 1) named.modelTried = answer.tried.map(clean);
    if (answer.status === "failed") {
      if (answer.tried) log(`assistant: model failed after ${answer.tried.length} attempts (${answer.reason})`);
      return { ...help, model: "failed", modelReason: answer.reason, ...named };
    }
    if (!modelsLogged.has(named.modelName)) {
      log(`assistant: model ${named.modelName}`);
      modelsLogged.add(named.modelName);
    }
    const grounding = checkGrounding(answer.text, reportText);
    if (!grounding.ok) return { ...help, model: "discarded", modelReason: grounding.reason, ...named };
    return { topic: "model", text: answer.text, model: "answered", ...named };
  }

  async function reply(updateId, message, signal) {
    const { text, ...outcome } = await answerTo(message);
    // outcome is the topic and, for a question the model was offered, what became of it.
    const entry = { updateId, messageId: message.message_id, ...outcome, outboundIds: [] };
    try {
      for (const chunk of splitMessage(stripControls(text))) {
        const sent = await call("sendMessage", {
          body: { chat_id: chat, text: chunk, disable_web_page_preview: true, reply_to_message_id: message.message_id },
          signal,
          timeoutMs: SEND_TIMEOUT_MS,
        });
        entry.outboundIds.push(sent?.message_id ?? null);
      }
    } catch (error) {
      journal({ ...entry, status: "failed" });
      throw error;
    }
    journal({ ...entry, status: "replied" });
  }

  // One getUpdates call and everything it returns. The offset moves past an update only once it was
  // answered or deliberately ignored; a failure throws and leaves it to be fetched again.
  async function pollOnce({ signal, waitSeconds = POLL_SECONDS } = {}) {
    const query = new URLSearchParams({
      timeout: String(waitSeconds),
      allowed_updates: JSON.stringify(["message"]),
      offset: String(readOffset(offsetFile)),
    });
    const updates = await call("getUpdates", { query: `?${query}`, signal, timeoutMs: (waitSeconds + 15) * 1000 });
    const summary = { received: 0, replied: 0, ignored: 0 };
    for (const update of Array.isArray(updates) ? updates : []) {
      if (signal?.aborted) break;
      if (!Number.isSafeInteger(update?.update_id)) continue;
      summary.received += 1;
      const reason = refusal(update.message, chat);
      if (reason === null) {
        await reply(update.update_id, update.message, signal);
        summary.replied += 1;
      } else {
        journal({ updateId: update.update_id, status: "ignored", reason });
        summary.ignored += 1;
      }
      saveOffset(offsetFile, update.update_id + 1);
    }
    return summary;
  }

  // Polls until the signal aborts. A network fault, a 429 or a 5xx is retried with a growing pause;
  // anything else, a Telegram error above all, is thrown and ends the loop.
  async function run({ signal } = {}) {
    let backoff = FIRST_BACKOFF_MS;
    while (!signal?.aborted) {
      try {
        await pollOnce({ signal });
        backoff = FIRST_BACKOFF_MS;
      } catch (error) {
        if (signal?.aborted) return;
        if (!(error instanceof NetworkError)) throw error;
        const pause = Math.max(backoff, error.retryAfterMs ?? 0);
        log(`assistant: ${error.message}; retrying in ${pause / 1000}s`);
        try {
          await sleep(pause, signal);
        } catch (failure) {
          if (signal?.aborted) return;
          throw failure;
        }
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
  }

  return { pollOnce, run };
}
