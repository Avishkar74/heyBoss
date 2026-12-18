// Delivery of the morning report to notifiers. The report core knows no service; a notifier is
// { name, check(env), payload(report), send(payload, { fetch, env, reportId, report, now }) }.
// Credentials are read only from the env object passed in, by the names in ENV, and never appear
// in a payload, a result or a reason.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonical } from "../harness/util.mjs";

// Every credential and identifier a notifier or source may use. Secrets are env var names;
// identifiers come from ops/nightshift.report.json and are named "config:<key>".
export const ENV = Object.freeze({
  TELEGRAM_TOKEN: "NIGHTSHIFT_TELEGRAM_TOKEN",
  TELEGRAM_CHAT_ID: "config:telegram.chatId",
  DISCORD_TOKEN: "NIGHTSHIFT_DISCORD_TOKEN",
  DISCORD_CHANNEL_ID: "config:discord.channelId",
  SLACK_TOKEN: "NIGHTSHIFT_SLACK_TOKEN",
  SLACK_CHANNEL_ID: "config:slack.channelId",
  GOOGLE_CLIENT_ID: "NIGHTSHIFT_GOOGLE_CLIENT_ID",
  GOOGLE_CLIENT_SECRET: "NIGHTSHIFT_GOOGLE_CLIENT_SECRET",
});

// The env var names among ENV, i.e. the values that are secrets.
export const SECRET_NAMES = Object.freeze(Object.values(ENV).filter((name) => !name.startsWith("config:")));

export const REDACTED = "[redacted]";

export function isSet(value) {
  if (value === null || value === undefined) return false;
  return String(value).trim() !== "";
}

// Replaces every occurrence of each secret (raw and URL-encoded) in text with [redacted].
export function redact(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets ?? []) {
    if (!isSet(secret)) continue;
    for (const form of new Set([String(secret), encodeURIComponent(String(secret))])) {
      out = out.split(form).join(REDACTED);
    }
  }
  return out;
}

export function secretsIn(env) {
  return SECRET_NAMES.map((name) => env?.[name]).filter(isSet);
}

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

// The id names the report's content, not the moment it was built: generatedAt is left out, so two builds
// of the same night's data give the same id and the journal stops a repeated send. Any change in runs,
// decisions, reasons or integrity changes the canonical JSON and so the id.
export function reportIdOf(report) {
  let content = report ?? null;
  if (content !== null && typeof content === "object" && !Array.isArray(content)) {
    const { generatedAt: _generatedAt, ...rest } = content;
    content = rest;
  }
  return sha256(canonical(content));
}

// Identifiers (not secrets) from ops/nightshift.report.json. A missing file or key gives null.
export function loadReportConfig(file) {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object") raw = parsed;
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error(`could not read report config ${file}: ${error?.message ?? error}`);
  }
  const id = (value) => (isSet(value) ? String(value).trim() : null);
  return {
    telegram: { chatId: id(raw.telegram?.chatId) },
    slack: { channelId: id(raw.slack?.channelId) },
    discord: { channelId: id(raw.discord?.channelId) },
  };
}

export function createRegistry() {
  const notifiers = new Map();
  return {
    register(notifier) {
      for (const fn of ["check", "payload", "send"]) {
        if (typeof notifier?.[fn] !== "function") throw new TypeError(`a notifier needs a ${fn} function`);
      }
      if (!isSet(notifier.name)) throw new TypeError("a notifier needs a name");
      if (notifiers.has(notifier.name)) throw new Error(`notifier already registered: ${notifier.name}`);
      notifiers.set(notifier.name, notifier);
      return notifier;
    },
    get(name) {
      return notifiers.get(name);
    },
    list() {
      return [...notifiers.values()];
    },
  };
}

function readJournal(file) {
  const sent = new Set();
  if (!file) return sent;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return sent;
  }
  for (const line of text.split(/\r?\n/)) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.reportId === "string" && typeof entry.notifier === "string") {
        sent.add(`${entry.reportId} ${entry.notifier}`);
      }
    } catch {
      // A torn or foreign line is ignored.
    }
  }
  return sent;
}

function appendJournal(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

const isOkStatus = (status) => typeof status !== "number" || (status >= 200 && status < 300);

// Delivers one report to each notifier. Never throws; one notifier's failure never stops another.
export async function deliver(report, notifiers, { env = process.env, fetch = globalThis.fetch, now = () => new Date().toISOString(), journal } = {}) {
  const reportId = reportIdOf(report);
  const secrets = secretsIn(env);
  const clean = (text) => redact(text, secrets);
  const sent = readJournal(journal);
  const results = [];

  for (const notifier of notifiers ?? []) {
    const name = String(notifier?.name ?? "(unnamed)");
    const result = { name, status: "failed", reason: null, payloadHash: null };
    results.push(result);
    try {
      const payload = notifier.payload(report);
      result.payloadHash = sha256(JSON.stringify(payload ?? null));
      const check = notifier.check(env) ?? {};
      if (!check.ok) {
        const missing = Array.isArray(check.missing) ? check.missing : [];
        result.status = "skipped";
        result.reason = `not configured: missing ${missing.join(", ") || "(unnamed settings)"}`;
        continue;
      }
      if (sent.has(`${reportId} ${name}`)) {
        result.status = "skipped";
        result.reason = `already sent report ${reportId}`;
        continue;
      }
      const outcome = await notifier.send(payload, { fetch, env, reportId, report, now });
      if (!isOkStatus(outcome?.status)) {
        result.reason = clean(`responded with status ${outcome.status}`);
        continue;
      }
      result.status = "sent";
      result.reason = "sent";
      if (journal) {
        try {
          appendJournal(journal, { reportId, notifier: name, at: String(now()) });
        } catch (error) {
          result.reason = clean(`sent, but the journal could not be written: ${error?.message ?? error}`);
        }
      }
    } catch (error) {
      result.status = "failed";
      result.reason = clean(error?.message ?? error);
    }
  }
  return results;
}
