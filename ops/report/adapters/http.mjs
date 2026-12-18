// What the chat adapters share: post each message in order, stop at the first failure, never retry.
// Failures are returned, not thrown, so the ids of the messages already sent are not lost.
import { redact } from "../notify.mjs";
import { redactText } from "../../harness/redact.mjs";

async function readBody(response) {
  try {
    const body = await response.json();
    return body !== null && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

// interpret(status, body) returns { ok: true, id?, extra? } or { ok: false, failure }.
export async function sendAll(payload, { label, fetch, env, token, url, headers, interpret }) {
  const secret = String(token).trim();
  const clean = (value) => (typeof value === "string" ? redactText(redact(value, [secret, token]), { env }) : value);
  const cleanAll = (fields) =>
    Object.fromEntries(
      Object.entries(fields ?? {})
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => [key, clean(value)]),
    );
  const requests = Array.isArray(payload) ? payload : [payload];
  const ids = [];
  let status = null;
  let extra = {};
  const result = (ok, fields) => ({ ok, status, ...fields, ...(ids.length > 0 ? { id: ids[0] } : {}), ids });

  for (const [index, request] of requests.entries()) {
    let response;
    try {
      response = await fetch(url(request, secret), {
        method: request.method,
        headers: headers(request, secret),
        body: JSON.stringify(request.body),
      });
    } catch (error) {
      // Only the message: the error's cause may hold the URL or the headers.
      status = null;
      return result(false, { error: clean(`${label} message ${index + 1}/${requests.length} failed: ${error?.message ?? error}`) });
    }
    status = response?.status ?? null;
    const outcome = interpret(status, await readBody(response));
    if (!outcome.ok) return result(false, cleanAll(outcome.failure));
    if (outcome.id !== undefined && outcome.id !== null) ids.push(clean(String(outcome.id)));
    extra = { ...extra, ...cleanAll(outcome.extra) };
  }
  return result(true, { ...extra, messages: requests.length });
}
