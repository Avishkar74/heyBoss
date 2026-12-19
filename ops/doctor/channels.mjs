// Telegram (the delivery channel) and the optional sources. Read-only: nothing is ever sent to anyone.
import path from "node:path";
import { getAccessToken, PROVIDER as GOOGLE, SCOPES } from "../report/google-oauth.mjs";
import { TELEGRAM_HOST } from "../report/adapters/telegram.mjs";
import { ENV, loadReportConfig } from "../report/notify.mjs";
import { fail, http, isText, isTransient, off, offline, ok, reasonOf, unchecked, unobserved } from "./result.mjs";

const REPORT_FILE = "ops/nightshift.report.json";
const SLACK_API = "https://slack.com/api";
const DISCORD_API = "https://discord.com/api/v10";
const rerun = (group) => `run \`node ops/cli.mjs doctor --only ${group}\` again`;

const reportFile = (ctx) => path.join(ctx.home, "ops", "nightshift.report.json");

// The configured ids, or { error } when the file cannot be parsed (its content is never quoted).
function reportConfig(ctx) {
  if (ctx.reportConfig) return ctx.reportConfig;
  try {
    return loadReportConfig(reportFile(ctx));
  } catch {
    return { error: fail(`${REPORT_FILE} is not readable JSON`, `repair the JSON in ${REPORT_FILE}`) };
  }
}

const secretFix = (name) => `set ${name} in .env.local`;

// --- Telegram --------------------------------------------------------------------------------

async function telegramConfig(ctx) {
  const config = reportConfig(ctx);
  if (config.error) return config.error;
  const missing = [];
  const fixes = [];
  if (!isText(ctx.env[ENV.TELEGRAM_TOKEN])) {
    missing.push(ENV.TELEGRAM_TOKEN);
    fixes.push(`create a bot with @BotFather in Telegram and ${secretFix(ENV.TELEGRAM_TOKEN)}`);
  }
  if (config.telegram.chatId === null) {
    missing.push("telegram.chatId");
    fixes.push(`set telegram.chatId in ${REPORT_FILE}`);
  }
  if (missing.length > 0) return fail(`missing ${missing.join(" and ")}`, fixes.join("; "));
  return ok("the bot token and chat id are set");
}

const botCall = (ctx, method) => http(ctx, `${TELEGRAM_HOST}/bot${ctx.env[ENV.TELEGRAM_TOKEN].trim()}/${method}`);

const tokenRejected = () =>
  fail("Telegram rejected the bot token", `copy the token from @BotFather and ${secretFix(ENV.TELEGRAM_TOKEN)}`);

async function telegramBot(ctx) {
  if (!isText(ctx.env[ENV.TELEGRAM_TOKEN])) return unchecked("there is no bot token", secretFix(ENV.TELEGRAM_TOKEN));
  if (ctx.offline) return offline();
  const answer = await botCall(ctx, "getMe");
  const missed = unobserved("Telegram", answer, rerun("telegram"));
  if (missed) return missed;
  const username = answer.body?.result?.username;
  if (answer.status !== 200 || answer.body?.ok !== true || !/^\w{1,64}$/.test(username ?? "")) return tokenRejected();
  return ok(`the bot @${username} answers`);
}

async function telegramChat(ctx) {
  const config = reportConfig(ctx);
  if (config.error) return config.error;
  const chatId = config.telegram.chatId;
  if (!isText(ctx.env[ENV.TELEGRAM_TOKEN]) || chatId === null) {
    return unchecked("the token or chat id is missing", `${secretFix(ENV.TELEGRAM_TOKEN)} and set telegram.chatId in ${REPORT_FILE}`);
  }
  if (ctx.offline) return offline();
  const answer = await botCall(ctx, `getChat?chat_id=${encodeURIComponent(chatId)}`);
  const missed = unobserved("Telegram", answer, rerun("telegram"));
  if (missed) return missed;
  if (answer.status === 401 || answer.status === 404) return tokenRejected();
  if (answer.status !== 200 || answer.body?.ok !== true) {
    return fail(
      "the bot cannot see that chat",
      `message the bot from that chat once, or fix the chat id (telegram.chatId in ${REPORT_FILE})`,
    );
  }
  return ok("the bot can see the configured chat");
}

// --- Slack -----------------------------------------------------------------------------------

const SLACK_FIXES = Object.freeze({
  invalid_auth: `copy the Bot User OAuth Token from https://api.slack.com/apps (OAuth & Permissions) and ${secretFix(ENV.SLACK_TOKEN)}`,
  not_in_channel: "type `/invite @<your app>` in that Slack channel",
  channel_not_found: `set slack.channelId in ${REPORT_FILE} to the channel's ID (channel details in Slack), in the token's workspace`,
  missing_scope: "add the channels:history scope (groups:history for a private channel) at https://api.slack.com/apps, OAuth & Permissions, then reinstall the app",
});

const slackEnable = () => `set ${ENV.SLACK_TOKEN} in .env.local and slack.channelId in ${REPORT_FILE}`;

async function slackCall(ctx, method, group) {
  const answer = await http(ctx, `${SLACK_API}/${method}`, { headers: { authorization: `Bearer ${ctx.env[ENV.SLACK_TOKEN].trim()}` } });
  const missed = unobserved("Slack", answer, rerun(group));
  if (missed) return { result: missed };
  if (answer.status === 200 && answer.body?.ok === true) return { body: answer.body };
  if (answer.body?.error === "ratelimited") return { result: unchecked("Slack is rate limiting", rerun(group)) };
  // Only a known identifier is repeated; anything else in the body is dropped.
  const code = Object.hasOwn(SLACK_FIXES, answer.body?.error ?? "") ? answer.body.error : null;
  return {
    result: fail(
      `${method.split("?")[0]} failed (${code ?? `HTTP ${answer.status}`})`,
      code ? SLACK_FIXES[code] : SLACK_FIXES.invalid_auth,
    ),
  };
}

async function slackAuth(ctx) {
  if (!isText(ctx.env[ENV.SLACK_TOKEN])) return off(slackEnable());
  if (ctx.offline) return offline();
  const { result } = await slackCall(ctx, "auth.test", "slack");
  return result ?? ok("the Slack token is accepted");
}

async function slackHistory(ctx) {
  if (!isText(ctx.env[ENV.SLACK_TOKEN])) return off(slackEnable());
  const config = reportConfig(ctx);
  if (config.error) return config.error;
  const channel = config.slack.channelId;
  if (channel === null) return fail("a Slack token is set but no channel", `set slack.channelId in ${REPORT_FILE}`);
  if (ctx.offline) return offline();
  const { result } = await slackCall(ctx, `conversations.history?channel=${encodeURIComponent(channel)}&limit=1`, "slack");
  return result ?? ok("the configured channel's history is readable");
}

// --- Discord ---------------------------------------------------------------------------------

const DISCORD_FIXES = Object.freeze({
  401: `reset the bot token at https://discord.com/developers/applications (Bot) and ${secretFix(ENV.DISCORD_TOKEN)}`,
  403: "give the bot View Channel and Read Message History on that channel (channel settings, Permissions)",
  404: `set discord.channelId in ${REPORT_FILE} to the channel's ID (Developer Mode, right click, Copy Channel ID)`,
});

const discordEnable = () => `set ${ENV.DISCORD_TOKEN} in .env.local and discord.channelId in ${REPORT_FILE}`;

async function discordGet(ctx, route, what) {
  const answer = await http(ctx, `${DISCORD_API}${route}`, { headers: { authorization: `Bot ${ctx.env[ENV.DISCORD_TOKEN].trim()}` } });
  const missed = unobserved("Discord", answer, rerun("discord"));
  if (missed) return missed;
  if (answer.status === 200) return null;
  return fail(`${what} failed (HTTP ${answer.status})`, DISCORD_FIXES[answer.status] ?? DISCORD_FIXES[401]);
}

async function discordAuth(ctx) {
  if (!isText(ctx.env[ENV.DISCORD_TOKEN])) return off(discordEnable());
  if (ctx.offline) return offline();
  return (await discordGet(ctx, "/users/@me", "the bot sign-in")) ?? ok("the Discord bot token is accepted");
}

async function discordChannel(ctx) {
  if (!isText(ctx.env[ENV.DISCORD_TOKEN])) return off(discordEnable());
  const config = reportConfig(ctx);
  if (config.error) return config.error;
  const channel = config.discord.channelId;
  if (channel === null) return fail("a Discord token is set but no channel", `set discord.channelId in ${REPORT_FILE}`);
  if (ctx.offline) return offline();
  const failed = await discordGet(ctx, `/channels/${encodeURIComponent(channel)}/messages?limit=1`, "reading the channel");
  return failed ?? ok("the configured channel's messages are readable");
}

// --- Google ----------------------------------------------------------------------------------

const CONNECT_STEP = "rerun the Google connect step (connect() in ops/report/google-oauth.mjs; it has no CLI command)";

function userOf(ctx) {
  if (ctx.user !== undefined) return ctx.user;
  try {
    const { userId } = JSON.parse(ctx.fs.readFileSync(reportFile(ctx), "utf8"));
    return isText(userId) ? userId : null;
  } catch {
    return null;
  }
}

// A refresh is forced by presenting the stored token as expired; the new one is written back as usual.
async function refresh(ctx, userId) {
  const record = ctx.store().get(userId, GOOGLE);
  if (record === null) return { result: fail("no stored Google connection for this user", CONNECT_STEP) };
  ctx.secrets.push(...[record.accessToken, record.refreshToken].filter(isText));
  const store = { get: () => ({ ...record, expiresAt: 0 }), put: (...args) => ctx.store().put(...args) };
  try {
    const token = await getAccessToken({ store, userId, env: ctx.env, fetch: ctx.fetch, now: ctx.now });
    ctx.secrets.push(token);
    return { token };
  } catch (error) {
    return { result: refreshFailure(ctx, error) };
  }
}

function refreshFailure(ctx, error) {
  const message = reasonOf(ctx, error);
  const status = Number(/status (\d{3})/.exec(message)?.[1]);
  if (message.includes("request failed") || isTransient(status)) return unchecked(message, "check the network and rerun the doctor");
  if (message.includes("invalid_grant")) return fail("the Google grant was revoked or has expired (invalid_grant)", CONNECT_STEP);
  if (message.includes("invalid_client")) {
    return fail("Google rejected the OAuth client (invalid_client)", `copy the client id and secret from https://console.cloud.google.com/apis/credentials into ${ENV.GOOGLE_CLIENT_ID} and ${ENV.GOOGLE_CLIENT_SECRET} in .env.local`);
  }
  return fail(message, CONNECT_STEP);
}

// Off when unconfigured, otherwise { userId } or the result that says what is missing.
function googleConfig(ctx) {
  const names = [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET];
  const absent = names.filter((name) => !isText(ctx.env[name]));
  if (absent.length === 2) return { result: off(`set ${names.join(" and ")} in .env.local, then run the Google connect step`) };
  if (absent.length === 1) return { result: fail(`only one Google client setting is set: ${absent[0]} is missing`, secretFix(absent[0])) };
  const userId = userOf(ctx);
  if (userId === null) return { result: fail("no user is named for the Google connection", `pass --user <id>, or add "userId" to ${REPORT_FILE}`) };
  return { userId };
}

function googleCheck({ id, api, url, scope }) {
  return async function check(ctx) {
    const config = googleConfig(ctx);
    if (config.result) return config.result;
    if (ctx.offline) return offline();
    ctx.googleAuth ??= refresh(ctx, config.userId);
    const auth = await ctx.googleAuth;
    if (auth.result) return auth.result;
    const answer = await http(ctx, url, { headers: { authorization: `Bearer ${auth.token}` } });
    const missed = unobserved(api, answer, rerun(id));
    if (missed) return missed;
    if (answer.status === 401) return fail(`${api} rejected the grant (HTTP 401): it was revoked`, CONNECT_STEP);
    if (answer.status === 403) {
      return fail(`${api} refused (HTTP 403): the scope ${scope} is missing or the API is not enabled`, `enable ${api} at https://console.cloud.google.com/apis/library, then ${CONNECT_STEP}`);
    }
    if (answer.status !== 200) return fail(`${api} answered HTTP ${answer.status}`, CONNECT_STEP);
    return ok("reachable");
  };
}

const gmail = googleCheck({ id: "gmail", api: "Gmail API", url: "https://gmail.googleapis.com/gmail/v1/users/me/profile", scope: SCOPES[0] });
const calendar = googleCheck({ id: "calendar", api: "Google Calendar API", url: "https://www.googleapis.com/calendar/v3/calendars/primary", scope: SCOPES[1] });

export const CHANNEL_CHECKS = Object.freeze([
  { id: "telegram-config", group: "telegram", required: true, env: true, run: telegramConfig },
  { id: "telegram-bot", group: "telegram", required: true, env: true, run: telegramBot },
  { id: "telegram-chat", group: "telegram", required: true, env: true, run: telegramChat },
  { id: "slack-auth", group: "slack", required: false, env: true, run: slackAuth },
  { id: "slack-history", group: "slack", required: false, env: true, run: slackHistory },
  { id: "discord-auth", group: "discord", required: false, env: true, run: discordAuth },
  { id: "discord-channel", group: "discord", required: false, env: true, run: discordChannel },
  { id: "gmail", group: "gmail", required: false, env: true, run: gmail },
  { id: "calendar", group: "calendar", required: false, env: true, run: calendar },
]);
