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
import { run } from "./harness/util.mjs";
import { verifyChain } from "./harness/attest.mjs";
import { startOmega } from "./agents/omega-agents.mjs";
import { buildMorningReport, renderMarkdown } from "./report/morning.mjs";
import { deliver, loadReportConfig } from "./report/notify.mjs";
import { loadEnvFile } from "./report/envfile.mjs";
import { telegram } from "./report/adapters/telegram.mjs";
import { dryRun } from "./report/adapters/dry-run.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `usage:
  node ops/cli.mjs run <chore> [--repo <dir>] [--run-id <id>]
  node ops/cli.mjs resume [<runId>] [--repo <dir>]
  node ops/cli.mjs schedule <chore> --hours <n> --every <90s|30m|2h|ms> [--repo <dir>] [--session <id>]
           [--publish <remote> [--publish-branch <name>]]
  node ops/cli.mjs report [--runs <dir>] [--since <iso>] [--until <iso>] [--to dry-run|telegram] [--out <dir>] [--repo <dir>]
chores: ${Object.keys(chores).join(", ")}`;

const COMMANDS = {
  run: { handler: runCommand, flags: ["repo", "run-id"] },
  resume: { handler: resumeCommand, flags: ["repo"] },
  schedule: { handler: scheduleCommand, flags: ["repo", "hours", "every", "session", "publish", "publish-branch"] },
  report: { handler: reportCommand, flags: ["repo", "runs", "since", "until", "to", "out"] },
};

const REPORT_TARGETS = ["dry-run", "telegram"];

// The chore name a schedule session carries in its own run record.
const SCHEDULE_RECORD = "schedule";
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 };
// Ids become directory and branch names, so they must not contain path separators.
const SAFE_ID = /^[A-Za-z0-9][\w.-]*$/;
const PROTECTED_BRANCH = /^(main|master)$/i;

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
  const remote = flags.publish;
  if (remote === undefined && flags["publish-branch"] !== undefined) {
    throw new UsageError("--publish-branch needs --publish");
  }
  // A name, not a URL: a URL could carry a credential into the published log.
  if (remote !== undefined && !SAFE_ID.test(remote)) throw new UsageError("--publish must be the name of a git remote");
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
    afterCycle:
      remote === undefined
        ? undefined
        : ({ cycle, entry }) => publishCycle({ repo, sessionId, remote, branchFlag: flags["publish-branch"], cycle, entry }),
  });

  console.log(`\nsession ${sessionId}: ${cycles.length} cycle(s)`);
  for (const entry of cycles) console.log(`  ${describeCycle(entry)}`);
  return 0;
}

// Builds the morning report, prints it, and delivers it. A missing credential is not a failure:
// only a delivery that was attempted and failed gives exit code 1.
async function reportCommand({ target, flags, repo, runsDir }) {
  if (target !== undefined) throw new UsageError(`unexpected argument: ${target}`);
  const to = flags.to ?? "dry-run";
  if (!REPORT_TARGETS.includes(to)) throw new UsageError(`--to must be one of: ${REPORT_TARGETS.join(", ")}`);
  if (flags.out !== undefined && to !== "dry-run") throw new UsageError("--out applies only to --to dry-run");
  const since = isoFlag(flags, "since");
  const until = isoFlag(flags, "until");
  const runs = path.resolve(flags.runs ?? runsDir);

  const env = loadEnvFile(path.join(repo, ".env.local"));
  const config = loadReportConfig(path.join(here, "nightshift.report.json"));
  const report = buildMorningReport({ runsDir: runs, attestationsFile: path.join(runs, "attestations.jsonl"), since, until });
  process.stdout.write(renderMarkdown(report));

  const real = telegram({ chatId: config.telegram.chatId });
  let notifier = real;
  if (to === "dry-run") {
    notifier = dryRun(real, { outDir: path.resolve(flags.out ?? path.join(runs, "morning")) });
  } else {
    const { ok, missing } = real.check(env);
    if (!ok) {
      console.log(`\ndeliver ${real.name}: not configured, missing ${missing.join(", ")}`);
      return 0;
    }
  }

  const results = await deliver(report, [notifier], { env, journal: path.join(runs, "morning", "deliveries.jsonl") });
  console.log("");
  for (const { name, status, reason } of results) console.log(`deliver ${name}: ${status}${reason ? `: ${reason}` : ""}`);
  if (to === "dry-run") console.log(`dry-run files: ${notifier.outDir}`);
  return results.some((r) => r.status === "failed") ? 1 : 0;
}

function isoFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (Number.isNaN(Date.parse(value))) throw new UsageError(`--${name} must be an ISO date or time`);
  return value;
}

// Publishes the session log and prints one line about it. A failure is rethrown for the schedule to record.
async function publishCycle({ cycle, ...options }) {
  try {
    const result = await commitAndPush({ cycle, ...options });
    const what = result.committed ? result.commit.slice(0, 12) : `${result.commit.slice(0, 12)} (nothing new to commit)`;
    console.log(`publish ${cycle}: ${what} -> ${result.remote}/${result.branch}`);
    return result;
  } catch (error) {
    console.log(`publish ${cycle}: FAILED: ${error.message.replace(/\s+/g, " ")}`);
    throw error;
  }
}

async function commitAndPush({ repo, sessionId, remote, branchFlag, cycle, entry }) {
  // Checked before anything is written, so a refused branch leaves the repository as it was.
  const name = branchFlag ?? (await git(repo, ["symbolic-ref", "--short", "HEAD"]));
  const branch = name.replace(/^(refs\/)?heads\//, "");
  if (PROTECTED_BRANCH.test(branch)) throw new Error(`refusing to publish to protected branch ${branch}`);
  await git(repo, ["check-ref-format", `refs/heads/${branch}`]);

  const paths = [`runs/${sessionId}`];
  // Per-cycle run folders of this session only: runs/<sessionId>-c<N>, N digits.
  const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cycleDir = new RegExp(`^${escapedId}-c\\d+$`);
  const runsRoot = path.join(repo, "runs");
  const cycleDirs = fs.existsSync(runsRoot)
    ? fs.readdirSync(runsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && cycleDir.test(d.name))
        .map((d) => `runs/${d.name}`)
        .sort()
    : [];
  paths.push(...cycleDirs);
  if (fs.existsSync(path.join(repo, "runs", "attestations.jsonl"))) paths.push("runs/attestations.jsonl");
  await git(repo, ["add", "-f", "--", ...paths]);
  const committed = (await git(repo, ["diff", "--cached", "--name-only", "--", ...paths])) !== "";
  if (committed) {
    const outcome = entry.ok ? entry.summary.decision : "FAILED";
    const message = `log: ${sessionId} cycle ${cycle} ${outcome} ${new Date().toISOString()}`;
    // The paths keep anything else that happens to be staged out of this commit.
    await git(repo, ["commit", "-q", "-m", message, "--", ...paths]);
  }
  const commit = await git(repo, ["rev-parse", "HEAD"]);
  // Pushed even with nothing to commit: an earlier push may have failed or been cut short.
  await git(repo, ["push", remote, `HEAD:refs/heads/${branch}`]);
  return { remote, branch, commit, committed };
}

// Runs git with the user's own configuration and credentials; throws on a non-zero exit.
async function git(cwd, args) {
  // Nobody is there to answer a credential prompt, so git must fail instead of asking.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const result = await run("git", args, { cwd, env });
  if (result.code !== 0) {
    const detail = result.timedOut ? "timed out" : result.stderr.trim() || result.stdout.trim() || args.slice(1).join(" ");
    // The message ends up in the published log, and a remote's URL may hold a credential.
    throw new Error(`git ${args[0]} failed: ${detail}`.replace(/:\/\/[^\s/@]+@/g, "://"));
  }
  return result.stdout.trim();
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
