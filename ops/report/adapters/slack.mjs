// Slack notifier: POST chat.postMessage per message. The token is sent only in the Authorization
// header. Slack answers HTTP 200 even on failure, so only `ok: true` in the body is a success.
import { renderPlainText } from "../morning.mjs";
import { ENV, isSet } from "../notify.mjs";
import { sendAll } from "./http.mjs";
import { splitMessage } from "./telegram.mjs";

export const SLACK_URL = "https://slack.com/api/chat.postMessage";
export const SLACK_MAX_MESSAGE = 3500;

function interpret(status, body) {
  if (status >= 200 && status < 300 && body.ok === true) return { ok: true, id: body.ts, extra: { channel: body.channel } };
  const error = typeof body.error === "string" ? body.error : `responded with status ${status}`;
  return { ok: false, failure: { error, needed: body.needed, provided: body.provided } };
}

export function slack({ channelId = null } = {}) {
  const channel = isSet(channelId) ? String(channelId).trim() : null;
  return {
    name: "slack",
    text: (report) => renderPlainText(report),
    check(env) {
      const missing = [];
      if (!isSet(env?.[ENV.SLACK_TOKEN])) missing.push(ENV.SLACK_TOKEN);
      if (channel === null) missing.push(ENV.SLACK_CHANNEL_ID);
      return { ok: missing.length === 0, missing };
    },
    payload(report) {
      return splitMessage(renderPlainText(report), SLACK_MAX_MESSAGE).map((text) => ({
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { channel, text },
      }));
    },
    async send(payload, { fetch = globalThis.fetch, env = process.env } = {}) {
      const { ok, missing } = this.check(env);
      if (!ok) throw new Error(`slack is not configured: missing ${missing.join(", ")}`);
      const token = env[ENV.SLACK_TOKEN];
      return sendAll(payload, {
        label: "slack",
        fetch,
        env,
        token,
        url: () => SLACK_URL,
        headers: (request, secret) => ({ ...request.headers, authorization: `Bearer ${secret}` }),
        interpret,
      });
    },
  };
}
