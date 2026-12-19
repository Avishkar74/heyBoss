#!/usr/bin/env node
// A dry run of the run budget: the real schedule and governor on a fake clock, with invented usage.
// It calls no model and no network, and writes only to a temporary directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGovernor } from "./harness/budget.mjs";
import { runSchedule } from "./harness/schedule.mjs";

export const SIM_START = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR_MS = 3_600_000;

// `snapshot(state)` returns the snapshot file's content, or null for no file. `outcome(cycle)` may
// replace what a cycle returns. `dieAfter` ends the process-like run after that cycle.
export async function simulate({
  cycles = 12,
  hours = 6,
  weeklyStart = 26,
  fiveHourStart = 0,
  perCyclePercent = 1.2,
  fiveHourPerCyclePercent = perCyclePercent,
  inputPerCycle = 90_000,
  outputPerCycle = 10_000,
  budget = {},
  governed = true,
  snapshot,
  outcome,
  dieAfter,
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ns-budget-sim-")), "session"),
  clock = { t: SIM_START },
} = {}) {
  const state = { now: clock.t, weekly: weeklyStart, fiveHour: fiveHourStart };
  const usual = () => ({
    takenAt: new Date(clock.t).toISOString(),
    weeklyPercentUsed: state.weekly,
    fiveHourPercentUsed: state.fiveHour,
    source: "simulated",
  });
  const readFile = () => {
    state.now = clock.t;
    const content = snapshot ? snapshot({ ...state, usual: usual() }) : usual();
    if (content === null) throw Object.assign(new Error("no snapshot"), { code: "ENOENT" });
    return typeof content === "string" ? content : JSON.stringify(content);
  };
  const ran = [];
  let dying = false;
  const result = await runSchedule({
    dir,
    sessionId: "sim",
    hours,
    everyMs: (hours * HOUR_MS) / cycles,
    governor: governed ? createGovernor({ budget, snapshotFile: "simulated", readFile }) : undefined,
    now: () => new Date(clock.t).toISOString(),
    sleep: async (ms) => {
      if (dying) throw new Error("killed");
      clock.t += ms;
    },
    runCycle: async ({ cycle }) => {
      ran.push(cycle);
      if (cycle === dieAfter) dying = true;
      const replaced = outcome?.(cycle);
      if (replaced) return replaced;
      const add = (a, b) => Math.round((a + b) * 1000) / 1000;
      state.weekly = add(state.weekly, perCyclePercent);
      state.fiveHour = add(state.fiveHour, fiveHourPerCyclePercent);
      return { decision: "simulated", usage: [{ role: "build", input: inputPerCycle, output: outputPerCycle }] };
    },
  }).catch((error) => {
    if (!dying) throw error;
    return null;
  });
  const events = fs
    .readFileSync(path.join(dir, "log.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { result, ran, events, dir, clock, weekly: state.weekly, fiveHour: state.fiveHour };
}

const FLAGS = {
  cycles: "cycles",
  hours: "hours",
  "weekly-start": "weeklyStart",
  "five-hour-start": "fiveHourStart",
  "per-cycle-percent": "perCyclePercent",
  "five-hour-per-cycle-percent": "fiveHourPerCyclePercent",
  "input-per-cycle": "inputPerCycle",
  "output-per-cycle": "outputPerCycle",
};
const BUDGET_FLAGS = {
  "weekly-ceiling": "weeklyCeilingPercent",
  "five-hour-ceiling": "fiveHourCeilingPercent",
  "min-model-cycles": "minModelCycles",
};

function parse(argv) {
  const options = { budget: {} };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].slice(2);
    const value = Number(argv[i + 1]);
    const known = Object.hasOwn(FLAGS, name) || Object.hasOwn(BUDGET_FLAGS, name);
    if (!argv[i].startsWith("--") || !known || !Number.isFinite(value) || value < 0) {
      throw new Error(`usage: node ops/budget-sim.mjs [${[...Object.keys(FLAGS), ...Object.keys(BUDGET_FLAGS)].map((f) => `--${f} <n>`).join("] [")}]`);
    }
    if (Object.hasOwn(FLAGS, name)) options[FLAGS[name]] = value;
    else options.budget[BUDGET_FLAGS[name]] = value;
  }
  return options;
}

async function main(argv) {
  const { events, ran, dir, weekly, fiveHour } = await simulate(parse(argv));
  for (const event of events) {
    if (event.event === "usage_check" || event.event === "usage_projection" || event.event === "ceiling_block") {
      console.log(event.message);
    } else if (event.event === "throttle_plan") {
      console.log(`plan from cycle ${event.fromCycle}: run ${event.runCycles.join(", ") || "none"} (${event.reason})`);
    } else if (event.event === "throttle_decision") {
      console.log(`cycle ${event.cycle}: ${event.run ? "run" : "throttle"}: ${event.reason}`);
    }
  }
  console.log(`${ran.length} model cycle(s); simulated end: weekly ${weekly.toFixed(1)}%, five-hour ${fiveHour.toFixed(1)}%`);
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
