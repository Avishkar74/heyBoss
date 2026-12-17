// Runs a unit of work repeatedly for a number of hours with nobody watching.
//
// The clock starts when the session is first created and a restart keeps it, so a killed
// session carries on with the cycles that are left. Finished cycles are never repeated. A
// cycle killed mid-way reruns with the same runId, so the work can resume its own record.
//
// An optional afterCycle hook runs after each cycle as a step of its own. Its failure is
// recorded and changes neither the cycle's result nor the schedule.
import path from "node:path";
import { createRunRecord } from "./runrecord.mjs";

const HOUR_MS = 3_600_000;
const MAX_SLEEP_MS = 30_000;

const iso = (ms) => new Date(ms).toISOString();
const isPositive = (value) => Number.isFinite(value) && value > 0;

// A result that is not JSON data throws here, inside the cycle, where it counts as a failed
// cycle. Left to the run record it would end the whole schedule.
function toJsonData(value) {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
}

export async function runSchedule({
  dir,
  sessionId,
  hours,
  everyMs,
  runCycle,
  afterCycle,
  now = () => new Date().toISOString(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  if (!isPositive(hours)) throw new TypeError("hours must be a positive number");
  if (!isPositive(everyMs)) throw new TypeError("everyMs must be a positive number");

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

  async function waitUntil(time) {
    let remaining = time - Date.parse(now());
    while (remaining > 0) {
      await sleep(Math.min(remaining, MAX_SLEEP_MS));
      remaining = time - Date.parse(now());
    }
  }

  async function attemptCycle(cycle, due) {
    rec.log("cycle_start", { cycle, due: iso(due) });
    try {
      const summary = toJsonData(await runCycle({ cycle, runId: `${sessionId}-c${cycle}` }));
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

  const cycles = [];
  for (let k = 0; k < total; k += 1) {
    const cycle = k + 1;
    const due = startedAt + k * everyMs;
    const name = `cycle-${cycle}`;
    await waitUntil(due);
    await rec.step(name, () => attemptCycle(cycle, due));
    cycles.push(rec.get(name));
    if (afterCycle) await rec.step(`publish-${cycle}`, () => attemptPublish(cycle, rec.get(name)));
  }

  await waitUntil(deadline);
  const endedAt = now();
  const failed = cycles.filter((entry) => !entry.ok).length;
  rec.log("session_end", { cycles: total, failed, endedAt });
  rec.finish("done", { cycles: total, failed });

  return { sessionId, resumed: rec.resumed, cycles, endedAt };
}
