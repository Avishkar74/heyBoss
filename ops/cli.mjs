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
import { createAdvisor } from "./agents/model-advisor.mjs";
import { buildMorningReport, renderMarkdown } from "./report/morning.mjs";
import { ENV, deliver, loadReportConfig, redactReport } from "./report/notify.mjs";
import { loadEnvFile } from "./report/envfile.mjs";
import { telegram } from "./report/adapters/telegram.mjs";
import { dryRun } from "./report/adapters/dry-run.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `usage:
  node ops/cli.mjs run <chore> [--repo <dir>] [--run-id <id>] [--rules-only]
  node ops/cli.mjs resume [<runId>] [--repo <dir>] [--rules-only]
  node ops/cli.mjs schedule <chore> --hours <n> --every <90s|30m|2h|ms> [--repo <dir>] [--session <id>]
           [--publish <remote> [--publish-branch <name>]] [--rules-only]
  node ops/cli.mjs report [--runs <dir>] [--since <iso>] [--until <iso>] [--to <target>[,<target>...]] [--test] [--out <dir>] [--json <file>] [--repo <dir>]
           targets: dry-run (default), telegram; --test sends one test line instead of the report
chores: ${Object.keys(chores).join(", ")}`;

const COMMANDS = {
  run: { handler: runCommand, flags: ["repo", "run-id", "rules-only"] },
  resume: { handler: resumeCommand, flags: ["repo", "rules-only"] },
  schedule: {
    handler: scheduleCommand,
    flags: ["repo", "hours", "every", "session", "publish", "publish-branch", "rules-only"],
  },
  report: { handler: reportCommand, flags: ["repo", "runs", "since", "until", "to", "out", "json", "test"] },
};

const REPORT_TARGETS = ["dry-run", "telegram"];

// The chore name a schedule session carries in its own run record.
const SCHEDULE_RECORD = "schedule";
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 };
// Ids become directory and branch names, so they must not contain path separators.
const SAFE_ID = /^[A-Za-z0-9][\w.-]*$/;
const PROTECTED_BRANCH = /^(main|master)$/i;

// Flags that take no value: present means true.
const BOOLEAN_FLAGS = new Set(["rules-only", "test"]);

export const MODE_ADVISOR = "triage and review: Claude advisor (omega claude-code backend), rules as fallback";
export const MODE_RULES_FLAG = "triage and review: rules only (--rules-only)";
export const MODE_RULES_API_KEY =
  "triage and review: rules only (ANTHROPIC_API_KEY is set, so the model call would use a metered key, not the Claude plan)";

class UsageError extends Error {}

// Importing this module (the tests do) must not start a run.
if (invokedDirectly()) {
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
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const a = fs.realpathSync(entry);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

// How the Omega agents triage and review: with the Claude advisor deciding (the default), or by the
// rules alone. Rules only when asked for (--rules-only or NIGHTSHIFT_RULES_ONLY=1) or when the advisor's
// own provider guard would refuse the call. The model is never called here.
// Returns the startOmega options and the one line that names the mode.
export function omegaOptions({ flags = {}, env = process.env, makeAdvisor = createAdvisor } = {}) {
  if (flags["rules-only"] === true || env?.NIGHTSHIFT_RULES_ONLY === "1") {
    return { options: { useJudgement: false }, description: MODE_RULES_FLAG };
  }
  const advisor = makeAdvisor({ env });
  if (!advisor.check().ok) return { options: { useJudgement: false }, description: MODE_RULES_API_KEY };
  return { options: { advisor, useJudgement: true }, description: MODE_ADVISOR };
}

// Decides the mode once and prints it, so every run of a command (every cycle of a schedule) uses the same.
function announceMode(flags) {
  const { options, description } = omegaOptions({ flags });
  console.log(description);
  return options;
}

async function runCommand({ target, flags, repo, runsDir }) {
  const chore = knownChore(target);
  const runId = safeId(flags["run-id"] ?? `${timestamp()}-${chore}`);
  const omegaMode = announceMode(flags);
  await runOne({ chore, runId, repo, runsDir, omegaMode });
  return 0;
}

async function resumeCommand({ target, flags, repo, runsDir }) {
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
  const chore = knownChore(state.chore);
  const omegaMode = announceMode(flags);
  await runOne({ chore, runId, repo, runsDir, omegaMode });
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
  const omegaMode = announceMode(flags);

  const { cycles } = await runSchedule({
    dir,
    sessionId,
    hours,
    everyMs,
    runCycle: async ({ runId }) => {
      const { decision, reason, resumed } = await runOne({ chore, runId, repo, runsDir, omegaMode });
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

// Builds the morning report, prints it, and delivers it. With --test, delivers one test line instead,
// through the same notifiers. A missing credential is not a failure: only a delivery that was
// attempted and failed gives exit code 1. The second argument exists for tests.
export async function reportCommand({ target, flags, repo, runsDir }, deps = {}) {
  if (target !== undefined) throw new UsageError(`unexpected argument: ${target}`);
  const { fetch = globalThis.fetch, now = () => new Date().toISOString(), log = console.log } = deps;
  const targets = [...new Set((flags.to ?? "dry-run").split(",").map((name) => name.trim()))];
  if (!targets.every((name) => REPORT_TARGETS.includes(name))) {
    throw new UsageError(`--to takes a comma-separated list of: ${REPORT_TARGETS.join(", ")}`);
  }
  if (flags.out !== undefined && !targets.includes("dry-run")) throw new UsageError("--out applies only to --to dry-run");
  const since = isoFlag(flags, "since");
  const until = isoFlag(flags, "until");
  const runs = path.resolve(flags.runs ?? runsDir);
  const jsonFile = flags.json === undefined ? undefined : path.resolve(flags.json);
  if (jsonFile !== undefined && fs.statSync(jsonFile, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`--json needs a file path, not a directory: ${flags.json}`);
  }

  const env = deps.env ?? loadEnvFile(path.join(repo, ".env.local"));
  const config = deps.config ?? loadReportConfig(path.join(here, "nightshift.report.json"));
  let report;
  if (flags.test === true) {
    report = { testMessage: `Nightshift delivery test ${now()}. This is a test message from the harness, not a report.` };
  } else {
    const built = buildMorningReport({ runsDir: runs, attestationsFile: path.join(runs, "attestations.jsonl"), since, until, now });
    // Redacted here, before any use: records written before redaction existed may hold a secret.
    report = redactReport(built, { env });
    process.stdout.write(renderMarkdown(report));
    if (jsonFile !== undefined) writeReportJson(jsonFile, report);
  }

  const chat = telegram({ chatId: config.telegram.chatId });
  const outDir = path.resolve(flags.out ?? path.join(runs, "morning"));
  const available = {
    "dry-run": dryRun(chat, { outDir }),
    telegram: chat,
  };
  const notifiers = targets.map((name) => available[name]);

  const results = await deliver(report, notifiers, { env, fetch, now, journal: path.join(runs, "morning", "deliveries.jsonl") });
  log("");
  for (const result of results) log(describeDelivery(result));
  if (targets.includes("dry-run")) log(`dry-run files: ${outDir}`);
  return results.some((r) => r.status === "failed") ? 1 : 0;
}

// The report object as built, for readers such as the voice bridge. Delivery is not affected.
function writeReportJson(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}

// One line per notifier: ok, failed or not configured, with the message ids and the provider's answer.
function describeDelivery({ name, status, reason, ids, httpStatus, error, missing }) {
  if (missing.length > 0) {
    const settings = missing.map((setting) => (setting === ENV.TELEGRAM_CHAT_ID ? "chat id" : setting));
    return `deliver ${name}: not configured, missing ${settings.join(", ")}`;
  }
  const parts = [
    `deliver ${name}: ${status === "failed" ? "failed" : "ok"}`,
    `ids=${ids.join(",") || "-"}`,
    `status=${httpStatus ?? "-"}`,
  ];
  if (error) parts.push(`error=${error.replace(/\s+/g, " ")}`);
  else if (reason !== "sent") parts.push(`(${reason})`);
  return parts.join(" ");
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
async function runOne({ chore, runId, repo, runsDir, omegaMode }) {
  const runDir = path.join(runsDir, runId);
  const attestFile = path.join(runsDir, "attestations.jsonl");
  assertRecordIsFor(runDir, runId, chore);

  const config = JSON.parse(fs.readFileSync(path.join(here, "nightshift.config.json"), "utf8"));
  // Read-only and anonymous: no token is read here. Analyses come from CI, and an absent analysis
  // fails the gate.
  const sonar = createSonarCloud({ projectKey: process.env.SONAR_PROJECT_KEY ?? config.sonar?.projectKey });
  const builder = createTirionBuilder({ ...config.tirion });
  const omega = await startOmega({ rootDir: path.join(runsDir, "omega"), limits: config.reviewer, ...omegaMode });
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
    const name = argv[i].slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new UsageError(`${argv[i]} needs a value`);
    flags[name] = value;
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
