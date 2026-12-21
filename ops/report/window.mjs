// The report of one runs directory and the overnight window the assistant answers from.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMorningReport, buildRecentReport } from "./morning.mjs";
import { redactReport } from "./notify.mjs";

const CONFIG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "nightshift.report.json");

// The report of one runs directory, as the report command and the assistant use it.
export function buildRunReport({ runs, since, until, now, env, build = buildMorningReport }) {
  const built = build({ runsDir: runs, attestationsFile: path.join(runs, "attestations.jsonl"), since, until, now });
  // Redacted here, before any use: records written before redaction existed may hold a secret.
  return redactReport(built, { env });
}

// The start of the last overnight window: the latest local time at which the configured hour struck.
export function overnightSince(now, { configFile = CONFIG_FILE } = {}) {
  let hour = 18;
  try {
    const set = JSON.parse(fs.readFileSync(configFile, "utf8")).window?.overnightFromHour;
    if (Number.isInteger(set) && set >= 0 && set <= 23) hour = set;
  } catch {
    // No readable window setting: the default hour.
  }
  const at = new Date(now);
  const start = new Date(at);
  start.setHours(hour, 0, 0, 0);
  if (start > at) start.setDate(start.getDate() - 1);
  return start.toISOString();
}

// What the assistant answers from: the window-aware report as of now (a function returning an ISO time).
export function currentReport({ runs, now, env, configFile }) {
  return buildRunReport({ runs, since: overnightSince(now(), { configFile }), now, env, build: buildRecentReport });
}
