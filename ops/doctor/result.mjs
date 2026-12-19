// What every doctor check shares: the four results, redacted ASCII text and one bounded HTTP helper.
import { redactText } from "../harness/redact.mjs";
import { secretsIn } from "../report/notify.mjs";

export const STATUSES = Object.freeze(["ok", "fail", "unchecked", "off"]);
export const HTTP_TIMEOUT_MS = 20_000;

export const ok = (detail) => ({ status: "ok", detail, fix: null });
export const fail = (detail, fix) => ({ status: "fail", detail, fix });
export const unchecked = (detail, how) => ({ status: "unchecked", detail, fix: how });
export const off = (enable) => ({ status: "off", detail: "not configured (optional)", fix: enable });

export const offline = () => unchecked("offline", "run `node ops/cli.mjs doctor` without --offline");

export const isText = (value) => typeof value === "string" && value.trim() !== "";

/** Redacted, single-line, printable ASCII. Redaction comes first, so a later cut cannot split a secret. */
export function clean(ctx, text) {
  const extra = [...secretsIn(ctx.env), ...ctx.secrets].map(String);
  return redactText(String(text ?? ""), { env: ctx.env, extra })
    .replace(/\u001B\[[\d;]*[A-Za-z]/g, "")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/[^\u0020-\u007E]/g, "?")
    .trim();
}

const LETTER = /[a-z]/i;

// One whitespace-free word: everything from the first `scheme://rest` on becomes <url>.
function withoutUrl(word) {
  for (let at = word.indexOf("://"); at !== -1; at = word.indexOf("://", at + 1)) {
    let start = at;
    while (start > 0 && LETTER.test(word[start - 1])) start -= 1;
    if (start < at && at + 3 < word.length) return `${word.slice(0, start)}<url>`;
  }
  return word;
}

export const withoutUrls = (text) => text.split(/(\s)/).map(withoutUrl).join("");

/** A transport error's text, redacted and without any URL (a Telegram URL holds the token). */
export const reasonOf = (ctx, error) => clean(ctx, withoutUrls(String(error?.message ?? error))).slice(0, 200);

// The status says nothing about the thing being checked: the service was busy or broken.
export const isTransient = (status) => status === 429 || status >= 500;

/** { status, body, headers } of one request, or { error } when no answer arrived. Never throws. */
export async function http(ctx, url, init = {}) {
  let response;
  try {
    response = await ctx.fetch(url, { method: "GET", ...init });
  } catch (error) {
    return { error: reasonOf(ctx, error) };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    // A body that is not JSON is treated as no body.
  }
  return { status: response.status, body };
}

/** The result for a request that could not be observed, or null when the service answered. */
export function unobserved(service, answer, how) {
  if (answer.error !== undefined) return unchecked(`could not reach ${service}: ${answer.error}`, how);
  if (isTransient(answer.status)) return unchecked(`${service} answered HTTP ${answer.status}`, how);
  return null;
}
