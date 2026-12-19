// `doctor`: one pass over every prerequisite. A line is green only if this run observed the thing working.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdvisor, resolveLauncher } from "../agents/model-advisor.mjs";
import { createConnectionStore, isValidUserId } from "../report/connections.mjs";
import { loadEnvFile } from "../report/envfile.mjs";
import { run } from "../harness/util.mjs";
import { CHANNEL_CHECKS } from "./channels.mjs";
import { ENGINE_CHECKS } from "./engines.mjs";
import { PROJECT_CHECKS } from "./project.mjs";
import { STATUSES, HTTP_TIMEOUT_MS, clean, fail, isText } from "./result.mjs";

export const CHECKS = Object.freeze([...ENGINE_CHECKS, ...PROJECT_CHECKS, ...CHANNEL_CHECKS]);
export const GROUPS = Object.freeze([...new Set(CHECKS.map((check) => check.group))]);

export class DoctorUsageError extends Error {}

function createContext({ home, offline, probe, user }, deps) {
  const processEnv = deps.env ?? process.env;
  const fetch = deps.fetch ?? globalThis.fetch;
  const ctx = {
    home,
    offline,
    probe,
    user,
    processEnv,
    // Ids to judge in place of ops/nightshift.report.json: setup checks a candidate before it writes it.
    reportConfig: deps.reportConfig,
    env: processEnv,
    envError: false,
    secrets: [],
    fs: deps.fs ?? fs,
    homedir: deps.homedir ?? os.homedir(),
    now: deps.now ?? Date.now,
    run: deps.run ?? run,
    createAdvisor: deps.createAdvisor ?? createAdvisor,
    resolveLauncher: deps.resolveLauncher ?? resolveLauncher,
    fetch: offline
      ? async () => {
          throw new Error("offline");
        }
      : (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) }),
  };
  let store = deps.store;
  ctx.store = () => (store ??= createConnectionStore({ env: ctx.env }));
  try {
    ctx.env = (deps.loadEnvFile ?? loadEnvFile)(path.join(home, ".env.local"), processEnv);
  } catch {
    ctx.envError = true;
  }
  return ctx;
}

const internalError = (check, text) =>
  fail(
    `internal error in check ${check.id}: ${text}`,
    `run \`node ops/cli.mjs doctor --only ${check.group}\` again; if it repeats, report a bug in ops/doctor naming check ${check.id}`,
  );

const wellFormed = (outcome) =>
  STATUSES.includes(outcome?.status) && isText(outcome.detail) && (outcome.status === "ok" || isText(outcome.fix));

async function outcomeOf(check, ctx) {
  if (check.env && ctx.envError) {
    return fail(".env.local exists but cannot be read", `make ${path.join(ctx.home, ".env.local")} a readable text file`);
  }
  try {
    const outcome = await check.run(ctx);
    return wellFormed(outcome) ? outcome : internalError(check, "it returned no valid result");
  } catch {
    // The thrown text could carry anything, so it is not repeated.
    return internalError(check, "it threw an error");
  }
}

function summarize(results, strict) {
  const counts = Object.fromEntries(STATUSES.map((status) => [status, results.filter((r) => r.status === status).length]));
  const problems = [];
  if (counts.fail > 0) problems.push(`${counts.fail} failed`);
  if (counts.unchecked > 0) problems.push(`${counts.unchecked} not checked`);
  const verdict = problems.length === 0 ? "everything checked passed" : problems.join(", ");
  const message = `summary: ${counts.ok} ok, ${counts.fail} fail, ${counts.unchecked} unchecked, ${counts.off} off - ${verdict}`;
  const exitCode = counts.fail > 0 || (strict && counts.unchecked > 0) ? 1 : 0;
  return { counts, message, exitCode };
}

const nameOf = (r) => `${r.group}/${r.id}`;

const LINES = {
  ok: (r) => [`[ok] ${nameOf(r)}: ${r.detail}`],
  fail: (r) => [`[FAIL] ${nameOf(r)}: ${r.detail}`, `    fix: ${r.fix}`],
  unchecked: (r) => [`[not checked] ${nameOf(r)}: ${r.detail}`, `    to check: ${r.fix}`],
  off: (r) => [`[off] ${nameOf(r)}: not configured (optional) - ${r.fix}`],
};

export const renderText = ({ results, summary }) => [...results.flatMap((r) => LINES[r.status](r)), summary.message].join("\n");

/** Runs the chosen checks one after another. Returns { results, summary: { counts, message, exitCode } }. */
export async function diagnose(options, deps = {}) {
  const { only = [], strict = false, offline = false, probe = false, user } = options;
  const unknown = only.find((group) => !GROUPS.includes(group));
  if (unknown !== undefined) throw new DoctorUsageError(`unknown group for --only; valid groups: ${GROUPS.join(", ")}`);
  if (user !== undefined && !isValidUserId(user)) throw new DoctorUsageError("--user must be 1-128 characters of A-Z a-z 0-9 . _ @ -");
  const home = path.resolve(options.home);
  if (!(deps.fs ?? fs).existsSync(home)) throw new DoctorUsageError("--home must name an existing directory");

  const ctx = createContext({ home, offline, probe, user }, deps);
  const checks = (deps.checks ?? CHECKS).filter((check) => only.length === 0 || only.includes(check.group));
  const results = [];
  for (const check of checks) {
    const outcome = await outcomeOf(check, ctx);
    results.push({
      id: check.id,
      group: check.group,
      required: check.required,
      status: outcome.status,
      detail: clean(ctx, outcome.detail),
      fix: outcome.fix === null || outcome.fix === undefined ? null : clean(ctx, outcome.fix),
    });
  }
  return { results, summary: summarize(results, strict) };
}
