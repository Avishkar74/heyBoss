// Discord notifier: POST /channels/<id>/messages per message, as a bot. The token is sent only in
// the Authorization header. A rate limit is reported with its retry_after and not retried.
import { renderPlainText } from "../morning.mjs";
import { ENV, isSet } from "../notify.mjs";
import { sendAll } from "./http.mjs";
import { splitMessage } from "./telegram.mjs";

export const DISCORD_API = "https://discord.com/api/v10";
export const DISCORD_USER_AGENT = "DiscordBot (nightshift, 1)";
export const DISCORD_MAX_MESSAGE = 1900;

function interpret(status, body) {
  const accepted = status === 200 || status === 201;
  if (accepted && typeof body.id === "string") return { ok: true, id: body.id };
  let error = typeof body.message === "string" ? body.message : `responded with status ${status}`;
  if (accepted) error = "the response carried no message id";
  return { ok: false, failure: { error, code: body.code, retry_after: status === 429 ? body.retry_after : undefined } };
}

export function discord({ channelId = null } = {}) {
  const channel = isSet(channelId) ? String(channelId).trim() : null;
  return {
    name: "discord",
    text: (report) => renderPlainText(report),
    check(env) {
      const missing = [];
      if (!isSet(env?.[ENV.DISCORD_TOKEN])) missing.push(ENV.DISCORD_TOKEN);
      if (channel === null) missing.push(ENV.DISCORD_CHANNEL_ID);
      return { ok: missing.length === 0, missing };
    },
    payload(report) {
      return splitMessage(renderPlainText(report), DISCORD_MAX_MESSAGE).map((content) => ({
        method: "POST",
        path: `/channels/${encodeURIComponent(channel ?? "")}/messages`,
        headers: { "content-type": "application/json", "user-agent": DISCORD_USER_AGENT },
        body: { content },
      }));
    },
    async send(payload, { fetch = globalThis.fetch, env = process.env } = {}) {
      const { ok, missing } = this.check(env);
      if (!ok) throw new Error(`discord is not configured: missing ${missing.join(", ")}`);
      const token = env[ENV.DISCORD_TOKEN];
      return sendAll(payload, {
        label: "discord",
        fetch,
        env,
        token,
        url: (request) => `${DISCORD_API}${request.path}`,
        headers: (request, secret) => ({ ...request.headers, authorization: `Bot ${secret}` }),
        interpret,
      });
    },
  };
}
