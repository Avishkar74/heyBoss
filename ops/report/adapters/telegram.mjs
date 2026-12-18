// Telegram notifier: POST https://api.telegram.org/bot<TOKEN>/sendMessage per message.
// The token lives only in the env passed to check/send and is substituted into the URL at send
// time; the payload carries the literal placeholder "<token>".
import { renderPlainText } from "../morning.mjs";
import { ENV, isSet, redact } from "../notify.mjs";

export const TELEGRAM_HOST = "https://api.telegram.org";
export const TOKEN_PLACEHOLDER = "<token>";
export const MESSAGE_PATH = `/bot${TOKEN_PLACEHOLDER}/sendMessage`;
export const MAX_MESSAGE = 4000;

// Splits text on line boundaries into chunks of at most max characters. A single line longer
// than max is cut into max-sized pieces.
export function splitMessage(text, max = MAX_MESSAGE) {
  const lines = String(text ?? "").replace(/\s+$/, "").split(/\r?\n/);
  const chunks = [];
  let current = null;
  const flush = () => {
    if (current !== null) chunks.push(current);
    current = null;
  };
  for (let line of lines) {
    while (line.length > max) {
      flush();
      chunks.push(line.slice(0, max));
      line = line.slice(max);
    }
    if (current === null) current = line;
    else if (current.length + 1 + line.length <= max) current = `${current}\n${line}`;
    else {
      flush();
      current = line;
    }
  }
  flush();
  return chunks.filter((chunk) => chunk.trim() !== "");
}

export function telegram({ chatId = null } = {}) {
  const chat = isSet(chatId) ? String(chatId).trim() : null;
  return {
    name: "telegram",
    text: (report) => renderPlainText(report),
    check(env) {
      const missing = [];
      if (!isSet(env?.[ENV.TELEGRAM_TOKEN])) missing.push(ENV.TELEGRAM_TOKEN);
      if (chat === null) missing.push(ENV.TELEGRAM_CHAT_ID);
      return { ok: missing.length === 0, missing };
    },
    payload(report) {
      return splitMessage(renderPlainText(report)).map((text) => ({
        method: "POST",
        path: MESSAGE_PATH,
        headers: { "content-type": "application/json" },
        body: { chat_id: chat, text, disable_web_page_preview: true },
      }));
    },
    async send(payload, { fetch = globalThis.fetch, env = process.env } = {}) {
      const token = env?.[ENV.TELEGRAM_TOKEN];
      if (!isSet(token)) throw new Error(`${ENV.TELEGRAM_TOKEN} is not set`);
      const secret = String(token).trim();
      const requests = Array.isArray(payload) ? payload : [payload];
      let status = 200;
      for (const [index, request] of requests.entries()) {
        const url = `${TELEGRAM_HOST}${String(request.path).replace(TOKEN_PLACEHOLDER, secret)}`;
        let response;
        try {
          response = await fetch(url, { method: request.method, headers: request.headers, body: JSON.stringify(request.body) });
        } catch (error) {
          // A new error without the original as cause: the cause may hold the URL.
          throw new Error(redact(`telegram message ${index + 1}/${requests.length} failed: ${error?.message ?? error}`, [secret, token]));
        }
        status = response?.status;
        if (!(status >= 200 && status < 300)) {
          throw new Error(redact(`telegram message ${index + 1}/${requests.length}: responded with status ${status}`, [secret, token]));
        }
      }
      return { status, messages: requests.length };
    },
  };
}
