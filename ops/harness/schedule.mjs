// Runs a unit of work repeatedly for a number of hours with nobody watching.
//
// The clock starts when the session is first created and a restart keeps it, so a killed
// session carries on with the cycles that are left. Finished cycles are never repeated. A
// cycle killed mid-way reruns with the same runId, so the work can resume its own record.
//
// An optional afterCycle hook runs after each cycle as a step of its own. Its failure is
// recorded and changes neither the cycle's result nor the schedule.
//
// The session log also shows whether the wall clock was covered: a heartbeat every few minutes, and
// a clock_gap wherever the machine was evidently asleep or suspended.
import fs from "node:fs";
import path from "node:path";
import { createRunRecord } from "./runrecord.mjs";
import { redactText } from "./redact.mjs";

const HOUR_MS = 3_600_000;
const MAX_SLEEP_MS = 30_000;
const HEARTBEAT_MS = 300_000;
const GAP_MARGIN_MS = 10_000;
const NOTE_LENGTH = 500;

const iso = (ms) => new Date(ms).toISOString();
const isPositive = (value) => Number.isFinite(value) && value > 0;

// A result that is not JSON data throws here, inside the cycle, where it counts as a failed
// cycle. Left to the run record it would end the whole schedule.
function toJsonData(value) {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
}

// The entries of a session log; a line cut short by a kill is left out.
function readEntries(file) {
  const entries = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // blank or torn
    }
  }
  return entries;
}

// Redacted before it is cut, so a secret cannot survive as a fragment at the end.
function cleanNote(note) {
  const plain = String(note).replace(/[\r\n\t]/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
  return redactText(plain).slice(0, NOTE_LENGTH);
}

// The plan windows as the session found them, from the governor's start snapshot.
function windowPosition(snapshot) {
  if (snapshot?.status !== "ok") {
    const status = snapshot?.status ?? "missing";
    const why = snapshot ? `the usage snapshot is ${status}` : "there is no budget governor";
    return { status, message: `the plan window position at the start is not known: ${why}` };
  }
  const { fiveHourPercentUsed, fiveHourResetsAt, weeklyPercentUsed } = snapshot;
  const resets = fiveHourResetsAt ? `, resets ${fiveHourResetsAt.slice(11, 16)} UTC` : "";
  return {
    fiveHourPercentUsed,
    fiveHourResetsAt,
    weeklyPercentUsed,
    message: `started at 5-hour window ${fiveHourPercentUsed}% used${resets}; weekly ${weeklyPercentUsed}% used`,
  };
}

function everyInterval(fn, ms) {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// An optional governor decides before each cycle whether it may use a model. A throttled cycle is a
// completed one; the schedule waits and ends exactly as it would without a governor.
export async function runSchedule({
  dir,
  sessionId,
  hours,
  everyMs,
  runCycle,
  afterCycle,
  governor,
  keepAwake,
  notes = [],
  heartbeatMs = HEARTBEAT_MS,
  now = () => new Date().toISOString(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  every = everyInterval,
}) {
  if (!isPositive(hours)) throw new TypeError("hours must be a positive number");
  if (!isPositive(everyMs)) throw new TypeError("everyMs must be a positive number");
  if (!isPositive(heartbeatMs)) throw new TypeError("heartbeatMs must be a positive number");

  // Absolute, so work that changes the current directory cannot move the record.
  const rec = createRunRecord({ dir: path.resolve(dir), runId: sessionId, chore: "schedule", now });
  const startedAt = Date.parse(rec.state().createdAt);
  const spanMs = hours * HOUR_MS;
  const deadline = startedAt + spanMs;
  const total = Math.max(1, Math.ceil(spanMs / everyMs));

  if (rec.resumed) {
    rec.log("session_resumed", { cycles: total });
  } else {
    rec.log("session_start", { hours, everyMs, cycles: total, deadline: iso(deadline) });
  }
  const earlier = readEntries(rec.paths.log);
  governor?.begin({ startedAt, spanMs, everyMs, total, log: rec.log, entries: earlier });

  // A note repeated on a restart is already in the log.
  const noted = new Set(earlier.filter((e) => e.event === "session_note").map((e) => e.note));
  for (const note of notes.map(cleanNote)) {
    if (note === "" || noted.has(note)) continue;
    noted.add(note);
    rec.log("session_note", { note });
  }
  if (!rec.resumed) rec.log("window_position", windowPosition(governor?.startPosition(Date.parse(now()))));

  // Counted over the whole session, so a restart keeps what was seen.
  const gaps = earlier.filter((e) => e.event === "clock_gap").map((e) => e.gapMs);
  let heartbeats = earlier.filter((e) => e.event === "heartbeat").length;
  const beatAfter = (time) => (Math.floor((time - startedAt) / heartbeatMs) + 1) * heartbeatMs;
  let nextBeat = beatAfter(Date.parse(now()));
  let current = 1;
  let awake;
  let awakeLost = false;
  // Set while the provider refuses to build, so that every heartbeat says why nothing is being built.
  let refused = earlier.findLast((e) => e.event === "provider_refused" || e.event === "provider_back");
  if (refused?.event !== "provider_refused") refused = null;

  // Called on every wake: `from` is when the program was last known to be running.
  function wake(from, interval) {
    const to = Date.parse(now());
    const gapMs = to - from;
    if (gapMs > 2 * interval + GAP_MARGIN_MS) {
      gaps.push(gapMs);
      const minutes = Math.round(gapMs / 60_000);
      const message = `the machine was asleep or suspended for about ${minutes} minutes`;
      rec.log("clock_gap", { from: iso(from), to: iso(to), gapMs, message });
    }
    if (to - startedAt >= nextBeat) {
      heartbeats += 1;
      const idle = refused ? { message: `the session is running but not building: the provider has refused since cycle ${refused.cycle}` } : {};
      rec.log("heartbeat", { at: iso(to), sinceStartMs: to - startedAt, cycle: current, ...idle });
      nextBeat = beatAfter(to);
    }
    const lost = awakeLost ? null : awake?.ended?.();
    if (lost) {
      awakeLost = true;
      rec.log("keepawake", { held: false, method: awake.method, reason: lost });
    }
    return to;
  }

  async function waitUntil(time) {
    let remaining = time - Date.parse(now());
    while (remaining > 0) {
      const interval = Math.min(remaining, MAX_SLEEP_MS, heartbeatMs);
      const before = Date.parse(now());
      await sleep(interval);
      wake(before, interval);
      remaining = time - Date.parse(now());
    }
  }

  // A cycle can run for a long time outside the wait loop, so it is watched by a ticker of its own.
  async function watched(work) {
    let last = Date.parse(now());
    const stop = every(() => {
      try {
        last = wake(last, MAX_SLEEP_MS);
      } catch {
        // the log is unwritable; the cycle's own writes will report it
      }
    }, MAX_SLEEP_MS);
    try {
      return await work();
    } finally {
      stop();
    }
  }

  async function holdAwake() {
    if (!keepAwake) return;
    try {
      awake = await keepAwake({ spanMs: Math.max(0, deadline - Date.parse(now())) });
    } catch (err) {
      awake = { held: false, method: "none", reason: String(err?.message ?? err) };
    }
    rec.log("keepawake", { held: awake.held, method: awake.method, reason: awake.reason });
  }

  function continuity() {
    const longestGapMs = gaps.reduce((longest, gap) => Math.max(longest, gap), 0);
    const resumes = rec.state().resumes;
    let message = `ran continuously: no clock gap above the threshold, ${heartbeats} heartbeats`;
    if (gaps.length > 0) {
      const minutes = Math.round(longestGapMs / 60_000);
      message = `not continuous: ${gaps.length} clock gap(s), the longest about ${minutes} minutes asleep or suspended; ${heartbeats} heartbeats`;
    } else if (resumes > 0) {
      message = `restarted ${resumes} time(s), so not one continuous run; no clock gap above the threshold while running, ${heartbeats} heartbeats`;
    }
    return { clockGaps: gaps.length, longestGapMs, heartbeats, message };
  }

  function throttled(cycle, reason) {
    rec.log("cycle_throttled", { cycle, reason });
    return { cycle, ok: true, throttled: true, reason };
  }

  // Records what the cycle's model turns used, and any provider limit it met.
  function account(cycle, summary) {
    for (const use of summary?.usage ?? []) {
      rec.log("model_usage", { cycle, ...use });
      governor?.noteUsage(cycle, use);
    }
    for (const role of summary?.limitHits ?? []) {
      const until = governor?.noteLimit(Date.parse(now()));
      rec.log("limit_hit", { cycle, role, ...(until === undefined ? {} : { until: iso(until) }) });
    }
  }

  // One plain line for a reader who opens the log in the morning: what happened, when, and what was done before it.
  function sayRefused(cycle, said) {
    const at = now();
    const before = [];
    for (let k = 1; k < cycle; k += 1) before.push(rec.get(`cycle-${k}`));
    const tally = new Map();
    for (const entry of before) {
      const word = entry?.throttled ? "not built" : entry?.ok ? (entry.summary?.decision ?? "done") : "failed";
      tally.set(word, (tally.get(word) ?? 0) + 1);
    }
    const done = before.length === 0 ? "No cycle was finished before it" : `${before.length} cycle(s) were finished before it (${[...tally].map(([word, n]) => `${n} ${word}`).join(", ")})`;
    const message =
      `The provider refused to build in cycle ${cycle} at ${at}: its usage limit or credits are used up. ${done}, and their records stand. ` +
      "The session keeps running and keeps writing its heartbeat; a later cycle tries again.";
    refused = { cycle };
    rec.log("provider_refused", { cycle, at, message, ...(said ? { said: cleanNote(said) } : {}) });
  }

  async function attemptCycle(cycle, due) {
    rec.log("cycle_start", { cycle, due: iso(due) });
    try {
      const decision = governor?.decide({ cycle, total, now: Date.parse(now()) });
      if (decision && !decision.run) return throttled(cycle, decision.reason);
      const summary = toJsonData(await runCycle({ cycle, runId: `${sessionId}-c${cycle}` }));
      account(cycle, summary);
      // Stopped by the provider: neither a result nor a failed change.
      if (summary?.decision === "limit-hit") {
        sayRefused(cycle, summary.limitSaid);
        return throttled(cycle, "provider limit reached");
      }
      if (refused && summary?.usage?.some((use) => use.role === "build")) {
        rec.log("provider_back", { cycle, message: `The provider builds again as of cycle ${cycle}; it had refused since cycle ${refused.cycle}.` });
        refused = null;
      }
      return { cycle, ok: true, summary };
    } catch (err) {
      const message = String(err?.message ?? err);
      rec.log("cycle_failed", { cycle, message });
      return { cycle, ok: false, error: message };
    }
  }

  async function attemptPublish(cycle, entry) {
    try {
      return toJsonData(await afterCycle({ cycle, runId: `${sessionId}-c${cycle}`, entry }));
    } catch (err) {
      const message = String(err?.message ?? err);
      rec.log("publish_failed", { cycle, message });
      return { error: message };
    }
  }

  try {
    await holdAwake();
    const cycles = [];
    for (let k = 0; k < total; k += 1) {
      const cycle = k + 1;
      const due = startedAt + k * everyMs;
      const name = `cycle-${cycle}`;
      current = cycle;
      await waitUntil(due);
      await rec.step(name, () => watched(() => attemptCycle(cycle, due)));
      cycles.push(rec.get(name));
      if (afterCycle) await rec.step(`publish-${cycle}`, () => watched(() => attemptPublish(cycle, rec.get(name))));
    }

    await waitUntil(deadline);
    const endedAt = now();
    const failed = cycles.filter((entry) => !entry.ok).length;
    rec.log("session_end", { cycles: total, failed, endedAt, ...continuity() });
    rec.finish("done", { cycles: total, failed });

    return { sessionId, resumed: rec.resumed, cycles, endedAt };
  } finally {
    awake?.release?.();
  }
}
