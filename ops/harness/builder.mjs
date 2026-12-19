import fs from "node:fs";
import path from "node:path";
import { run as runProcess, tail } from "./util.mjs";
import { strippedEnv } from "./env.mjs";
import { mentionsLimit } from "./budget.mjs";

// Builds the change by invoking the Tirion CLI in build mode inside the working copy.
// Each attempt is judged on exit code, timeout, and any output line beginning with "error:".

const ERROR_LINE = /^error:/m;

// Tirion prints one of two completion lines. Interactive:
// "<model> · N input and N output tokens · $C · session <id>".
// Non-interactive (`--mode build`), split on ", ":
// "tirion: completed in <time>, ..., <model>, N input and N output tokens, $C, session <id>".
// Cost and session may be absent. Every pattern is anchored, with bounded repeats, on short lines only.
const USAGE_LINE =
  /^\s{0,8}([\w.:-]{1,80}) · ([\d,]{1,20}) input and ([\d,]{1,20}) output tokens(?: · \$(\d{1,9}(?:\.\d{1,9})?))?(?: · session ([\w-]{1,80}))?\s{0,8}$/;
const MAX_USAGE_LINE = 400;
const SUMMARY_START = /^tirion: completed in [\dhms. ]{1,40}$/;
const SUMMARY_MODEL = /^[\w.:-]{1,80}$/;
const SUMMARY_TOKENS = /^([\d,]{1,20}) input and ([\d,]{1,20}) output tokens$/;
const SUMMARY_COST = /^\$(\d{1,9}(?:\.\d{1,9})?)$/;
const SUMMARY_SESSION = /^session ([\w-]{1,80})$/;

const toCount = (text) => Number(text.replaceAll(",", ""));

const usageOf = (model, input, output, cost, session) => ({
  model,
  input: toCount(input),
  output: toCount(output),
  costUsd: cost === undefined ? null : Number(cost),
  session: session ?? null,
});

function interactiveUsage(line) {
  const match = USAGE_LINE.exec(line);
  return match ? usageOf(...match.slice(1)) : null;
}

function summaryUsage(line) {
  const [start, ...parts] = line.trimEnd().split(", ");
  if (!SUMMARY_START.test(start)) return null;
  const at = parts.findIndex((part) => SUMMARY_TOKENS.test(part));
  if (at < 1 || !SUMMARY_MODEL.test(parts[at - 1])) return null;
  const rest = parts.slice(at + 1);
  const cost = SUMMARY_COST.exec(rest[0] ?? "")?.[1];
  if (cost !== undefined) rest.shift();
  const session = SUMMARY_SESSION.exec(rest[0] ?? "")?.[1];
  if (session !== undefined) rest.shift();
  if (rest.length > 0) return null;
  const [, input, output] = SUMMARY_TOKENS.exec(parts[at]);
  return usageOf(parts[at - 1], input, output, cost, session);
}

export function parseUsage(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].length > MAX_USAGE_LINE) continue;
    const usage = interactiveUsage(lines[i]) ?? summaryUsage(lines[i]);
    if (usage) return usage;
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

export const NO_TIRION_HOME = "no Tirion home found; set tirion.home in ops/nightshift.config.json or TIRION_HOME";
export const PLAN_UNAVAILABLE_HINT =
  "Tirion could not use the signed-in Claude plan; check that CLAUDE_CONFIG_DIR or tirion.claudeConfigDir points at the directory Claude Code signed in with.";
const PLAN_UNAVAILABLE = "plan is unavailable";
const MAX_ERROR_LENGTH = 300;

// Tirion keeps its configuration and sign-in in one directory, and the build child's own profile is
// empty, so it is told where that is. Only the path's existence is checked; nothing inside is opened.
function tirionHome({ home, baseEnv, platform, isDirectory }) {
  let candidate = home ?? baseEnv.TIRION_HOME;
  if (!candidate && platform === "win32") {
    const name = Object.keys(baseEnv).find((key) => key.toUpperCase() === "LOCALAPPDATA");
    if (name && baseEnv[name]) candidate = path.join(baseEnv[name], "tirion");
  }
  return candidate && path.isAbsolute(candidate) && isDirectory(candidate) ? candidate : null;
}

// Windows names are case-insensitive; a plain copy of the environment is not.
function envValue(baseEnv, wanted, platform) {
  if (platform !== "win32") return baseEnv[wanted];
  const name = Object.keys(baseEnv).find((key) => key.toUpperCase() === wanted);
  return name === undefined ? undefined : baseEnv[name];
}

// The plan sign-in lives in Claude Code's configuration directory, which the empty profile hides.
// Only the path's existence is checked; nothing inside is opened, listed or logged.
function claudeConfigPath({ claudeConfigDir, baseEnv, platform, isDirectory }) {
  const usable = (dir) => path.isAbsolute(dir) && isDirectory(dir);
  const named = claudeConfigDir ?? envValue(baseEnv, "CLAUDE_CONFIG_DIR", platform);
  if (named) return usable(named) ? named : null;
  const defaults = ["USERPROFILE", "HOME"]
    .map((name) => envValue(baseEnv, name, platform))
    .filter(Boolean)
    .map((profile) => path.join(profile, ".claude"));
  return defaults.find(usable) ?? null;
}

const directoryExists = (dir) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

// The first line that says what went wrong, for a one-sentence report.
function firstError(output, { timedOut, code }) {
  const lines = output.split(/\r?\n/);
  const line = lines.find((text) => text.startsWith("error:"));
  if (line) return line.slice(0, MAX_ERROR_LENGTH).trimEnd();
  if (timedOut) return "the build timed out";
  const last = lines.findLast((text) => text.trim() !== "");
  return last ? last.slice(0, MAX_ERROR_LENGTH).trim() : `the build exited with code ${code}`;
}

function buildExtraEnv({ provider, model, home, claudeDir }) {
  const extra = {};
  if (home) extra.TIRION_HOME = home;
  if (claudeDir) extra.CLAUDE_CONFIG_DIR = claudeDir;
  if (provider) extra.TIRION_BUILD_PROVIDER_PROFILE = provider;
  if (model) extra.TIRION_BUILD_BASE_MODEL = model;
  return extra;
}

export function createTirionBuilder({
  bin = "tirion",
  provider,
  model,
  reasoningEffort,
  home,
  claudeConfigDir,
  timeoutMs = 900000,
  attempts = 2,
  baseEnv = process.env,
  run = runProcess,
  platform = process.platform,
  isDirectory = directoryExists,
} = {}) {
  return {
    name: "tirion",
    async build({ prompt, cwd }) {
      const foundHome = tirionHome({ home, baseEnv, platform, isDirectory });
      const claudeDir = claudeConfigPath({ claudeConfigDir, baseEnv, platform, isDirectory });
      const env = strippedEnv(baseEnv, buildExtraEnv({ provider, model, home: foundHome, claudeDir }));
      const effort = reasoningEffort ? ["--reasoning-effort", reasoningEffort] : [];
      const args = ["-C", cwd, "--mode", "build", ...effort, "--prompt", prompt];
      const log = [];
      let usage = null;
      let error = null;
      // With no home the cause is named wherever the failure is read: the error and the attempt's text.
      const failure = (extra = {}) => ({
        ok: false,
        attempts: log,
        usage,
        error: foundHome ? error : `${error}; ${NO_TIRION_HOME}`,
        ...extra,
      });

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const result = await run(bin, args, { cwd, env, timeoutMs });
        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        const timedOut = Boolean(result.timedOut);
        const failed = result.code !== 0 || timedOut || ERROR_LINE.test(output);

        const planUnavailable = failed && failureText(output).includes(PLAN_UNAVAILABLE);
        const notes = [];
        if (failed && !foundHome) notes.push(NO_TIRION_HOME);
        if (planUnavailable) notes.push(PLAN_UNAVAILABLE_HINT);
        log.push({ attempt, code: result.code, timedOut, tail: [tail(output, 6), ...notes].join("\n") });
        usage = addUsage(usage, parseUsage(output));
        if (!failed) return { ok: true, attempts: log, usage };
        error = firstError(output, { timedOut, code: result.code });
        if (planUnavailable) error = `${error}; ${PLAN_UNAVAILABLE_HINT}`;
        // Trying again at once would meet the same limit.
        if (mentionsLimit(failureText(output))) return failure({ limitHit: true });
      }

      return failure();
    },
  };
}
