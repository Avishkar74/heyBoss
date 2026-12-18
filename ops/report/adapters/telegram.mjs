// Telegram notifier: POST https://api.telegram.org/bot<TOKEN>/sendMessage per message.
// The token lives only in the env passed to check/send and is substituted into the URL at send
// time; the payload carries the literal placeholder "<token>".
//
// Injection is unlikely because the report text is built by code from the run record (decisions,
// reasons, ids, counts) and not from free text someone sends us. The second defence is the send itself:
// no parse_mode, so Markdown or HTML-looking text is shown literally and cannot create formatting or
// hidden links, link previews are off, and control and bidi-override characters are removed first.
import { renderPlainText, stripControls } from "../morning.mjs";
import { ENV, isSet } from "../notify.mjs";
import { sendAll } from "./http.mjs";

export const TELEGRAM_HOST = "https://api.telegram.org";
export const TOKEN_PLACEHOLDER = "<token>";
export const MESSAGE_PATH = `/bot${TOKEN_PLACEHOLDER}/sendMessage`;
export const MAX_MESSAGE = 4000;

// Splits text on line boundaries into chunks of at most max characters. A single line longer
// than max is cut into max-sized pieces.
export function splitMessage(text, max = MAX_MESSAGE) {
  const lines = String(text ?? "").trimEnd().split(/\r?\n/);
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

function interpret(status, body) {
  if (status >= 200 && status < 300) return { ok: true, id: body.result?.message_id };
  const error = typeof body.description === "string" ? body.description : `responded with status ${status}`;
  return { ok: false, failure: { error, error_code: body.error_code } };
}

export function telegram({ chatId = null } = {}) {
  const chat = isSet(chatId) ? String(chatId).trim() : null;
  const textOf = (report) => stripControls(renderPlainText(report));
  return {
    name: "telegram",
    text: textOf,
    check(env) {
      const missing = [];
      if (!isSet(env?.[ENV.TELEGRAM_TOKEN])) missing.push(ENV.TELEGRAM_TOKEN);
      if (chat === null) missing.push(ENV.TELEGRAM_CHAT_ID);
      return { ok: missing.length === 0, missing };
    },
    payload(report) {
      return splitMessage(textOf(report)).map((text) => ({
        method: "POST",
        path: MESSAGE_PATH,
        headers: { "content-type": "application/json" },
        body: { chat_id: chat, text, disable_web_page_preview: true },
      }));
    },
    async send(payload, { fetch = globalThis.fetch, env = process.env } = {}) {
      const token = env?.[ENV.TELEGRAM_TOKEN];
      if (!isSet(token)) throw new Error(`${ENV.TELEGRAM_TOKEN} is not set`);
      return sendAll(payload, {
        label: "telegram",
        fetch,
        env,
        token,
        url: (request, secret) => `${TELEGRAM_HOST}${String(request.path).replace(TOKEN_PLACEHOLDER, secret)}`,
        headers: (request) => request.headers,
        interpret,
      });
    },
  };
}
