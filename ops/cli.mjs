#!/usr/bin/env node
// Command line entry point: one run, the continuation of an interrupted run, or a schedule of runs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chores } from "./chores/index.mjs";
import { runChore } from "./harness/loop.mjs";
import { runSchedule } from "./harness/schedule.mjs";
import { publishManifest } from "./harness/manifest.mjs";
import { startKeepAwake } from "./harness/keepawake.mjs";
import { appendLog, readState, findUnfinished } from "./harness/runrecord.mjs";
import { createTirionBuilder } from "./harness/builder.mjs";
import { preflightLine, probeBuilder } from "./harness/builder-probe.mjs";
import { budgetSettings, createGovernor, modelPolicy } from "./harness/budget.mjs";
import { createSonarCloud } from "./harness/sonar.mjs";
import { createProposingSonar } from "./harness/propose.mjs";
import { strippedEnv } from "./harness/env.mjs";
import { run } from "./harness/util.mjs";
import { verifyChain } from "./harness/attest.mjs";
import { startOmega } from "./agents/omega-agents.mjs";
import { createAdvisor } from "./agents/model-advisor.mjs";
import { DoctorUsageError, diagnose, renderText } from "./doctor/index.mjs";
import { buildMorningReport, buildRecentReport, renderMarkdown, stripControls } from "./report/morning.mjs";
import { ENV, deliver, loadReportConfig, redactReport } from "./report/notify.mjs";
import { loadEnvFile } from "./report/envfile.mjs";
import { telegram } from "./report/adapters/telegram.mjs";
import { BATCH_LIMIT, createAssistant } from "./assistant/telegram-listener.mjs";
import { SetupUsageError, runSetup } from "./setup/wizard.mjs";
import { dryRun } from "./report/adapters/dry-run.mjs";
import { redactText } from "./harness/redact.mjs";
import {
  CLIENT_ID_KEY,
  DEVICE_PAGE_URL,
  TOKEN_KEY,
  connectionFileFor,
  describeOrigin,
  detectProject,
  detectTestCommand,
  gitIgnores,
  listRepositories,
  notIgnoredError,
  originOf,
  parseConnection,
  parseTestCommand,
  pollForToken,
  protectPatterns,
  readConnection,
  requestDeviceCode,
  sameRepository,
  saveConnection,
  saveToken,
  validateConnection,
  validateToken,
  verifyLocalClone,
} from "./connect/github.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(here, "nightshift.config.json");
// Kept beside a run's or session's record: the hashes of what it was opened with.
const BASELINE_FILE = "connect-baseline.json";
// Logged when a baseline is written, so a baseline that later goes missing is not taken for an older run.
const BASELINE_EVENT = "connect_baseline_recorded";
const BASELINE_KEYS = ["connection", "config"];
// Kept beside the connection file in home: the hashes the operator last had, checked by every run.
const ANCHOR_FILE = "connect-anchor.json";
const UNREADABLE_ANCHOR = Symbol("unreadable anchor");
const CHANGED_EVENT = "connect_file_changed";
const LIMITS = "This check detects accidental or naive edits, not a hostile writer";

const USAGE = `usage:
  node ops/cli.mjs run <chore> [--repo <dir>] [--run-id <id>] [--test-command "<cmd>"] [--install-command "<cmd>"] [--rules-only] [--propose]
  node ops/cli.mjs resume [<runId>] [--repo <dir>] [--test-command "<cmd>"] [--install-command "<cmd>"] [--rules-only] [--propose]
  node ops/cli.mjs schedule <chore> --hours <n> --every <90s|30m|2h|ms> [--repo <dir>] [--session <id>]
           [--publish <remote> [--publish-branch <name>] | --publish-manifest <remote>] [--test-command "<cmd>"] [--install-command "<cmd>"] [--rules-only] [--propose] [--no-budget] [--no-preflight] [--note "<text>"]...
  node ops/cli.mjs connect github [--client-id <id>] [--repo <owner/name>] [--local <path>] [--test-command "<cmd>"]
           [--install-command "<cmd>"] [--protect <path>]... [--reauth] [--yes]
  node ops/cli.mjs connect accept [--yes]
  node ops/cli.mjs report [--runs <dir>] [--since <iso>] [--until <iso>] [--to <target>[,<target>...]] [--test] [--out <dir>] [--json <file>] [--repo <dir>]
           targets: dry-run (default), telegram; --test sends one test line instead of the report
  node ops/cli.mjs assistant [--once] [--runs <dir>] [--repo <dir>]
  node ops/cli.mjs doctor [--only <group>]... [--json] [--strict] [--offline] [--probe] [--home <dir>] [--user <id>]
  node ops/cli.mjs setup [--only <group>]... [--from-env] [--reconfigure] [--home <dir>] [--user <id>]
chores: ${Object.keys(chores).join(", ")}`;

const COMMANDS = {
  run: { handler: runCommand, flags: ["repo", "run-id", "test-command", "install-command", "rules-only", "propose"], usesLocalPath: true },
  resume: { handler: resumeCommand, flags: ["repo", "test-command", "install-command", "rules-only", "propose"], usesLocalPath: true },
  schedule: {
    handler: scheduleCommand,
    flags: ["repo", "hours", "every", "session", "publish", "publish-branch", "publish-manifest", "test-command", "install-command", "rules-only", "propose", "no-budget", "no-preflight", "note"],
    usesLocalPath: true,
  },
  report: { handler: reportCommand, flags: ["repo", "runs", "since", "until", "to", "out", "json", "test"] },
  assistant: { handler: assistantCommand, flags: ["repo", "runs", "once"] },
  // repoIsName: the doctor reads no connection through the CLI; its own checks report what is wrong with it.
  doctor: { handler: doctorCommand, flags: ["only", "json", "strict", "offline", "probe", "home", "user"], repoIsName: true },
  setup: { handler: setupCommand, flags: ["only", "from-env", "reconfigure", "home", "user"], repoIsName: true },
  // Here --repo names a GitHub repository (owner/name), not a local directory.
  connect: {
    handler: connectCommand,
    flags: ["client-id", "repo", "local", "test-command", "install-command", "protect", "reauth", "yes"],
    repoIsName: true,
  },
};

const GITHUB_SCOPE = "repo";
const LIST_LIMIT = 50;
const PICK_ATTEMPTS = 50;

const REGISTRATION_STEPS = `No GitHub client id. Register your own OAuth app once:
  1. Open GitHub Settings, then Developer settings, then OAuth Apps.
  2. Choose "New OAuth App" and fill in the form (device flow does not use the callback URL).
  3. Tick "Enable Device Flow" and register the application.
  4. Copy the Client ID.
  5. Set ${CLIENT_ID_KEY}=<client id> in .env.local, or pass --client-id <id>.`;

const REPORT_TARGETS = ["dry-run", "telegram"];

// The chore name a schedule session carries in its own run record.
const SCHEDULE_RECORD = "schedule";
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000 };
// Ids become directory and branch names, so they must not contain path separators.
const SAFE_ID = /^[A-Za-z0-9][\w.-]*$/;
const PROTECTED_BRANCH = /^(main|master)$/i;

// Flags that take no value: present means true.
const BOOLEAN_FLAGS = new Set(["rules-only", "test", "reauth", "yes", "strict", "offline", "probe", "from-env", "reconfigure", "no-budget", "no-preflight", "once", "propose"]);
// Flags that may be given more than once: their value is a list.
const REPEATABLE_FLAGS = new Set(["protect", "only", "note"]);

export const MODE_ADVISOR = "triage and review: Claude advisor (omega claude-code backend), rules as fallback";
export const MODE_RULES_FLAG = "triage and review: rules only (--rules-only)";
export const MODE_RULES_API_KEY =
  "triage and review: rules only (ANTHROPIC_API_KEY is set, so the model call would use a metered key, not the Claude plan)";

class UsageError extends Error {}
// Ends the whole session: a schedule must not go on to another cycle.
class SessionStop extends Error {}

// A connection-derived value as it may be printed: one line, with no control or bidi characters.
const printable = (value) => stripControls(value).replace(/[\n\p{Zl}\p{Zp}]/gu, "");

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
export function omegaOptions({ flags = {}, env = process.env, makeAdvisor = createAdvisor, model } = {}) {
  if (flags["rules-only"] === true || env?.NIGHTSHIFT_RULES_ONLY === "1") {
    return { options: { useJudgement: false }, description: MODE_RULES_FLAG };
  }
  const advisor = makeAdvisor(model === undefined ? { env } : { env, model });
  if (!advisor.check().ok) return { options: { useJudgement: false }, description: MODE_RULES_API_KEY };
  return { options: { advisor, useJudgement: true }, description: MODE_ADVISOR };
}

// Decides the mode once and prints it, so every run of a command (every cycle of a schedule) uses the same.
// With --propose it also reads the token once; proposeToken stays undefined without the flag.
function announceMode(flags, session, home, env) {
  let config;
  try {
    config = session.config();
  } catch {
    // Reported where the config is needed; the advisor keeps its default model until then.
  }
  const { options, description } = omegaOptions({ flags, model: config && modelPolicy(config).advisorModel });
  console.log(description);
  let proposeToken;
  if (flags.propose === true) {
    proposeToken = (env ?? loadEnvFile(path.join(home, ".env.local"))).NIGHTSHIFT_PROPOSE_TOKEN?.trim() ?? "";
    if (proposeToken === "") console.log("propose: NIGHTSHIFT_PROPOSE_TOKEN is not set, candidates will not be proposed");
  }
  return { omegaMode: options, proposeToken };
}

// Refuses to start anything whose configured models break the policy, or whose builder settings are invalid.
function enforceModelPolicy(session) {
  builderOptions(session.config());
}

// The builder's options: the config's, with the policy's model and effort filled in.
export function builderOptions(config) {
  const { tirionModel, reasoningEffort, problem } = modelPolicy(config);
  if (problem) throw new Error(problem);
  for (const key of ["home", "claudeConfigDir"]) {
    const dir = config.tirion?.[key];
    if (dir !== undefined && (typeof dir !== "string" || !path.isAbsolute(dir))) {
      throw new Error(`will not start: tirion.${key} in the harness config must be an absolute path`);
    }
  }
  return { ...config.tirion, model: tirionModel, reasoningEffort };
}

/**
 * The connection file of home and the harness config, read once. Every later use comes from these bytes;
 * verify() stops the session when either file on disk no longer has the hash recorded here.
 */
export function openSession({ home, configFile = CONFIG_FILE }) {
  const read = (file) => {
    try {
      return { bytes: fs.readFileSync(file), error: null };
    } catch (error) {
      return { bytes: null, error: error?.code === "ENOENT" ? null : (error?.code ?? "read error") };
    }
  };
  const hashOf = ({ bytes, error }) =>
    bytes === null ? (error === null ? "absent" : `unreadable:${error}`) : crypto.createHash("sha256").update(bytes).digest("hex");
  const connectionFile = connectionFileFor(home);
  const files = [connectionFile, configFile].map((file) => {
    const content = read(file);
    return { file, ...content, hash: hashOf(content) };
  });
  const textOf = ({ file, bytes, error }) => {
    if (error !== null) throw new Error(`could not read ${file}: ${error}`);
    return bytes === null ? null : bytes.toString("utf8");
  };
  const [connection, config] = files;
  const changed = () => files.filter(({ file, hash }) => hashOf(read(file)) !== hash).map(({ file }) => file);
  return {
    // What a run baseline records: the hashes of the bytes read above and the connected repository.
    baseline() {
      let fullName = null;
      try {
        fullName = parseConnection(textOf(connection), connection.file).github.repo?.fullName ?? null;
      } catch {
        // no connection, or one that cannot be parsed: there is no name to record
      }
      return { fullName, connection: connection.hash, config: config.hash };
    },
    files: { connection: connection.file, config: config.file },
    changed,
    // Parsed on each use, so no caller can alter what the next one gets.
    connection() {
      const text = textOf(connection);
      return text === null ? null : parseConnection(text, connection.file);
    },
    config() {
      const text = textOf(config);
      if (text === null) throw new Error(`${config.file} does not exist`);
      return JSON.parse(text);
    },
    verify() {
      const [file] = changed();
      if (file !== undefined) {
        throw new SessionStop(`session stopped: ${file} changed after the session started; no further cycle was run. Restore the file before the next run`);
      }
    },
  };
}

function hasBaselineMarker(dir) {
  try {
    return fs.readFileSync(path.join(dir, "log.ndjson"), "utf8").includes(`"event":"${BASELINE_EVENT}"`);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw new SessionStop(printable(`refusing to continue: the log in ${dir} is unreadable, so ${BASELINE_FILE} cannot be checked`));
  }
}

// Refuses to continue a run or session whose files differ from those it was opened with. A new record has
// nothing to check; one that predates baselines is let through with a note.
function checkBaseline(dir, session) {
  const file = path.join(dir, BASELINE_FILE);
  const refuse = (why) => new SessionStop(printable(`refusing to continue: ${file} ${why}`));
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    // The parse error is dropped: it may quote the file.
    if (error?.code !== "ENOENT") throw refuse("is unreadable");
    if (hasBaselineMarker(dir)) throw refuse("is missing, but this run recorded one");
    if (fs.existsSync(path.join(dir, "state.json"))) {
      console.log(printable(`note: baseline ${file} is absent (the run predates it); continuing without the check`));
    }
    return;
  }
  if (!BASELINE_KEYS.every((key) => typeof saved?.[key] === "string")) throw refuse("is unreadable");
  const current = session.baseline();
  for (const key of BASELINE_KEYS) {
    if (saved[key] !== current[key]) {
      throw refuse(`does not match ${session.files[key]}, which changed since this run was opened. Restore that file`);
    }
  }
}

// Written once, atomically. An existing baseline is never rewritten. The baseline and the home anchor detect
// accidental or naive edits, not a hostile writer: whoever can write the connection file can write them too.
function recordBaseline(dir, session) {
  const file = path.join(dir, BASELINE_FILE);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(session.baseline(), null, 2)}\n`, { flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  appendLog(path.join(dir, "log.ndjson"), BASELINE_EVENT);
}

const anchorFileFor = (home) => path.join(path.dirname(connectionFileFor(home)), ANCHOR_FILE);

// The saved anchor, null when there is none, or UNREADABLE_ANCHOR.
function readAnchor(file) {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return error?.code === "ENOENT" ? null : UNREADABLE_ANCHOR;
  }
  return BASELINE_KEYS.every((key) => typeof saved?.[key] === "string") ? saved : UNREADABLE_ANCHOR;
}

// Atomic. Without `replace` an existing anchor is left alone and false is returned.
function writeAnchor(file, { connection, config }, { replace = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ connection, config }, null, 2)}\n`, { flag: "wx", flush: true });
    if (!replace && fs.existsSync(file)) return false;
    fs.renameSync(temp, file);
    return true;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The names, never the paths or contents, of the files whose hash differs from the anchor's.
const differing = (saved, current, session) =>
  BASELINE_KEYS.filter((key) => saved[key] !== current[key]).map((key) => path.basename(session.files[key]));

// Refuses a run whose files differ from the last accepted ones. With no anchor yet, these are trusted.
function checkAnchor(home, session) {
  const file = anchorFileFor(home);
  const current = session.baseline();
  let saved = readAnchor(file);
  if (saved === null) {
    let created = false;
    try {
      created = writeAnchor(file, current);
    } catch (error) {
      // Another process may have created it between the read and the rename.
      if (!fs.existsSync(file)) throw error;
    }
    if (created) {
      console.log(printable(`connect anchor created: ${file} (trusted on first use). ${LIMITS}`));
      return;
    }
    saved = readAnchor(file);
  }
  const refuse = (why) =>
    new SessionStop(printable(`refusing to run: ${why}. Read the change, then run: node ops/cli.mjs connect accept. ${LIMITS}`));
  if (saved === null || saved === UNREADABLE_ANCHOR) throw refuse(`${ANCHOR_FILE} is unreadable or malformed`);
  const names = differing(saved, current, session);
  if (names.length > 0) throw refuse(`${names.join(" and ")} changed since ${ANCHOR_FILE} was written`);
}

// After a run: its decision stands, since it worked from the copy read earlier, but a changed file is an error,
// and it is recorded in the log of each of logDirs.
function reportChanged(session, ...logDirs) {
  const changed = session.changed();
  for (const file of changed) {
    console.error(printable(`error: ${file} changed during the run; the run used the copy read before it. Restore the file before the next run`));
  }
  if (changed.length > 0) {
    const files = changed.map((file) => path.basename(file));
    for (const dir of logDirs) appendLog(path.join(dir, "log.ndjson"), CHANGED_EVENT, { files });
  }
  return changed.length > 0;
}

export async function runCommand({ target, flags, repo, home, runsDir, session }, deps = {}) {
  const chore = knownChore(target);
  const runId = safeId(flags["run-id"] ?? `${timestamp()}-${chore}`);
  session ??= openSession({ home, configFile: deps.configFile });
  const { omegaMode, proposeToken } = announceMode(flags, session, home ?? repo, deps.env);
  // A run id that already has a record continues that run.
  assertRecordIsFor(path.join(runsDir, runId), runId, chore);
  checkBaseline(path.join(runsDir, runId), session);
  checkAnchor(home, session);
  enforceModelPolicy(session);
  const defaults = await connectionDefaults({ repo, home, flags, exec: deps.exec, connection: session.connection() });
  announceDefaults(defaults);
  return runChecked({ chore, runId, repo, runsDir, omegaMode, proposeToken, defaults, session }, deps);
}

async function runChecked(options, deps) {
  let changed = false;
  try {
    await runOne(options, deps);
  } finally {
    changed = reportChanged(options.session, path.join(options.runsDir, options.runId));
  }
  return changed ? 1 : 0;
}

export async function resumeCommand({ target, flags, repo, home, runsDir, session }, deps = {}) {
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
  session ??= openSession({ home, configFile: deps.configFile });
  const { omegaMode, proposeToken } = announceMode(flags, session, home ?? repo, deps.env);
  checkBaseline(path.join(runsDir, runId), session);
  checkAnchor(home, session);
  enforceModelPolicy(session);
  const defaults = await connectionDefaults({ repo, home, flags, exec: deps.exec, connection: session.connection() });
  announceDefaults(defaults);
  return runChecked({ chore, runId, repo, runsDir, omegaMode, proposeToken, defaults, session }, deps);
}

export async function scheduleCommand({ target, flags, repo, home, runsDir, session }, deps = {}) {
  const chore = knownChore(target);
  const hours = Number(flags.hours);
  if (!Number.isFinite(hours) || hours <= 0) throw new UsageError("--hours must be a positive number");
  const everyMs = parseDuration(flags.every);
  const sessionId = safeId(flags.session ?? `${timestamp()}-schedule-${chore}`);
  const remote = flags.publish;
  const manifestRemote = flags["publish-manifest"];
  if (remote !== undefined && manifestRemote !== undefined) {
    throw new UsageError("--publish and --publish-manifest cannot be used together");
  }
  if (manifestRemote !== undefined && !SAFE_ID.test(manifestRemote)) {
    throw new UsageError("--publish-manifest must be the name of a git remote");
  }
  if (remote === undefined && flags["publish-branch"] !== undefined) {
    throw new UsageError("--publish-branch needs --publish");
  }
  // A name, not a URL: a URL could carry a credential into the published log.
  if (remote !== undefined && !SAFE_ID.test(remote)) throw new UsageError("--publish must be the name of a git remote");
  const dir = path.join(runsDir, sessionId);
  assertRecordIsFor(dir, sessionId, SCHEDULE_RECORD);

  console.log(`session ${sessionId}`);
  console.log(`session log: ${path.join(dir, "log.ndjson")}`);
  session ??= openSession({ home, configFile: deps.configFile });
  const { omegaMode, proposeToken } = announceMode(flags, session, home ?? repo, deps.env);
  checkBaseline(dir, session);
  checkAnchor(home, session);
  enforceModelPolicy(session);
  const { budget } = session.config();
  let governor;
  if (budget && flags["no-budget"] === true) {
    console.log("budget: governor turned off (--no-budget)");
    appendLog(path.join(dir, "log.ndjson"), "budget_disabled", { runId: sessionId });
  } else if (budget) {
    const snapshotFile = path.resolve(home ?? repo, budgetSettings(budget).snapshotFile);
    console.log(printable(`budget: usage snapshot file ${snapshotFile}`));
    governor = createGovernor({ budget, snapshotFile });
  }
  const currentDefaults = () => connectionDefaults({ repo, home, flags, exec: deps.exec, connection: session.connection() });
  let announced = announceDefaults(await currentDefaults());
  recordBaseline(dir, session);
  // Run only when the caller supplies a builder factory (the command line does), like keep-awake below.
  if (deps.preflightBuilder && flags["no-preflight"] !== true) {
    const builder = deps.preflightBuilder(builderOptions(session.config()));
    const probe = await probeBuilder({ builder });
    const { model, input, output } = probe.usage ?? {};
    const spent = probe.usage ? { model, input, output } : { tokens: "not recorded" };
    appendLog(path.join(dir, "log.ndjson"), "model_usage", { role: "preflight", ...spent, runId: sessionId });
    if (!probe.ok) {
      console.error(printable(preflightLine(probe)));
      return 1;
    }
    console.log(printable(preflightLine(probe)));
  }
  let changed = false;

  // runSchedule records a failed cycle and carries on, so a stop is raised beside it. The cycle that met it
  // never settles: nothing is recorded as its result and no later cycle starts.
  let stop;
  const stopped = new Promise((_, reject) => {
    stop = reject;
  });
  // Held only when the caller supplies it (the command line does), so importing this starts no process.
  let awake;
  const keepAwake =
    deps.keepAwake &&
    (async (options) => {
      awake = await deps.keepAwake(options);
      console.log(printable(`keep-awake: ${awake.held ? "held" : "NOT held"} (${awake.method}): ${awake.reason}`));
      return awake;
    });
  let afterCycle;
  if (remote !== undefined) {
    afterCycle = ({ cycle, entry }) => publishCycle({ repo, sessionId, remote, branchFlag: flags["publish-branch"], cycle, entry });
  } else if (manifestRemote !== undefined) {
    afterCycle = ({ cycle }) => manifestCycle({ repo, runsDir, sessionId, remote: manifestRemote, cycle });
  }
  const schedule = runSchedule({
    dir,
    sessionId,
    hours,
    everyMs,
    governor,
    keepAwake,
    notes: flags.note,
    runCycle: async ({ runId }) => {
      try {
        session.verify();
        // The files are frozen, but the repository's origin is checked again: it may have changed.
        const defaults = await currentDefaults();
        announced = announceDefaults(defaults, announced);
        // A cycle cut short by a restart has a record of its own.
        checkBaseline(path.join(runsDir, runId), session);
        try {
          const record = await runOne({ chore, runId, repo, runsDir, omegaMode, proposeToken, defaults, session }, deps);
          const { decision, reason, resumed, modelUsage, limitHits } = record;
          // A build's limit ends the cycle; an advisor's only made the rules decide.
          return {
            decision,
            reason,
            resumed,
            ...(modelUsage?.length ? { usage: modelUsage } : {}),
            ...(limitHits?.length ? { limitHits } : {}),
          };
        } finally {
          changed = reportChanged(session, path.join(runsDir, runId), dir) || changed;
        }
      } catch (error) {
        if (!(error instanceof SessionStop)) throw error;
        // A change between cycles is met here rather than after a run.
        if (!changed) changed = reportChanged(session, dir);
        appendLog(path.join(dir, "log.ndjson"), "session_stopped", { message: error.message, runId: sessionId });
        stop(error);
        return new Promise(() => {});
      }
    },
    afterCycle,
  });
  let cycles;
  try {
    ({ cycles } = await Promise.race([schedule, stopped]));
  } finally {
    // A stopped session leaves runSchedule unsettled, so its own release is never reached.
    awake?.release?.();
  }

  console.log(`\nsession ${sessionId}: ${cycles.length} cycle(s)`);
  for (const entry of cycles) console.log(`  ${describeCycle(entry)}`);
  return changed ? 1 : 0;
}

// Where the test command comes from: --test-command, else the connection file of this repository, else
// (null) the harness config, unchanged.
export function testCommandFor({ repo, flags = {}, connection }) {
  if (flags["test-command"] !== undefined) {
    return { test: testCommandFlag(flags), source: "--test-command" };
  }
  const github = (connection === undefined ? readConnection(connectionFileFor(repo)) : connection)?.github;
  if (!github?.testCommand) return null;
  return {
    test: parseTestCommand(github.testCommand),
    source: `.nightshift/connection.json, connected to ${printable(github.repo?.fullName ?? "an unnamed repository")}`,
  };
}

function testCommandFlag(flags) {
  try {
    return parseTestCommand(flags["test-command"]);
  } catch (error) {
    throw new UsageError(`--test-command: ${error.message}`);
  }
}

function installCommandFlag(flags) {
  try {
    return parseTestCommand(flags["install-command"], "the install command");
  } catch (error) {
    throw new UsageError(`--install-command: ${error.message}`);
  }
}

function protectFlag(flags) {
  try {
    return [flags.protect ?? []].flat().flatMap(protectPatterns);
  } catch (error) {
    throw new UsageError(`--protect: ${error.message}`);
  }
}

// The repository to run in: --repo, else the connected local clone, else the harness's own directory.
export function repoDirFor({ flags = {}, home, fromConnection = true, session }) {
  if (flags.repo !== undefined) return path.resolve(flags.repo);
  if (!fromConnection) return path.resolve(home);
  const saved = session ? session.connection() : readConnection(connectionFileFor(home));
  const localPath = saved === null ? undefined : validateConnection(saved.github).localPath;
  if (!localPath) return path.resolve(home);
  if (!fs.statSync(localPath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`the connected local clone ${printable(localPath)} does not exist; pass --repo or run connect github again`);
  }
  console.log(redactText(`repository: ${printable(localPath)} (from .nightshift/connection.json)`));
  return path.resolve(localPath);
}

/**
 * What a run takes from the flags and the connection file in home. The connection's commands and paths are
 * used only when the origin of the repository being run is the connected repository. A repository that was
 * itself taken from the connection (its localPath, no --repo) must be that repository, or the run stops.
 * `connection` is the content read at session start; without it the file is read here.
 */
export async function connectionDefaults({ repo, home = repo, flags = {}, exec = run, connection }) {
  const defaults = {
    test: flags["test-command"] === undefined ? null : { test: testCommandFlag(flags), source: "--test-command" },
    install: flags["install-command"] === undefined ? null : { install: installCommandFlag(flags), source: "--install-command" },
    protectedPaths: [],
    neverExemptPaths: [],
    note: null,
  };
  // A malformed file throws even when flags give both commands: its protected paths must not be dropped.
  const saved = connection === undefined ? readConnection(connectionFileFor(home)) : connection;
  if (saved === null) return defaults;
  const github = validateConnection(saved.github);
  const connected = github.repo.fullName;
  // GIT_DIR, GIT_WORK_TREE and GIT_CONFIG_* must not decide which repository is read.
  const origin = await originOf(repo, exec, strippedEnv());
  if (!sameRepository(origin, connected)) {
    if (flags.repo === undefined && github.localPath) {
      throw new SessionStop(
        printable(
          `the connected local clone ${repo} has origin ${describeOrigin(origin)}, but the connected repository is ${connected}; nothing was run there. Restore the origin, run connect github again, or pass --repo`,
        ),
      );
    }
    defaults.note = printable(`connection defaults ignored: the origin of ${repo} is ${describeOrigin(origin)}, the connected repository is ${connected}`);
    return defaults;
  }
  defaults.test ??= testCommandFor({ repo: home, flags, connection: saved });
  if (!defaults.install && github.installCommand) {
    defaults.install = {
      install: parseTestCommand(github.installCommand, "the install command"),
      source: `.nightshift/connection.json, connected to ${printable(connected)}`,
    };
  }
  defaults.protectedPaths = [...github.protectedPaths];
  defaults.neverExemptPaths = [...github.neverExemptPaths];
  return defaults;
}

// The configuration of a run. Connection paths are only ever added to the configured lists. A list the
// configuration lacks stays absent, because the gate fails closed without it.
export function applyDefaults(config, defaults) {
  const out = { ...config };
  if (defaults.test) out.test = defaults.test.test;
  if (defaults.install) out.install = defaults.install.install;
  for (const key of ["protectedPaths", "neverExemptPaths"]) {
    if (Array.isArray(config[key])) out[key] = [...new Set([...config[key], ...defaults[key]])];
  }
  return out;
}

// Prints what the run takes from flags and the connection, unless it is what was printed last. Returns the text.
function announceDefaults({ test, install, protectedPaths, note }, previous = "") {
  const line = (label, command, source) => `${label}: ${[command.cmd, ...command.args].join(" ")} (from ${source})`;
  const lines = [];
  if (note) lines.push(note);
  if (test) lines.push(line("test command", test.test, test.source));
  if (install) lines.push(line("install command", install.install, install.source));
  if (protectedPaths.length > 0) lines.push(`also protected (from the connection): ${protectedPaths.join(", ")}`);
  const text = redactText(lines.map(printable).join("\n"));
  if (text !== "" && text !== previous) console.log(text);
  return text;
}

// Connects a GitHub account and records which repository to watch. The second argument exists for tests.
export async function connectCommand({ target, flags, repo }, deps = {}) {
  if (target === "accept") return acceptAnchor({ flags, repo }, deps);
  if (target !== "github") throw new UsageError(target === undefined ? "connect what? try: connect github" : `unknown connection: ${target}`);
  if (flags["test-command"] !== undefined) testCommandFlag(flags);
  if (flags["install-command"] !== undefined) installCommandFlag(flags);
  const protect = protectFlag(flags);

  const secrets = [];
  const env = deps.env ?? loadEnvFile(path.join(repo, ".env.local"));
  const clean = (text) => redactText(text, { env, extra: secrets });
  const write = deps.write ?? ((line) => console.log(line));
  const writeError = deps.writeError ?? ((line) => console.error(line));
  const say = (text) => write(clean(text));

  const clientId = String(flags["client-id"] ?? env[CLIENT_ID_KEY] ?? "").trim();
  if (clientId === "") {
    writeError(REGISTRATION_STEPS);
    return 1;
  }

  const interactive = deps.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let readline;
  const prompt =
    deps.prompt ??
    ((question) => {
      readline ??= createInterface({ input: process.stdin, output: process.stdout });
      return readline.question(question);
    });
  const exec = deps.exec ?? run;
  const context = {
    flags,
    repo,
    env,
    clientId,
    secrets,
    say,
    interactive,
    ask: async (question) => String(await prompt(clean(question))).trim(),
    fetch: deps.fetch ?? globalThis.fetch,
    sleep: deps.sleep ?? ((ms) => delay(ms)),
    now: deps.now ?? Date.now,
    isIgnored: deps.isIgnored ?? ((file) => gitIgnores(file, exec)),
    exec,
    protect,
    configFile: deps.configFile,
    // For a caller that may have to undo the writes: `beforeWrite` may throw to stop one.
    beforeWrite: deps.beforeWrite ?? (() => {}),
    onIssued: deps.onIssued ?? (() => {}),
    onWrite: deps.onWrite ?? (() => {}),
  };
  try {
    await connectGitHub(context);
    return 0;
  } catch (error) {
    writeError(clean(`connect failed: ${error?.message ?? error}`));
    return 1;
  } finally {
    readline?.close();
  }
}

// Rewrites the anchor to the files as they are now, after naming what changed and being told to.
async function acceptAnchor({ flags, repo }, deps) {
  const unknown = Object.keys(flags).find((name) => name !== "yes");
  if (unknown !== undefined) throw new UsageError(`unknown option for connect accept: --${unknown}`);
  const write = deps.write ?? ((line) => console.log(line));
  const writeError = deps.writeError ?? ((line) => console.error(line));
  const session = openSession({ home: repo, configFile: deps.configFile });
  const current = session.baseline();
  const file = anchorFileFor(repo);
  const saved = readAnchor(file);
  if (saved === null) write("no anchor yet; the current files will be anchored");
  else if (saved === UNREADABLE_ANCHOR) write("the anchor is unreadable, so which file changed is unknown");
  else {
    const names = differing(saved, current, session);
    if (names.length === 0) {
      write("neither file changed; the anchor is left as it is");
      return 0;
    }
    write(`changed: ${names.join(", ")}`);
  }
  if (flags.yes !== true) {
    if (!(deps.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))) {
      writeError("no terminal to confirm in; pass --yes after reading the change");
      return 1;
    }
    let readline;
    const prompt =
      deps.prompt ??
      ((question) => {
        readline = createInterface({ input: process.stdin, output: process.stdout });
        return readline.question(question);
      });
    try {
      if (!/^(y|yes)$/i.test(String(await prompt("Accept the current files? [y/N] ")).trim())) {
        writeError("not accepted; the anchor is unchanged");
        return 1;
      }
    } finally {
      readline?.close();
    }
  }
  writeAnchor(file, current, { replace: true });
  write(`anchor updated. ${LIMITS}`);
  return 0;
}

async function connectGitHub(context) {
  const { flags, repo, say, fetch, now } = context;
  const { token, login } = await signIn(context);

  const repositories = await listRepositories({ token, fetch });
  if (repositories.truncated) say(`note: showing only the ${repositories.length} most recently pushed repositories`);
  const chosen = await chooseRepository(context, repositories);
  if (!chosen.canPush) say(`warning: this account cannot push to ${chosen.fullName}`);
  const localPath = await chooseLocalClone(context, chosen);
  const { command, source } = await chooseTestCommand(context, token, chosen);
  const project = await inspectProject(context, token, chosen);
  const install =
    flags["install-command"] === undefined
      ? project.install
      : { command: flags["install-command"].trim(), source: "--install-command" };
  const protectedPaths = [...new Set([...project.testLocations, ".github/", ".git/", ...context.protect])];

  const file = connectionFileFor(repo);
  context.beforeWrite(file);
  const connectionBefore = fileState(file);
  saveConnection({
    file,
    login,
    repo: chosen,
    localPath,
    testCommand: command,
    testCommandSource: source,
    installCommand: install?.command ?? null,
    installCommandSource: install?.source ?? null,
    protectedPaths,
    neverExemptPaths: project.manifests,
    connectedAt: new Date(now()).toISOString(),
  });
  context.onWrite(file, { ...connectionBefore, written: fs.readFileSync(file) });
  // The operator is present, so the files as they are now become the anchor.
  const session = openSession({ home: repo, configFile: context.configFile });
  const anchorFile = anchorFileFor(repo);
  const previous = readAnchor(anchorFile);
  const current = session.baseline();
  if (previous !== null && previous !== UNREADABLE_ANCHOR && previous.config !== current.config) {
    say(`note: ${path.basename(session.files.config)} had changed since the last anchor; it is accepted now`);
  }
  const anchorBefore = fileState(anchorFile);
  writeAnchor(anchorFile, current, { replace: true });
  context.onWrite(anchorFile, { ...anchorBefore, written: fs.readFileSync(anchorFile) });
  say("");
  say(`connected:    ${login}`);
  say(`repository:   ${chosen.fullName} (${chosen.private ? "private" : "public"})`);
  say(`branch:       ${chosen.defaultBranch}`);
  say(`local clone:  ${localPath}`);
  say(`test command: ${command} (${source}; stored, not run)`);
  if (install) say(`install:      ${install.command} (${install.source}; stored, not run)`);
  say(`protected:    ${protectedPaths.join(", ")}`);
  say(`saved to:     ${file}`);
  if (!install) say(noInstallWarning());
  if (project.testLocations.length === 0 && context.protect.length === 0) {
    say("warning: no test location was detected; the agent may be able to edit your tests; name them with --protect <path>");
  }
}

// A file as it is just before a write: its bytes (null: none) and mode.
function fileState(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? { previous: fs.readFileSync(file), mode: stat.mode & 0o777 } : { previous: null };
}

// The setup step always runs: without a connection default it runs the harness config's install command.
function noInstallWarning() {
  const { install } = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  const fallback = install ? `"${[install.cmd, ...install.args].join(" ")}" from nightshift.config.json` : "no command";
  return (
    "warning: no install command known for this repository; pass --install-command. " +
    `Until then the install step is not skipped: it runs ${fallback}, and where that fails the run is rejected`
  );
}

// The user clones the repository themselves, so the token is never handed to git.
async function chooseLocalClone({ flags, say, ask, interactive, exec }, { fullName, cloneUrl }) {
  const clone = `git clone ${cloneUrl || `https://github.com/${fullName}.git`}`;
  let localPath = flags.local;
  if (localPath === undefined && interactive) {
    say(`A local clone of ${fullName} is needed. If you have none, run this yourself: ${clone}`);
    // Surrounding quotes come with a pasted path.
    localPath = (await ask("Path of your local clone: ")).replace(/^(["'])(.*)\1$/, "$2");
  }
  if (!localPath) {
    throw new Error(`no local clone of ${fullName} given. Clone it yourself with: ${clone} then run connect again with --local <path>`);
  }
  return verifyLocalClone({ localPath, fullName, exec });
}

async function inspectProject({ say, fetch }, token, { fullName, defaultBranch }) {
  try {
    return await detectProject({ token, fullName, defaultBranch, fetch });
  } catch (error) {
    say(`could not inspect the repository root: ${error.message}`);
    return { install: null, testLocations: [], manifests: [] };
  }
}

// Reuses a stored token that still works; otherwise runs the device flow and saves the new one.
async function signIn({ flags, repo, env, clientId, secrets, say, fetch, sleep, now, isIgnored, beforeWrite, onIssued, onWrite }) {
  const existing = String(env[TOKEN_KEY] ?? "").trim();
  if (existing !== "") secrets.push(existing);
  if (existing !== "" && flags.reauth !== true) {
    try {
      const { login } = await validateToken({ token: existing, fetch });
      say(`already connected as ${login}`);
      return { token: existing, login };
    } catch (error) {
      say(`the stored token was not accepted (${error.message}); signing in again`);
    }
  }

  const envFile = path.join(repo, ".env.local");
  // Checked before the user is asked to approve anything; saveToken checks again.
  if (!(await isIgnored(envFile))) throw notIgnoredError(envFile);
  say(`Requesting the "${GITHUB_SCOPE}" scope: needed to watch private repositories and open pull requests.`);
  const device = await requestDeviceCode({ clientId, scope: GITHUB_SCOPE, fetch });
  secrets.push(device.deviceCode);
  say(`Open ${DEVICE_PAGE_URL} and enter the code: ${device.userCode}`);
  const token = await pollForToken({ clientId, ...device, fetch, sleep, now });
  secrets.push(token);
  onIssued();
  const { login, scopes } = await validateToken({ token, fetch });
  beforeWrite(envFile);
  onWrite(envFile, await saveToken({ envFile, token, isIgnored }));
  say(`signed in as ${login} (scopes: ${scopes.join(", ") || "none reported"}); token saved to ${envFile}`);
  return { token, login };
}

async function chooseRepository({ flags, say, ask, interactive }, repositories) {
  if (repositories.length === 0) throw new Error("this account has no repositories to choose from");
  if (flags.repo !== undefined) {
    const wanted = flags.repo.toLowerCase();
    const found = repositories.find((r) => r.fullName.toLowerCase() === wanted);
    if (!found) throw new Error(`repository ${flags.repo} is not among the repositories this account can access`);
    return found;
  }
  if (!interactive) throw new Error("no terminal to choose a repository in; pass --repo <owner/name>");

  let shown = repositories;
  for (let attempt = 0; attempt < PICK_ATTEMPTS; attempt += 1) {
    shown.slice(0, LIST_LIMIT).forEach((r, i) => say(`${String(i + 1).padStart(3)}. ${r.fullName}${r.private ? " (private)" : ""}`));
    if (shown.length > LIST_LIMIT) say(`     ... ${shown.length - LIST_LIMIT} more; type text to filter`);
    const answer = await ask("Number to choose, or text to filter (empty shows all): ");
    if (/^\d+$/.test(answer)) {
      const picked = shown.slice(0, LIST_LIMIT)[Number(answer) - 1];
      if (picked) return picked;
      say(`there is no number ${answer} in the list`);
      continue;
    }
    const matches = repositories.filter((r) => r.fullName.toLowerCase().includes(answer.toLowerCase()));
    if (matches.length === 0) say(`no repository matches "${answer}"`);
    else shown = matches;
  }
  throw new Error("no repository was chosen");
}

async function chooseTestCommand({ flags, say, ask, interactive, fetch }, token, { fullName, defaultBranch }) {
  if (flags["test-command"] !== undefined) return { command: flags["test-command"].trim(), source: "--test-command" };

  let detected = null;
  try {
    detected = await detectTestCommand({ token, fullName, defaultBranch, fetch });
  } catch (error) {
    say(`could not detect a test command: ${error.message}`);
  }
  if (detected && flags.yes === true) return detected;
  if (!interactive) {
    throw new Error(
      detected
        ? `no terminal to confirm the detected test command "${detected.command}"; pass --yes to accept it, or --test-command`
        : "no test command was detected and there is no terminal to ask in; pass --test-command",
    );
  }
  if (detected) {
    const answer = await ask(`Use test command "${detected.command}" (from ${detected.source})? [Y/n] `);
    if (/^(y|yes)?$/i.test(answer)) return detected;
  }
  const command = await ask("Test command for this repository: ");
  parseTestCommand(command);
  return { command, source: "entered" };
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
    report = buildRunReport({ runs, since, until, now, env });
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

// The report of one runs directory, as the report command and the assistant use it.
function buildRunReport({ runs, since, until, now, env, build = buildMorningReport }) {
  const built = build({ runsDir: runs, attestationsFile: path.join(runs, "attestations.jsonl"), since, until, now });
  // Redacted here, before any use: records written before redaction existed may hold a secret.
  return redactReport(built, { env });
}

// The start of the last overnight window: the latest local time at which the configured hour struck.
function overnightSince(now) {
  let hour = 18;
  try {
    const set = JSON.parse(fs.readFileSync(path.join(here, "nightshift.report.json"), "utf8")).window?.overnightFromHour;
    if (Number.isInteger(set) && set >= 0 && set <= 23) hour = set;
  } catch {
    // No readable window setting: the default hour.
  }
  const at = new Date(now);
  const start = new Date(at);
  start.setHours(hour, 0, 0, 0);
  if (start > at) start.setDate(start.getDate() - 1);
  return start.toISOString();
}

// Answers the operator's Telegram questions about the last report until interrupted. With --once,
// handles what is pending and exits. The second argument exists for tests.
export async function assistantCommand({ target, flags, repo, runsDir }, deps = {}) {
  if (target !== undefined) throw new UsageError(`unexpected argument: ${target}`);
  const { fetch = globalThis.fetch, now = () => new Date().toISOString(), log = console.log, run: exec = run } = deps;
  const startedAt = now();
  const runs = path.resolve(flags.runs ?? runsDir);
  const env = deps.env ?? loadEnvFile(path.join(repo, ".env.local"));
  const config = deps.config ?? loadReportConfig(path.join(here, "nightshift.report.json"));
  const { chatId } = config.telegram;
  const missing = [];
  if (!env[ENV.TELEGRAM_TOKEN]?.trim()) missing.push(ENV.TELEGRAM_TOKEN);
  if (!chatId) missing.push("telegram.chatId in ops/nightshift.report.json");
  if (missing.length > 0) {
    log(`assistant: cannot start, missing ${missing.join(" and ")}`);
    return 1;
  }

  const assistant = createAssistant({
    env,
    chatId,
    fetch,
    now,
    log,
    journalFile: path.join(runs, "assistant", "journal.jsonl"),
    offsetFile: path.join(runs, "assistant", "offset.json"),
    buildReport: () => buildRunReport({ runs, since: overnightSince(now()), now, env, build: buildRecentReport }),
  });
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  log(`assistant: listening for chat id ending ${String(chatId).slice(-4)}`);
  const { modelKeyPresent } = await import("./assistant/model-answer.mjs");
  log(`assistant: model path ${modelKeyPresent(env) ? "on" : "off (no key)"}`);
  // Which code is answering. run never rejects: no git, no commit or no answer in time all read as unknown.
  const head = await exec("git", ["rev-parse", "HEAD"], { cwd: repo, timeoutMs: 5_000 });
  const sha = head.code === 0 ? head.stdout.trim() : "";
  log(`assistant: code ${/^[0-9a-f]{40,}$/.test(sha) ? sha.slice(0, 12) : "unknown"} started ${startedAt}`);
  try {
    if (flags.once === true) {
      let summary;
      do summary = await assistant.pollOnce({ signal: stop.signal, waitSeconds: 0 });
      while (summary.received >= BATCH_LIMIT && !stop.signal.aborted);
    } else {
      await assistant.run({ signal: stop.signal });
    }
    return 0;
  } catch (error) {
    log(`assistant: stopped: ${redactText(error?.message ?? error, { env })}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

// Checks every prerequisite and prints one line for each. The second argument exists for tests.
export async function doctorCommand({ target, flags, home }, deps = {}) {
  if (target !== undefined) throw new UsageError(`unexpected argument: ${target}`);
  const log = deps.log ?? ((line) => console.log(line));
  let report;
  try {
    report = await diagnose({ ...flags, home: flags.home ?? home }, deps);
  } catch (error) {
    if (error instanceof DoctorUsageError) throw new UsageError(error.message);
    throw error;
  }
  log(flags.json === true ? JSON.stringify(report, null, 2) : renderText(report));
  return report.summary.exitCode;
}

// The first-run wizard. The second argument exists for tests.
export async function setupCommand({ target, flags, home }, deps = {}) {
  if (target !== undefined) throw new UsageError(`unexpected argument: ${target}`);
  // The wizard's GitHub step is the connect command itself, with the wizard's terminal and dependencies.
  const connect = ({ home: repo, env, reauth, ask, beforeWrite, onIssued, onWrite, interrupted }) =>
    connectCommand(
      { target: "github", flags: reauth ? { reauth: true } : {}, repo },
      {
        env,
        interactive: true,
        prompt: ask,
        write: deps.write,
        writeError: deps.writeError ?? deps.write,
        fetch: deps.fetch,
        exec: deps.run,
        isIgnored: deps.isIgnored,
        // Ctrl-C ends the wait for the device approval instead of polling on.
        sleep: (ms) =>
          Promise.race([(deps.sleep ?? ((time) => delay(time)))(ms), interrupted.then((error) => Promise.reject(error))]),
        now: deps.now,
        configFile: deps.configFile,
        beforeWrite,
        onIssued,
        onWrite,
      },
    );
  try {
    return await runSetup(flags, { home, connect, ...deps });
  } catch (error) {
    if (error instanceof SetupUsageError) throw new UsageError(error.message);
    throw error;
  }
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

// Records and pushes the cycle's manifest line and prints one line about it. A failure is already in the
// session log, sanitised; it is returned so the report sees it, and the schedule carries on.
async function manifestCycle(options) {
  const result = await publishManifest(options);
  const where = `${result.remote}/${result.branch}`;
  const what = result.commit ? result.commit.slice(0, 12) : "no commit";
  const failed = result.error ? `FAILED: ${result.reason}: ` : "";
  console.log(`manifest ${options.cycle}: ${failed}${what} -> ${where}`);
  return result;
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
  // The kept patch stays local by operator decision: only its attested hash is published, through the chain.
  paths.push(":(exclude,glob)runs/**/change.patch", ":(exclude,glob)runs/**/*.tmp");
  await git(repo, ["add", "-f", "--", ...paths]);
  const committed = (await git(repo, ["diff", "--cached", "--name-only", "--", ...paths])) !== "";
  if (committed) {
    const ran = entry.ok ? entry.summary?.decision : "FAILED";
    const outcome = entry.throttled ? "throttled" : ran;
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
async function runOne({ chore, runId, repo, runsDir, omegaMode, proposeToken, defaults, session }, deps = {}) {
  const runDir = path.join(runsDir, runId);
  const attestFile = path.join(runsDir, "attestations.jsonl");
  assertRecordIsFor(runDir, runId, chore);
  recordBaseline(runDir, session);

  const config = applyDefaults(session.config(), defaults);
  // The reader is anonymous. Analyses come from CI, and an absent analysis fails the gate. Only with
  // --propose is a pull request opened for CI to analyse.
  const reader = createSonarCloud({ projectKey: process.env.SONAR_PROJECT_KEY ?? config.sonar?.projectKey });
  const sonar = proposeToken === undefined ? reader : createProposingSonar({ sonar: reader, repo, token: proposeToken });
  const builder = createTirionBuilder(builderOptions(config));
  const omega = await (deps.startOmega ?? startOmega)({ rootDir: path.join(runsDir, "omega"), limits: config.reviewer, triageLimits: config.triage, ...omegaMode });
  try {
    const record = await (deps.runChore ?? runChore)({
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
  if (attestation) console.log(`attestation #${attestation.seq} ${attestation.hash.slice(0, 16)}...  chain: ${chain}`);
  else console.log(`attestation: none, no change was judged  chain: ${chain}`);
  if (report) console.log(`report: ${report}`);
}

function describeCycle({ cycle, ok, summary, error, throttled, reason }) {
  if (throttled) return `cycle ${cycle}: THROTTLED: ${reason}`;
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
    // --json takes a file for report and nothing for doctor.
    if (BOOLEAN_FLAGS.has(name) || (name === "json" && words[0] === "doctor")) {
      flags[name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new UsageError(`${argv[i]} needs a value`);
    flags[name] = REPEATABLE_FLAGS.has(name) ? [...(flags[name] ?? []), value] : value;
    i += 1;
  }

  // A chore name on its own is short for "run <chore>".
  const command = Object.hasOwn(COMMANDS, words[0] ?? "") ? words.shift() : "run";
  const { handler, flags: allowed, repoIsName = false, usesLocalPath = false } = COMMANDS[command];
  const unknown = Object.keys(flags).find((name) => !allowed.includes(name));
  if (unknown !== undefined) throw new UsageError(`unknown option for ${command}: --${unknown}`);
  if (words.length > 1) throw new UsageError(`unexpected argument: ${words[1]}`);
  return { handler, target: words[0], flags, repoIsName, usesLocalPath };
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

// The entry point stays last in this file: a handler runs while the module is still being evaluated, so a
// top-level const or let declared below this block would not be initialised yet.
// Importing this module (the tests do) must not start a run.
if (invokedDirectly()) {
  let exitCode = 0;
  try {
    const { handler, target, flags, repoIsName, usesLocalPath } = parseCommandLine(process.argv.slice(2));
    // The harness's own directory: where connect saves its connection file.
    const home = path.resolve(here, "..");
    // A run or schedule with no chore only gets as far as the usage error, so no connection is read for it.
    const fromConnection = usesLocalPath && (target !== undefined || handler === resumeCommand);
    // Read before anything runs; a build cannot change what this session works from.
    const session = fromConnection ? openSession({ home }) : undefined;
    const repo = repoIsName ? home : repoDirFor({ flags, home, fromConnection, session });
    const deps = handler === scheduleCommand ? { keepAwake: startKeepAwake, preflightBuilder: createTirionBuilder } : undefined;
    exitCode = await handler({ target, flags, repo, home, runsDir: path.join(repo, "runs"), session }, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n${USAGE}`);
      exitCode = 2;
    } else {
      console.error(`run aborted: ${redactText(error?.message ?? error)}`);
      exitCode = 1;
    }
  }
  process.exit(exitCode);
}
