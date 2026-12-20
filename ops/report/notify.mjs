// Delivery of the morning report to notifiers. The report core knows no service; a notifier is
// { name, check(env), payload(report), send(payload, { fetch, env, reportId, report, now }) }.
// Credentials are read only from the env object passed in, by the names in ENV, and never appear
// in a payload, a result or a reason.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../harness/redact.mjs";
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
  GEMINI_API_KEY: "GEMINI_API_KEY",
  NIGHTSHIFT_GEMINI_API_KEY: "NIGHTSHIFT_GEMINI_API_KEY",
  PROPOSE_TOKEN: "NIGHTSHIFT_PROPOSE_TOKEN",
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

const UNREDACTABLE = "[unredactable]";

function redactValue(value, key, env, ancestors) {
  try {
    if (typeof value === "string") return redactText(value, { env });
    if (value === null || typeof value !== "object") return value;
    if (typeof value.toJSON === "function") {
      const json = value.toJSON(key);
      if (json !== value) return redactValue(json, key, env, ancestors);
    }
    if (ancestors.has(value)) return "[circular]";
    ancestors.add(value);
    try {
      const out = Array.isArray(value) ? new Array(value.length) : {};
      for (const name of Object.keys(value)) {
        let copy;
        try {
          copy = redactValue(value[name], name, env, ancestors);
        } catch {
          copy = UNREDACTABLE;
        }
        // defineProperty, so a key such as "__proto__" stays an ordinary key.
        Object.defineProperty(out, name, { value: copy, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  } catch {
    return UNREDACTABLE;
  }
}

// The report boundary: a deep copy with every string value redacted by the value rules, whatever wrote
// the run record. Keys are never changed and no value is blanked for its key's name, so fields such as
// sessions and sessionId keep their content. Never throws.
export function redactReport(report, { env = process.env } = {}) {
  return redactValue(report, "", env, new Set());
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
  const hash = sha256(canonical(content));
  // A delivery test has its own ids in the journal, so it can never stand for a real report.
  return typeof content?.testMessage === "string" ? `test-${hash}` : hash;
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
      // A failed attempt is recorded too, but it was not sent and must not block the next one.
      if (entry && entry.outcome !== "failed" && typeof entry.reportId === "string" && typeof entry.notifier === "string") {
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

// The provider's error with the details that explain it, as one string.
function errorOf(outcome) {
  const details = ["needed", "provided", "code", "error_code", "retry_after"]
    .filter((key) => outcome?.[key] !== undefined && outcome[key] !== null)
    .map((key) => `${key}: ${outcome[key]}`);
  return [outcome?.error, ...details].filter(isSet).join("; ") || null;
}

// Delivers one report to each notifier. Never throws; one notifier's failure never stops another.
export async function deliver(report, notifiers, { env = process.env, fetch = globalThis.fetch, now = () => new Date().toISOString(), journal } = {}) {
  const reportId = reportIdOf(report);
  const secrets = secretsIn(env);
  const clean = (text) => redactText(redact(text, secrets), { env });
  const sent = readJournal(journal);
  const results = [];

  for (const notifier of notifiers ?? []) {
    const name = String(notifier?.name ?? "(unnamed)");
    // status is the delivery outcome; httpStatus and error are what the provider answered.
    const result = { name, status: "failed", reason: null, payloadHash: null, ids: [], httpStatus: null, error: null, missing: [] };
    results.push(result);
    const journalFailure = () => {
      if (!journal) return;
      const { ids, httpStatus, error } = result;
      try {
        appendJournal(journal, { reportId, notifier: name, at: String(now()), outcome: "failed", ids, status: httpStatus, error });
      } catch (failure) {
        result.reason = clean(`${result.reason}; the journal could not be written: ${failure?.message ?? failure}`);
      }
    };
    try {
      const payload = notifier.payload(report);
      result.payloadHash = sha256(JSON.stringify(payload ?? null));
      const check = notifier.check(env) ?? {};
      if (!check.ok) {
        const missing = Array.isArray(check.missing) ? check.missing : [];
        result.status = "skipped";
        result.missing = missing;
        result.reason = `not configured: missing ${missing.join(", ") || "(unnamed settings)"}`;
        continue;
      }
      if (sent.has(`${reportId} ${name}`)) {
        result.status = "skipped";
        result.reason = `already sent report ${reportId}`;
        continue;
      }
      const outcome = await notifier.send(payload, { fetch, env, reportId, report, now });
      const ids = outcome?.ids ?? (isSet(outcome?.id) ? [outcome.id] : []);
      result.ids = ids.map((id) => clean(String(id)));
      result.httpStatus = typeof outcome?.status === "number" ? outcome.status : null;
      if (outcome?.ok === false || !isOkStatus(outcome?.status)) {
        const detail = errorOf(outcome);
        result.error = clean(detail ?? `responded with status ${outcome?.status}`);
        result.reason =
          result.httpStatus === null ? result.error : clean(`responded with status ${result.httpStatus}${detail ? `: ${detail}` : ""}`);
        journalFailure();
        continue;
      }
      result.status = "sent";
      result.reason = "sent";
      if (journal) {
        try {
          appendJournal(journal, { reportId, notifier: name, at: String(now()), ids: result.ids });
        } catch (error) {
          result.reason = clean(`sent, but the journal could not be written: ${error?.message ?? error}`);
        }
      }
    } catch (error) {
      result.status = "failed";
      result.reason = clean(error?.message ?? error);
      result.error = result.reason;
      journalFailure();
    }
  }
  return results;
}
