// The run budget: the model policy of a run, its measured token use, and a governor that decides
// before each cycle whether a model may be spent on it.
//
// The plan percentage cannot be read by any program here. The governor never invents an allowance:
// it counts the tokens it saw, and takes percentages only from a snapshot file that a person or an
// assistant writes. It never changes when a session ends; it only decides what a cycle does.
import fs from "node:fs";

export const DEFAULT_RUN_MODEL = "claude-sonnet-5-5";
export const DEFAULT_REASONING_EFFORT = "medium";
export const NOT_RECORDED = "not recorded";

const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const MODEL_NAME = /^[\w.:-]{1,80}$/;
const FORBIDDEN_MODEL = /opus/i;

// How a provider says that it will not serve this account for now: a plan window that is full, or credits that ran out.
const LIMIT_PHRASE =
  /usage limit|limit reached|rate limit|resets? (?:at|in|\d)|hit your (?:\w+ )?limit|credit balance|insufficient (?:credits?|quota)|quota exceeded|out of (?:\w+ )?(?:usage|credits?)\b/i;

export const mentionsLimit = (text) => LIMIT_PHRASE.test(String(text ?? ""));

// The models and effort a run will use, and the one sentence that stops it when they break the policy.
export function modelPolicy(config) {
  const advisorModel = config?.advisor?.model ?? DEFAULT_RUN_MODEL;
  const tirionModel = config?.tirion?.model ?? DEFAULT_RUN_MODEL;
  const reasoningEffort = config?.tirion?.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  const policy = { advisorModel, tirionModel, reasoningEffort, problem: null };
  const refuse = (what) => `The run will not start because ${what} in nightshift.config.json breaks the model policy (no Opus inside a run).`;
  for (const [key, model] of [["advisor.model", advisorModel], ["tirion.model", tirionModel]]) {
    if (typeof model !== "string" || !MODEL_NAME.test(model) || FORBIDDEN_MODEL.test(model)) {
      return { ...policy, problem: refuse(key) };
    }
  }
  if (!EFFORTS.has(reasoningEffort)) return { ...policy, problem: refuse("tirion.reasoningEffort") };
  return policy;
}

const DEFAULTS = {
  weeklyCeilingPercent: 90,
  fiveHourCeilingPercent: 90,
  measureMs: 3_600_000,
  snapshotMaxAgeMs: 5_400_000,
  snapshotFile: ".nightshift/usage-snapshot.json",
  assumedPercentPerMillionTokens: null,
  minModelCycles: 2,
  limitBackoffMs: 900_000,
};

export const budgetSettings = (block) => ({ ...DEFAULTS, ...block });

// How far ahead of the clock a snapshot may be stamped before it is not believed.
const CLOCK_SKEW_MS = 300_000;

const iso = (ms) => new Date(ms).toISOString();
const isPercent = (value) => Number.isFinite(value) && value >= 0;
const timeOf = (value) => (typeof value === "string" ? Date.parse(value) : Number.NaN);
const count = (value) => Math.round(value).toLocaleString("en-US");
const tenth = (value) => Math.round(value * 10) / 10;
const stamp = (value) => (Number.isFinite(timeOf(value)) ? iso(timeOf(value)) : null);

export function readSnapshot({ file, now, maxAgeMs, readFile = (f) => fs.readFileSync(f, "utf8") }) {
  let data;
  try {
    data = JSON.parse(readFile(file));
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "unreadable" };
  }
  const takenAt = timeOf(data?.takenAt);
  if (!Number.isFinite(takenAt) || takenAt > now + CLOCK_SKEW_MS) return { status: "unreadable" };
  if (!isPercent(data.weeklyPercentUsed) || !isPercent(data.fiveHourPercentUsed)) return { status: "unreadable" };
  if (now - takenAt > maxAgeMs) return { status: "stale", takenAt: iso(takenAt) };
  return {
    status: "ok",
    takenAt: iso(takenAt),
    weeklyPercentUsed: data.weeklyPercentUsed,
    weeklyResetsAt: stamp(data.weeklyResetsAt),
    fiveHourPercentUsed: data.fiveHourPercentUsed,
    fiveHourResetsAt: stamp(data.fiveHourResetsAt),
    source: typeof data.source === "string" ? data.source.slice(0, 200) : null,
  };
}

const WINDOWS = [
  { name: "weekly", key: "weekly", ceiling: "weeklyCeilingPercent" },
  { name: "five-hour", key: "fiveHour", ceiling: "fiveHourCeilingPercent" },
];

// `n` of the listed cycle numbers, spread evenly and starting with the first.
function spread(cycles, n) {
  const picked = [];
  for (let i = 0; i < n; i += 1) picked.push(cycles[Math.floor((i * cycles.length) / n)]);
  return picked;
}

export function createGovernor({ budget, snapshotFile, readFile } = {}) {
  const settings = budgetSettings(budget);
  const file = snapshotFile ?? settings.snapshotFile;

  let session = null;
  // Everything below is rebuilt from the session log, so a restart keeps what was decided.
  const usage = new Map(); // "cycle/role" -> entry, so a rerun cycle is counted once
  const decisions = new Map();
  const checks = new Map();
  let projected = false;
  let plan = null;
  let block = null;
  let backoffUntil = 0;

  function replay(entry) {
    if (entry.event === "model_usage") usage.set(`${entry.cycle}/${entry.role}`, entry);
    else if (entry.event === "usage_check") checks.set(entry.checkpoint, entry.snapshot);
    else if (entry.event === "usage_projection") projected = true;
    else if (entry.event === "throttle_plan") plan = { from: entry.fromCycle, run: new Set(entry.runCycles), reason: entry.reason };
    else if (entry.event === "throttle_decision") decisions.set(entry.cycle, { run: entry.run, reason: entry.reason });
    else if (entry.event === "ceiling_block") block = { window: entry.window, percent: entry.percent, until: entry.until };
    else if (entry.event === "ceiling_clear") block = null;
    else if (entry.event === "limit_hit") backoffUntil = Math.max(backoffUntil, timeOf(entry.until) || 0);
  }

  function begin({ startedAt, spanMs, everyMs, total, log, entries = [] }) {
    session = { startedAt, spanMs, everyMs, total, log };
    for (const entry of entries) replay(entry);
  }

  function totals() {
    let input = 0;
    let output = 0;
    let unrecorded = 0;
    const cycles = new Set();
    const counted = new Set();
    for (const entry of usage.values()) {
      cycles.add(entry.cycle);
      if (Number.isFinite(entry.input) && Number.isFinite(entry.output)) {
        input += entry.input;
        output += entry.output;
        counted.add(entry.cycle);
      } else {
        unrecorded += 1;
      }
    }
    return { input, output, unrecorded, modelCycles: cycles.size, countedCycles: counted.size };
  }

  const snapshotAt = (now) => readSnapshot({ file, now, maxAgeMs: settings.snapshotMaxAgeMs, readFile });

  // Percent per million tokens and the current percentage, for each window where both can be had.
  function calibrate(snapshot) {
    const used = totals();
    const millions = (used.input + used.output) / 1e6;
    const first = checks.get("start");
    const out = {};
    for (const { key } of WINDOWS) {
      const field = `${key}PercentUsed`;
      let perMillion = null;
      let source = null;
      const twoSnapshots = first?.status === "ok" && snapshot.status === "ok" && timeOf(snapshot.takenAt) > timeOf(first.takenAt);
      if (twoSnapshots && millions > 0 && snapshot[field] > first[field]) {
        perMillion = (snapshot[field] - first[field]) / millions;
        source = "snapshots";
      } else if (isPercent(settings.assumedPercentPerMillionTokens) && settings.assumedPercentPerMillionTokens > 0) {
        perMillion = settings.assumedPercentPerMillionTokens;
        source = "assumed";
      }
      let base = null;
      if (snapshot.status === "ok") base = snapshot[field];
      else if (first?.status === "ok" && perMillion !== null) base = first[field] + perMillion * millions;
      if (perMillion !== null && base !== null && used.countedCycles > 0) {
        const perCycle = (perMillion * millions) / used.countedCycles;
        const resetsAt = timeOf((snapshot.status === "ok" ? snapshot : first)?.[`${key}ResetsAt`]);
        out[key] = { perMillion, perCycle, base, source, resetsAt };
      }
    }
    return out;
  }

  function check(checkpoint, snapshot) {
    const used = totals();
    checks.set(checkpoint, snapshot);
    const label = checkpoint === "start" ? "Start check" : "Halfway check";
    const message =
      snapshot.status === "ok"
        ? `${label}: ${snapshot.weeklyPercentUsed}% of the weekly and ${snapshot.fiveHourPercentUsed}% of the five-hour limit were used at ${snapshot.takenAt} (from the snapshot file).`
        : `${label}: the usage snapshot is ${snapshot.status}, so the plan percentage is not known.`;
    session.log("usage_check", {
      checkpoint,
      snapshot,
      tokensSoFar: { input: used.input, output: used.output },
      modelCyclesSoFar: used.modelCycles,
      message,
    });
  }

  function project(cycle, now, snapshot) {
    projected = true;
    const used = totals();
    const elapsed = now - session.startedAt;
    const scale = session.spanMs / elapsed;
    const calibration = calibrate(snapshot);
    const remaining = session.total - cycle + 1;
    const percent = {};
    const parts = [];
    for (const { name, key } of WINDOWS) {
      const window = calibration[key];
      if (!window) continue;
      const projectedEnd = tenth(window.base + window.perCycle * remaining);
      percent[key] = { perMillion: tenth(window.perMillion), projectedEnd, calibration: window.source };
      parts.push(`about ${projectedEnd}% of the ${name} limit`);
    }
    const first = settings.measureMs === 3_600_000 ? "First hour" : `First ${tenth(settings.measureMs / 60_000)} minutes`;
    const tail = parts.length
      ? `if every remaining cycle runs, the session ends at ${parts.join(" and ")}`
      : "percentage projection not computable: no calibration";
    const missing = used.unrecorded > 0 ? ` (${used.unrecorded} model turn(s) had no recorded tokens, so these are lower bounds)` : "";
    const message =
      `${first}: ${used.modelCycles} model cycles used ${count(used.input)} input and ${count(used.output)} output tokens${missing}; ` +
      `at this rate ${tenth(session.spanMs / 3_600_000)} hours would use about ${count(used.input * scale)} input and ` +
      `${count(used.output * scale)} output tokens (projection, not a measurement of the plan percentage); ${tail}.`;
    session.log("usage_projection", {
      elapsedMs: elapsed,
      modelCycles: used.modelCycles,
      input: used.input,
      output: used.output,
      projectedInput: Math.round(used.input * scale),
      projectedOutput: Math.round(used.output * scale),
      percent: parts.length ? percent : null,
      message,
    });
  }

  // The largest number of remaining cycles that stays under both ceilings, spread over the time left.
  function replan(cycle, now, snapshot) {
    const calibration = calibrate(snapshot);
    const { weekly, fiveHour } = calibration;
    if (!weekly && !fiveHour) return;
    const remaining = [];
    for (let k = cycle; k <= session.total; k += 1) remaining.push(k);
    const due = (k) => Math.max(now, session.startedAt + (k - 1) * session.everyMs);
    const fits = (window, ceiling, base) => Math.max(0, Math.floor((ceiling - base) / window.perCycle + 1e-9));

    // A five-hour window that resets during the session starts again from zero after the reset.
    let segments = [{ cycles: remaining, cap: remaining.length }];
    if (fiveHour) {
      const reset = fiveHour.resetsAt > now ? fiveHour.resetsAt : Number.POSITIVE_INFINITY;
      segments = [
        { cycles: remaining.filter((k) => due(k) < reset), base: fiveHour.base },
        { cycles: remaining.filter((k) => due(k) >= reset), base: 0 },
      ].filter((s) => s.cycles.length > 0);
      for (const s of segments) s.cap = Math.min(s.cycles.length, fits(fiveHour, settings.fiveHourCeilingPercent, s.base));
    }
    const fiveHourTotal = segments.reduce((sum, s) => sum + s.cap, 0);
    // A weekly reset inside the session is not counted on.
    let allowed = weekly ? Math.min(fiveHourTotal, fits(weekly, settings.weeklyCeilingPercent, weekly.base)) : fiveHourTotal;
    const floor = Math.min(remaining.length, Math.max(0, settings.minModelCycles - totals().modelCycles));

    let run;
    if (allowed < floor) {
      allowed = floor;
      run = spread(remaining, floor);
    } else {
      const shares = segments.map((s) => (fiveHourTotal === 0 ? 0 : Math.floor((s.cap * allowed) / fiveHourTotal)));
      let left = allowed - shares.reduce((sum, n) => sum + n, 0);
      for (let i = 0; left > 0 && i < segments.length; i += 1) {
        const extra = Math.min(left, segments[i].cap - shares[i]);
        shares[i] += extra;
        left -= extra;
      }
      run = segments.flatMap((s, i) => spread(s.cycles, shares[i]));
    }

    const throttled = allowed < remaining.length;
    // Nothing to say while everything fits and nothing was held back before.
    if (!throttled && plan === null) return;
    const reason = `projected use would pass a ceiling: ${allowed} of the ${remaining.length} remaining cycles may use a model`;
    plan = { from: cycle, run: new Set(run), reason };
    session.log("throttle_plan", { fromCycle: cycle, remaining: remaining.length, runCycles: run, reason });
  }

  function updateBlock(now, snapshot) {
    if (snapshot.status === "ok") {
      let found = null;
      for (const { name, key, ceiling } of WINDOWS) {
        const percent = snapshot[`${key}PercentUsed`];
        const until = snapshot[`${key}ResetsAt`];
        if (percent < settings[ceiling] || (until !== null && timeOf(until) <= now)) continue;
        // Of two full windows, the one that resets later governs.
        if (found === null || until === null || (found.until !== null && until > found.until)) {
          found = { window: name, percent, until };
        }
      }
      if (found && (block?.window !== found.window || block.until !== found.until)) {
        const until = found.until ?? "a newer snapshot shows room";
        session.log("ceiling_block", { ...found, message: `No model cycles until ${until}: ${found.percent}% of the ${found.window} limit is used.` });
      } else if (!found && block) {
        session.log("ceiling_clear", { window: block.window });
      }
      block = found;
    } else if (block?.until && timeOf(block.until) <= now) {
      session.log("ceiling_clear", { window: block.window });
      block = null;
    }
  }

  function verdict(cycle, now) {
    if (backoffUntil > now) return { run: false, reason: `provider limit reached; waiting until ${iso(backoffUntil)}` };
    if (block) {
      const until = block.until ? ` until ${block.until}` : "";
      return { run: false, reason: `${block.window} use ${block.percent}% is at or over its ceiling${until}` };
    }
    if (plan && cycle >= plan.from && !plan.run.has(cycle)) return { run: false, reason: plan.reason };
    return { run: true, reason: "within budget" };
  }

  function decide({ cycle, total, now }) {
    if (session === null) throw new Error("the governor was not started");
    session.total = total;
    // A decision already logged stands: the cycle it was made for may have been cut short.
    if (decisions.has(cycle)) return decisions.get(cycle);

    const snapshot = snapshotAt(now);
    const elapsed = now - session.startedAt;
    let recheck = false;
    if (!checks.has("start")) {
      check("start", snapshot);
    } else if (!checks.has("halfway") && elapsed >= session.spanMs / 2) {
      check("halfway", snapshot);
      recheck = true;
    }
    if (!projected && elapsed >= settings.measureMs) {
      project(cycle, now, snapshot);
      recheck = true;
    }
    updateBlock(now, snapshot);
    if (recheck) replan(cycle, now, snapshot);

    const decision = verdict(cycle, now);
    decisions.set(cycle, decision);
    session.log("throttle_decision", { cycle, ...decision });
    return decision;
  }

  function noteUsage(cycle, entry) {
    usage.set(`${cycle}/${entry.role}`, { ...entry, cycle });
  }

  // How long to hold off after the provider said its limit was reached.
  function noteLimit(now) {
    const snapshot = snapshotAt(now);
    let until = now + settings.limitBackoffMs;
    if (snapshot.status === "ok") {
      const weeklyFull = snapshot.weeklyPercentUsed >= 100;
      const reset = timeOf(weeklyFull ? snapshot.weeklyResetsAt : snapshot.fiveHourResetsAt);
      if (reset > now) until = reset;
    }
    backoffUntil = Math.max(backoffUntil, until);
    return backoffUntil;
  }

  // The snapshot the session started with: the one already logged, else the file as it is now.
  const startPosition = (now) => checks.get("start") ?? snapshotAt(now);

  return { begin, decide, noteUsage, noteLimit, startPosition };
}
