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

const isDay = (value) => /^\d{4}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value));

// "Saturday 19 December 2026", "20:21" and "2026-12-19" of one moment, in the reader's zone.
function clockIn(timeZone) {
  const partsOf = (options) => {
    const format = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", ...options });
    return (at) => Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  };
  const long = partsOf({ weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const digits = partsOf({ year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  return {
    date: (at) => { const p = long(new Date(at)); return `${p.weekday} ${p.day} ${p.month} ${p.year}`; },
    time: (at) => { const p = digits(new Date(at)); return `${p.hour}:${p.minute}`; },
    day: (at) => { const p = digits(new Date(at)); return `${p.year}-${p.month}-${p.day}`; },
  };
}

const spoken = (id) => String(id).replace(/[^\x21-\x7e]/g, "");
const spanOf = ({ started, ended }, clock) => `${clock.time(started)} to ${ended ? clock.time(ended) : "no recorded end"}`;

/**
 * The report of the night a reader picked by the date it started on (YYYY-MM-DD, in their zone), and the words that
 * say so: { report, night: { picked: true, found, text } }. Of several sessions started that day it is the one with
 * the most cycles, the later one on a tie. A date with no session gives an empty report that says it: never another night.
 */
export function pickedNight({ runs, date, now, env, timeZone }) {
  const clock = clockIn(timeZone);
  const reportOf = (window) => buildRunReport({ runs, ...window, now, env });
  const session = !isDay(date)
    ? undefined
    : reportOf({})
        .sessions.filter((entry) => Number.isFinite(Date.parse(entry.started)) && clock.day(entry.started) === date)
        .sort((a, b) => b.cycles.recorded - a.cycles.recorded || Date.parse(b.started) - Date.parse(a.started))[0];
  if (session === undefined) {
    const text = isDay(date)
      ? `No overnight run is recorded for the night of ${clockIn("UTC").date(date)}, the one you picked.`
      : "The night in this address is not a date. Write it as 2026-12-19.";
    return { report: reportOf({ since: now(), until: now() }), night: { picked: true, found: false, text } };
  }
  const { sessionId, started, ended } = session;
  const text = `Showing the night of ${clock.date(started)}, the one you picked: run ${spoken(sessionId)}, ${spanOf(session, clock)}.`;
  return { report: reportOf({ since: started, until: ended ?? now() }), night: { picked: true, found: true, text } };
}

/** The words that say which night a report nobody picked is about. */
export function latestNight(report, timeZone) {
  const clock = clockIn(timeZone);
  const sessions = (report?.sessions ?? []).filter((entry) => Number.isFinite(Date.parse(entry.started)));
  const last = sessions.toSorted((a, b) => Date.parse(a.started) - Date.parse(b.started)).at(-1);
  let text = "No night is shown: no overnight run is recorded.";
  if (last) text = `Showing the latest night, ${clock.date(last.started)}: run ${spoken(last.sessionId)}, ${spanOf(last, clock)}.`;
  else if (report?.counts?.runs > 0) text = "Showing the latest runs. They were started one by one, not as an overnight run.";
  return { picked: false, found: last !== undefined, text };
}

// What the assistant answers from: the window-aware report as of now (a function returning an ISO time).
export function currentReport({ runs, now, env, configFile }) {
  return buildRunReport({ runs, since: overnightSince(now(), { configFile }), now, env, build: buildRecentReport });
}
