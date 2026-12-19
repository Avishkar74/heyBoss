import { run as runProcess, tail } from "./util.mjs";
import { strippedEnv } from "./env.mjs";
import { mentionsLimit } from "./budget.mjs";

// Builds the change by invoking the Tirion CLI in build mode inside the working copy.
// Each attempt is judged on exit code, timeout, and any output line beginning with "error:".

const ERROR_LINE = /^error:/m;

// Tirion's completion line: "<model> · N input and N output tokens · $C · session <id>".
// Anchored, with bounded repeats, and only tried on short lines.
const USAGE_LINE =
  /^\s{0,8}([\w.:-]{1,80}) · ([\d,]{1,20}) input and ([\d,]{1,20}) output tokens(?: · \$(\d{1,9}(?:\.\d{1,9})?))?(?: · session ([\w-]{1,80}))?\s{0,8}$/;
const MAX_USAGE_LINE = 400;

const toCount = (text) => Number(text.replaceAll(",", ""));

export function parseUsage(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].length <= MAX_USAGE_LINE ? USAGE_LINE.exec(lines[i]) : null;
    if (!match) continue;
    const [, model, input, output_, cost, session] = match;
    return {
      model,
      input: toCount(input),
      output: toCount(output_),
      costUsd: cost === undefined ? null : Number(cost),
      session: session ?? null,
    };
  }
  return null;
}

// Attempts are all paid for, so their counts add up; the names are the last attempt's.
function addUsage(total, next) {
  if (!total || !next) return next ?? total;
  const costUsd = total.costUsd === null || next.costUsd === null ? null : total.costUsd + next.costUsd;
  return { ...next, input: total.input + next.input, output: total.output + next.output, costUsd };
}

// Only where a failure is reported, not anywhere in what the model wrote.
function failureText(output) {
  const errors = output.split(/\r?\n/).filter((line) => line.startsWith("error:"));
  return [...errors, tail(output, 5)].join("\n");
}

function buildExtraEnv({ provider, model }) {
  const extra = {};
  if (provider) extra.TIRION_BUILD_PROVIDER_PROFILE = provider;
  if (model) extra.TIRION_BUILD_BASE_MODEL = model;
  return extra;
}

export function createTirionBuilder({
  bin = "tirion",
  provider,
  model,
  reasoningEffort,
  timeoutMs = 900000,
  attempts = 2,
  baseEnv = process.env,
  run = runProcess,
} = {}) {
  return {
    name: "tirion",
    async build({ prompt, cwd }) {
      const env = strippedEnv(baseEnv, buildExtraEnv({ provider, model }));
      const effort = reasoningEffort ? ["--reasoning-effort", reasoningEffort] : [];
      const args = ["-C", cwd, "--mode", "build", ...effort, "--prompt", prompt];
      const log = [];
      let usage = null;

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const result = await run(bin, args, { cwd, env, timeoutMs });
        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        const timedOut = Boolean(result.timedOut);
        const failed = result.code !== 0 || timedOut || ERROR_LINE.test(output);

        log.push({ attempt, code: result.code, timedOut, tail: tail(output, 6) });
        usage = addUsage(usage, parseUsage(output));
        if (!failed) return { ok: true, attempts: log, usage };
        // Trying again at once would meet the same limit.
        if (mentionsLimit(failureText(output))) return { ok: false, attempts: log, usage, limitHit: true };
      }

      return { ok: false, attempts: log, usage };
    },
  };
}
