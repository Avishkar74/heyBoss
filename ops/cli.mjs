#!/usr/bin/env node
// Command line entry point: one run, the continuation of an interrupted run, or a schedule of runs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chores } from "./chores/index.mjs";
import { runChore } from "./harness/loop.mjs";
import { runSchedule } from "./harness/schedule.mjs";
import { readState, findUnfinished } from "./harness/runrecord.mjs";
import { createTirionBuilder } from "./harness/builder.mjs";
import { createSonarCloud } from "./harness/sonar.mjs";
import { strippedEnv } from "./harness/env.mjs";
import { verifyChain } from "./harness/attest.mjs";
import { startOmega } from "./agents/omega-agents.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `usage:
  node ops/cli.mjs run <chore> [--repo <dir>] [--run-id <id>]
  node ops/cli.mjs resume [<runId>] [--repo <dir>]
  node ops/cli.mjs schedule <chore> --hours <n> --every <90s|30m|2h|ms> [--repo <dir>] [--session <id>]
chores: ${Object.keys(chores).join(", ")}`;

const COMMANDS = {
  run: { handler: runCommand, flags: ["repo", "run-id"] },
  resume: { handler: resumeCommand, flags: ["repo"] },
  schedule: { handler: scheduleCommand, flags: ["repo", "hours", "every", "session"] },
};

// The chore name a schedule session carries in its own run record.
const SCHEDULE_RECORD = "schedule";
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 };
// Ids become directory and branch names, so they must not contain path separators.
const SAFE_ID = /^[A-Za-z0-9][\w.-]*$/;

class UsageError extends Error {}

let exitCode = 0;
try {
  const { handler, target, flags } = parseCommandLine(process.argv.slice(2));
  const repo = path.resolve(flags.repo ?? path.join(here, ".."));
  exitCode = await handler({ target, flags, repo, runsDir: path.join(repo, "runs") });
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`${error.message}\n${USAGE}`);
    exitCode = 2;
  } else {
    console.error(`run aborted: ${error?.message ?? error}`);
    exitCode = 1;
  }
}
process.exit(exitCode);

async function runCommand({ target, flags, repo, runsDir }) {
  const chore = knownChore(target);
  const runId = safeId(flags["run-id"] ?? `${timestamp()}-${chore}`);
  await runOne({ chore, runId, repo, runsDir });
  return 0;
}

async function resumeCommand({ target, repo, runsDir }) {
  const runId = target === undefined ? findUnfinished(runsDir) : safeId(target);
  if (runId === null) {
    console.error(`no unfinished run in ${runsDir}`);
    return 1;
  }
  const state = readState(path.join(runsDir, runId));
  if (!state) {
    console.error(`no run record for ${runId}`);
    return 1;
  }
  if (state.chore === SCHEDULE_RECORD) {
    console.error(`${runId} is a schedule; continue it with: schedule <chore> --hours <n> --every <duration> --session ${runId}`);
    return 1;
  }
  await runOne({ chore: knownChore(state.chore), runId, repo, runsDir });
  return 0;
}

async function scheduleCommand({ target, flags, repo, runsDir }) {
  const chore = knownChore(target);
  const hours = Number(flags.hours);
  if (!Number.isFinite(hours) || hours <= 0) throw new UsageError("--hours must be a positive number");
  const everyMs = parseDuration(flags.every);
  const sessionId = safeId(flags.session ?? `${timestamp()}-schedule-${chore}`);
  const dir = path.join(runsDir, sessionId);
  assertRecordIsFor(dir, sessionId, SCHEDULE_RECORD);

  console.log(`session ${sessionId}`);
  console.log(`session log: ${path.join(dir, "log.ndjson")}`);

  const { cycles } = await runSchedule({
    dir,
    sessionId,
    hours,
    everyMs,
    runCycle: async ({ runId }) => {
      const { decision, reason, resumed } = await runOne({ chore, runId, repo, runsDir });
      return { decision, reason, resumed };
    },
  });

  console.log(`\nsession ${sessionId}: ${cycles.length} cycle(s)`);
  for (const entry of cycles) console.log(`  ${describeCycle(entry)}`);
  return 0;
}

// One run from start to printed result. The caller decides what a failure means, so this never exits.
async function runOne({ chore, runId, repo, runsDir }) {
  const runDir = path.join(runsDir, runId);
  const attestFile = path.join(runsDir, "attestations.jsonl");
  assertRecordIsFor(runDir, runId, chore);

  const config = JSON.parse(fs.readFileSync(path.join(here, "nightshift.config.json"), "utf8"));
  // Read-only and anonymous: no token is read here. Analyses come from CI, and an absent analysis
  // fails the gate.
  const sonar = createSonarCloud({ projectKey: process.env.SONAR_PROJECT_KEY ?? config.sonar?.projectKey });
  const builder = createTirionBuilder({ ...config.tirion });
  const omega = await startOmega({ rootDir: path.join(runsDir, "omega"), limits: config.reviewer });
  try {
    const record = await runChore({
      chore: chores[chore](),
      repo,
      config,
      runId,
      attestFile,
      runDir,
      deps: { agents: omega, builder, sonar, env: strippedEnv() },
    });
    printRun(record, attestFile);
    return record;
  } finally {
    await omega.stop();
  }
}

function printRun(record, attestFile) {
  const { runId, decision, reason, resumed, candidate, commit, branch, gate, attestation, report } = record;
  console.log(`\nrun ${runId}: ${decision.toUpperCase()}: ${reason}`);
  console.log(`resumed: ${resumed ? "yes" : "no"}`);
  if (candidate) console.log(`candidate: ${candidate.title}`);
  if (commit) console.log(`commit:    ${commit}  ${decision === "accept" ? `(branch ${branch})` : "(discarded)"}`);
  for (const stage of gate?.stages ?? []) console.log(`  ${stage.status.padEnd(11)} ${stage.name}`);
  const chain = JSON.stringify(verifyChain(attestFile));
  console.log(`attestation #${attestation.seq} ${attestation.hash.slice(0, 16)}...  chain: ${chain}`);
  console.log(`report: ${report}`);
}

function describeCycle({ cycle, ok, summary, error }) {
  if (!ok) return `cycle ${cycle}: FAILED: ${error}`;
  return `cycle ${cycle}: ${summary.decision.toUpperCase()}: ${summary.reason}${summary.resumed ? " (resumed)" : ""}`;
}

// The run record does not compare chores itself, and one chore must not continue another's steps.
function assertRecordIsFor(dir, id, chore) {
  const state = readState(dir);
  if (state && state.chore !== chore) throw new Error(`${id} already belongs to ${state.chore}, not ${chore}`);
}

function parseCommandLine(argv) {
  const words = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) {
      words.push(argv[i]);
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new UsageError(`${argv[i]} needs a value`);
    flags[argv[i].slice(2)] = value;
    i += 1;
  }

  // A chore name on its own is short for "run <chore>".
  const command = Object.hasOwn(COMMANDS, words[0] ?? "") ? words.shift() : "run";
  const { handler, flags: allowed } = COMMANDS[command];
  const unknown = Object.keys(flags).find((name) => !allowed.includes(name));
  if (unknown !== undefined) throw new UsageError(`unknown option for ${command}: --${unknown}`);
  if (words.length > 1) throw new UsageError(`unexpected argument: ${words[1]}`);
  return { handler, target: words[0], flags };
}

function knownChore(name) {
  if (name === undefined) throw new UsageError("no chore given");
  if (!Object.hasOwn(chores, name)) throw new UsageError(`unknown chore or command: ${name}`);
  return name;
}

function safeId(id) {
  if (!SAFE_ID.test(id)) throw new UsageError(`invalid id: ${id}`);
  return id;
}

function parseDuration(text) {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)([smh])?$/.exec(text ?? "") ?? [];
  const ms = Number(amount) * (unit ? UNIT_MS[unit] : 1);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new UsageError("--every must be a positive duration such as 90s, 30m, 2h or a number of milliseconds");
  }
  return ms;
}

function timestamp() {
  return new Date().toISOString().replace(/\D/g, "").slice(0, 14);
}
