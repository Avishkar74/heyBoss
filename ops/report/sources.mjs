// Overnight context for the morning report: Gmail, Google Calendar, Slack and Discord.
// A source is { name, check(env, store, userId), fetchOvernight({ since, until, userId, env, store, fetch, now }) }
// and returns { source, status: "ok" | "skipped" | "failed", reason, items: [{ at, who, text, ref }] }.
// Items are other people's words: they are data only, never executed or interpreted, and every string
// in them is stripped of control characters and capped at MAX_TEXT characters.
// A source never throws, and one source's failure never stops another.
import { getAccessToken, OAuthError, PROVIDER as GOOGLE } from "./google-oauth.mjs";
import { ENV, isSet, loadReportConfig, redact, secretsIn } from "./notify.mjs";

export const MAX_TEXT = 280;
export const MAX_ITEMS = 50;
export const SOURCE_ORDER = Object.freeze(["gmail", "calendar", "slack", "discord"]);
export const GOOGLE_CONNECTION = "connection:google";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const SLACK_API = "https://slack.com/api/conversations.history";
const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_EPOCH = 1420070400000n;
// The most message ids the Gmail list is paged through to count what was not shown.
const GMAIL_COUNT_LIMIT = 1000;
// However old the window's start is, mail is never read further back than this from its end.
export const MAIL_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
// Messages are fetched one by one from Gmail; this many at a time, well inside its rate limit.
const GMAIL_AT_ONCE = 10;

// C0, DEL, C1 controls plus bidi embedding/override/isolate marks that can disguise text.
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Control characters become spaces, runs of whitespace collapse, and the result is at most max characters.
export function cleanText(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return "";
  const text = String(value).replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max - 1).join("")}…`;
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "function") return toMs(value());
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return Date.parse(value);
  return Number(value);
}

function isoOrNull(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function makeItem({ at = null, who = null, text = "", ref = null } = {}) {
  const atText = at === null || at === undefined ? null : cleanText(at, 64) || null;
  return { at: atText, who: who === null || who === undefined ? null : cleanText(who) || null, text: cleanText(text), ref: ref === null || ref === undefined ? null : cleanText(ref) || null };
}

const result = (source, status, reason, items = []) => ({ source, status, reason, items });

const notConfigured = (missing) => `not configured: missing ${missing.join(", ")}`;

// An error that carries an already-safe message.
class SourceError extends Error {}

// A slack/discord style API error identifier is safe to report; anything else is dropped.
const safeCode = (value) => (typeof value === "string" && /^[a-z0-9_.]{1,64}$/i.test(value) ? value : null);

async function getJson(fetch, url, headers, label) {
  let response;
  try {
    response = await fetch(url, { method: "GET", headers: { accept: "application/json", ...headers } });
  } catch (error) {
    throw new SourceError(`${label} request failed: ${error?.message ?? error}`);
  }
  const status = response?.status;
  if (!(status >= 200 && status < 300)) throw new SourceError(`${label} responded with status ${status}`);
  try {
    return await response.json();
  } catch {
    throw new SourceError(`${label} returned a body that is not JSON`);
  }
}

function capNote(shown, more, { exact = true } = {}) {
  if (more <= 0) return null;
  return exact ? `${shown} shown; ${more} more not shown` : `${shown} shown; more not shown`;
}

function windowOf(since, until) {
  const from = toMs(since);
  const to = toMs(until);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new SourceError("invalid window: since must be before until");
  return { from, to };
}

// --- Google (Gmail, Calendar) ----------------------------------------------------------------

function googleCheck(env, store, userId) {
  const missing = [];
  if (!isSet(env?.[ENV.GOOGLE_CLIENT_ID])) missing.push(ENV.GOOGLE_CLIENT_ID);
  if (!isSet(env?.[ENV.GOOGLE_CLIENT_SECRET])) missing.push(ENV.GOOGLE_CLIENT_SECRET);
  let connected = false;
  try {
    connected = Boolean(store?.get?.(userId, GOOGLE));
  } catch {
    connected = false;
  }
  if (!connected) missing.push(GOOGLE_CONNECTION);
  return { ok: missing.length === 0, missing };
}

// The token for this user, or a skipped result if the connection vanished or the app is unconfigured.
async function googleToken(name, { store, userId, env, fetch, now }) {
  try {
    return { token: await getAccessToken({ store, userId, env, fetch, now }) };
  } catch (error) {
    if (error instanceof OAuthError && (error.code === "not_configured" || error.code === "not_connected")) {
      return { skipped: result(name, "skipped", notConfigured(error.missing ?? [error.code === "not_connected" ? GOOGLE_CONNECTION : ENV.GOOGLE_CLIENT_ID])) };
    }
    throw new SourceError(error instanceof OAuthError ? error.message : `google token failed: ${error?.message ?? error}`);
  }
}

const headerOf = (message, name) => {
  const headers = Array.isArray(message?.payload?.headers) ? message.payload.headers : [];
  const found = headers.find((header) => String(header?.name ?? "").toLowerCase() === name.toLowerCase());
  return found ? String(found.value ?? "") : "";
};

export function gmail() {
  const name = "gmail";
  return {
    name,
    check: googleCheck,
    async fetchOvernight({ since, until, userId, env = process.env, store, fetch = globalThis.fetch, now = Date.now } = {}) {
      const check = googleCheck(env, store, userId);
      if (!check.ok) return result(name, "skipped", notConfigured(check.missing));
      const { from: asked, to } = windowOf(since, until);
      const from = Math.max(asked, to - MAIL_MAX_AGE_MS);
      const auth = await googleToken(name, { store, userId, env, fetch, now });
      if (auth.skipped) return auth.skipped;
      const headers = { authorization: `Bearer ${auth.token}` };

      const ids = [];
      let pageToken = null;
      let complete = true;
      do {
        const params = new URLSearchParams({ q: `after:${Math.floor(from / 1000)} before:${Math.floor(to / 1000)}`, maxResults: "500" });
        if (pageToken) params.set("pageToken", pageToken);
        const page = await getJson(fetch, `${GMAIL_API}/messages?${params}`, headers, "gmail messages.list");
        for (const message of Array.isArray(page?.messages) ? page.messages : []) {
          if (isSet(message?.id)) ids.push(String(message.id));
        }
        pageToken = isSet(page?.nextPageToken) ? String(page.nextPageToken) : null;
        if (pageToken && ids.length >= GMAIL_COUNT_LIMIT) {
          complete = false;
          pageToken = null;
        }
      } while (pageToken);

      const read = async (id) => {
        const params = new URLSearchParams([["format", "metadata"], ["metadataHeaders", "From"], ["metadataHeaders", "Subject"]]);
        const message = await getJson(fetch, `${GMAIL_API}/messages/${encodeURIComponent(id)}?${params}`, headers, "gmail messages.get");
        const subject = headerOf(message, "Subject");
        const snippet = String(message?.snippet ?? "");
        return makeItem({
          at: isoOrNull(Number(message?.internalDate)),
          who: headerOf(message, "From") || null,
          text: [subject, snippet].filter((part) => part.trim() !== "").join(" — "),
          ref: `gmail:${id}`,
        });
      };
      const shown = ids.slice(0, MAX_ITEMS);
      const items = [];
      for (let i = 0; i < shown.length; i += GMAIL_AT_ONCE) items.push(...(await Promise.all(shown.slice(i, i + GMAIL_AT_ONCE).map(read))));
      const more = ids.length - items.length;
      const note = complete ? capNote(items.length, more) : `${items.length} shown; at least ${more} more not shown`;
      return result(name, "ok", note, items);
    },
  };
}

export function calendar() {
  const name = "calendar";
  return {
    name,
    check: googleCheck,
    // The window is from now to the next 24 h: what the day ahead holds.
    async fetchOvernight({ userId, env = process.env, store, fetch = globalThis.fetch, now = Date.now } = {}) {
      const check = googleCheck(env, store, userId);
      if (!check.ok) return result(name, "skipped", notConfigured(check.missing));
      const start = toMs(now);
      if (!Number.isFinite(start)) throw new SourceError("invalid now");
      const auth = await googleToken(name, { store, userId, env, fetch, now });
      if (auth.skipped) return auth.skipped;
      const params = new URLSearchParams({
        timeMin: new Date(start).toISOString(),
        timeMax: new Date(start + 24 * 60 * 60 * 1000).toISOString(),
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: String(MAX_ITEMS),
      });
      const page = await getJson(fetch, `${CALENDAR_API}?${params}`, { authorization: `Bearer ${auth.token}` }, "calendar events.list");
      const events = (Array.isArray(page?.items) ? page.items : []).filter((event) => event?.status !== "cancelled");
      const items = events.slice(0, MAX_ITEMS).map((event) => makeItem({
        at: event?.start?.dateTime ?? event?.start?.date ?? null,
        who: event?.organizer?.displayName ?? event?.organizer?.email ?? null,
        text: isSet(event?.summary) ? event.summary : "(no title)",
        ref: isSet(event?.id) ? `calendar:${event.id}` : null,
      }));
      const more = events.length - items.length;
      const note = isSet(page?.nextPageToken) ? capNote(items.length, 1, { exact: false }) : capNote(items.length, more);
      return result(name, "ok", note, items);
    },
  };
}

// --- Slack -----------------------------------------------------------------------------------

export function slack({ channelId = null } = {}) {
  const name = "slack";
  const channel = isSet(channelId) ? String(channelId).trim() : null;
  const check = (env) => {
    const missing = [];
    if (!isSet(env?.[ENV.SLACK_TOKEN])) missing.push(ENV.SLACK_TOKEN);
    if (channel === null) missing.push(ENV.SLACK_CHANNEL_ID);
    return { ok: missing.length === 0, missing };
  };
  return {
    name,
    check,
    async fetchOvernight({ since, until, env = process.env, fetch = globalThis.fetch } = {}) {
      const state = check(env);
      if (!state.ok) return result(name, "skipped", notConfigured(state.missing));
      const { from, to } = windowOf(since, until);
      const params = new URLSearchParams({
        channel,
        oldest: (from / 1000).toFixed(6),
        latest: (to / 1000).toFixed(6),
        inclusive: "false",
        limit: String(MAX_ITEMS),
      });
      const body = await getJson(fetch, `${SLACK_API}?${params}`, { authorization: `Bearer ${String(env[ENV.SLACK_TOKEN]).trim()}` }, "slack conversations.history");
      if (body?.ok !== true) {
        const code = safeCode(body?.error);
        throw new SourceError(`slack conversations.history failed${code ? ` (${code})` : ""}`);
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const items = messages.slice(0, MAX_ITEMS).map((message) => makeItem({
        at: isoOrNull(Number.parseFloat(message?.ts) * 1000),
        who: message?.user_profile?.display_name || message?.user || message?.username || message?.bot_id || null,
        text: message?.text ?? "",
        ref: isSet(message?.ts) ? `slack:${channel}:${message.ts}` : null,
      }));
      const more = messages.length - items.length;
      const note = body.has_more === true ? capNote(items.length, 1, { exact: false }) : capNote(items.length, more);
      return result(name, "ok", note, items);
    },
  };
}

// --- Discord ---------------------------------------------------------------------------------

export function snowflakeAt(ms) {
  const offset = BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH;
  return (offset > 0n ? offset << 22n : 0n).toString();
}

export function discord({ channelId = null } = {}) {
  const name = "discord";
  const channel = isSet(channelId) ? String(channelId).trim() : null;
  const check = (env) => {
    const missing = [];
    if (!isSet(env?.[ENV.DISCORD_TOKEN])) missing.push(ENV.DISCORD_TOKEN);
    if (channel === null) missing.push(ENV.DISCORD_CHANNEL_ID);
    return { ok: missing.length === 0, missing };
  };
  return {
    name,
    check,
    async fetchOvernight({ since, until, env = process.env, fetch = globalThis.fetch } = {}) {
      const state = check(env);
      if (!state.ok) return result(name, "skipped", notConfigured(state.missing));
      const { from, to } = windowOf(since, until);
      const params = new URLSearchParams({ after: snowflakeAt(from), limit: "100" });
      const body = await getJson(
        fetch,
        `${DISCORD_API}/channels/${encodeURIComponent(channel)}/messages?${params}`,
        { authorization: `Bot ${String(env[ENV.DISCORD_TOKEN]).trim()}` },
        "discord channel messages",
      );
      if (!Array.isArray(body)) throw new SourceError("discord channel messages returned an unexpected body");
      const inWindow = body
        .map((message) => ({ message, at: Date.parse(message?.timestamp) }))
        .filter(({ at }) => Number.isFinite(at) && at >= from && at < to)
        .sort((a, b) => a.at - b.at);
      const items = inWindow.slice(0, MAX_ITEMS).map(({ message, at }) => makeItem({
        at: isoOrNull(at),
        who: message?.author?.global_name || message?.author?.username || null,
        text: message?.content ?? "",
        ref: isSet(message?.id) ? `discord:${channel}:${message.id}` : null,
      }));
      // A full page may mean more messages exist past it.
      const more = inWindow.length - items.length;
      const note = body.length >= 100 ? capNote(items.length, 1, { exact: false }) : capNote(items.length, more);
      return result(name, "ok", note, items);
    },
  };
}

// --- Running sources -------------------------------------------------------------------------

// The four sources with channel ids from the report config (ops/nightshift.report.json).
export function defaultSources({ config, configFile } = {}) {
  const settings = config ?? loadReportConfig(configFile ?? new URL("../nightshift.report.json", import.meta.url));
  return [gmail(), calendar(), slack({ channelId: settings?.slack?.channelId }), discord({ channelId: settings?.discord?.channelId })];
}

// Every secret a reason could contain: env secrets plus this user's stored tokens.
function secretsFor(env, store, userId) {
  const secrets = [...secretsIn(env)];
  try {
    for (const provider of ["google", "slack", "discord"]) {
      const record = store?.get?.(userId, provider);
      for (const key of ["accessToken", "refreshToken"]) if (isSet(record?.[key])) secrets.push(String(record[key]));
    }
  } catch {
    // An unreadable store adds nothing.
  }
  return secrets;
}

// Runs one source; always resolves to a well-formed result whose strings are clean and redacted.
export async function runSource(source, context = {}) {
  const name = cleanText(source?.name ?? "(unnamed)", 64) || "(unnamed)";
  const secrets = secretsFor(context.env ?? process.env, context.store, context.userId);
  const scrub = (text) => cleanText(redact(text, secrets), 500);
  let outcome;
  try {
    if (typeof source?.fetchOvernight !== "function") throw new SourceError("source has no fetchOvernight function");
    outcome = await source.fetchOvernight({ ...context });
  } catch (error) {
    // Only the message is kept: a cause or stack could hold a URL or header.
    return result(name, "failed", scrub(error?.message ?? error) || "failed");
  }
  const status = ["ok", "skipped", "failed"].includes(outcome?.status) ? outcome.status : "failed";
  const reason = outcome?.reason === null || outcome?.reason === undefined ? (status === "failed" ? "failed" : null) : scrub(outcome.reason);
  const items = status === "ok" && Array.isArray(outcome?.items)
    ? outcome.items.slice(0, MAX_ITEMS).map((item) => {
        const clean = makeItem(item ?? {});
        return { at: clean.at && redact(clean.at, secrets), who: clean.who && redact(clean.who, secrets), text: redact(clean.text, secrets), ref: clean.ref && redact(clean.ref, secrets) };
      })
    : [];
  return result(name, status, reason, items);
}

function orderIndex(name, position) {
  const known = SOURCE_ORDER.indexOf(name);
  return known === -1 ? SOURCE_ORDER.length + position : known;
}

// Runs every source concurrently and returns results in a fixed order: gmail, calendar, slack,
// discord, then any other source in the order given. Never throws.
export async function collectOvernight({ sources = [], since, until, userId, env = process.env, store, fetch = globalThis.fetch, now = Date.now } = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const results = await Promise.all(list.map((source) => runSource(source, { since, until, userId, env, store, fetch, now })));
  return results
    .map((entry, position) => ({ entry, rank: orderIndex(entry.source, position), position }))
    .sort((a, b) => a.rank - b.rank || a.position - b.position)
    .map(({ entry }) => entry);
}
