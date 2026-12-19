// `setup`: the first-run wizard. It never decides that something works: the doctor's checks do.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLIENT_ID_KEY, githubNameOf, gitIgnores, notIgnoredError, originOf } from "../connect/github.mjs";
import { diagnose, renderText } from "../doctor/index.mjs";
import { redactText } from "../harness/redact.mjs";
import { run } from "../harness/util.mjs";
import { TELEGRAM_HOST } from "../report/adapters/telegram.mjs";
import { isSavableValue, loadEnvFile, saveSecret, writeFileAtomic } from "../report/envfile.mjs";
import { watchInterrupts } from "./interrupt.mjs";
import { createJournal } from "./journal.mjs";
import { acquireLock } from "./lock.mjs";
import { ENV, loadReportConfig, secretsIn } from "../report/notify.mjs";
import { isValidUserId } from "../report/connections.mjs";
import { configureGoogle, doctorStore, GOOGLE_DOCTOR_GROUPS, GOOGLE_STEPS, googleStore } from "./google.mjs";
import { Interrupted, readLine } from "./prompt.mjs";
import { DISCORD_STEPS, GITHUB_APP_STEPS, OMEGA_STEPS, SLACK_STEPS, TELEGRAM_STEPS, TIRION_STEPS, sonarSteps } from "./steps.mjs";

export const SETUP_GROUPS = Object.freeze(["tirion", "omega", "sonar", "github", "telegram", "slack", "discord", "google"]);
// Other names that select a group.
const ALIASES = Object.freeze({ gmail: "google", calendar: "google" });
const MANUAL = Object.freeze({ tirion: () => TIRION_STEPS, omega: () => OMEGA_STEPS, sonar: sonarSteps });

const CREDENTIALS = Object.freeze({
  telegram: {
    steps: TELEGRAM_STEPS,
    secret: ENV.TELEGRAM_TOKEN,
    tokenEnv: "NIGHTSHIFT_SETUP_TELEGRAM_TOKEN",
    idEnv: "NIGHTSHIFT_SETUP_TELEGRAM_CHAT_ID",
    tokenCheck: "telegram-bot",
    tokenLabel: "Telegram bot token",
    idLabel: "chat id",
    key: "chatId",
    idShape: /^(?:-?\d{1,20}|@\w{4,32})$/,
  },
  slack: {
    steps: SLACK_STEPS,
    secret: ENV.SLACK_TOKEN,
    tokenEnv: "NIGHTSHIFT_SETUP_SLACK_TOKEN",
    idEnv: "NIGHTSHIFT_SETUP_SLACK_CHANNEL_ID",
    tokenCheck: "slack-auth",
    tokenLabel: "Slack Bot User OAuth Token",
    idLabel: "channel ID",
    key: "channelId",
    idShape: /^[A-Za-z0-9]{2,32}$/,
  },
  discord: {
    steps: DISCORD_STEPS,
    secret: ENV.DISCORD_TOKEN,
    tokenEnv: "NIGHTSHIFT_SETUP_DISCORD_TOKEN",
    idEnv: "NIGHTSHIFT_SETUP_DISCORD_CHANNEL_ID",
    tokenCheck: "discord-auth",
    tokenLabel: "Discord bot token",
    idLabel: "channel ID",
    key: "channelId",
    idShape: /^\d{2,25}$/,
  },
});

// Every token of the three services fits this; anything else could change the URL or header it goes into.
const TOKEN_SHAPE = /^[\w.:-]+$/;
const ATTEMPTS = 3;
const CHAT_TYPES = new Set(["private", "group", "supergroup", "channel"]);
const CANNOT_VALIDATE = "cannot validate, so nothing was saved";

export class SetupUsageError extends Error {}
// Ends one group with the status shown in the table.
class Stop extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const refuse = (message) => new Stop("FAIL", message);
const needsYou = (message) => new Stop("needs you", message);

// The local SONAR_TOKEN is optional (only CI needs it), so the doctor's "off" for it does not block sonar.
const passes = (result) => result.status === "ok" || (result.id === "sonar-token" && result.status === "off");
const allPass = (results) => results.length > 0 && results.every(passes);

function selectedGroups(only = []) {
  const named = only.map((group) => (Object.hasOwn(ALIASES, group) ? ALIASES[group] : group));
  if (named.some((group) => !SETUP_GROUPS.includes(group))) {
    throw new SetupUsageError(`unknown group for --only; valid groups: ${SETUP_GROUPS.join(", ")}`);
  }
  return named.length === 0 ? [...SETUP_GROUPS] : SETUP_GROUPS.filter((group) => named.includes(group));
}

// The doctor's names for the wizard's groups.
const doctorGroups = (groups) => groups.flatMap((group) => (group === "google" ? GOOGLE_DOCTOR_GROUPS : [group]));

function createSession(flags, deps) {
  const home = path.resolve(flags.home ?? deps.home);
  const io = deps.fs ?? fs;
  if (!io.existsSync(home)) throw new SetupUsageError("--home must name an existing directory");
  const processEnv = deps.env ?? process.env;
  const input = deps.input ?? process.stdin;
  const output = deps.output ?? process.stdout;
  const write = deps.write ?? ((line) => console.log(line));
  const exec = deps.run ?? run;
  const session = {
    home,
    io,
    processEnv,
    exec,
    deps,
    flags,
    fromEnv: flags["from-env"] === true,
    interactive: deps.interactive ?? Boolean(input.isTTY && output.isTTY),
    fetch: deps.fetch ?? globalThis.fetch,
    envFile: path.join(home, ".env.local"),
    reportFile: path.join(home, "ops", "nightshift.report.json"),
    secrets: [],
    interrupted: false,
    // What a rollback after Ctrl-C put back, and what it could not.
    undone: { restored: [], problems: [] },
    summarizing: false,
  };
  session.env = () => {
    try {
      return loadEnvFile(session.envFile, processEnv);
    } catch {
      return processEnv;
    }
  };
  session.clean = (text) => {
    const env = session.env();
    return redactText(text, { env, extra: [...secretsIn(env), ...session.secrets] });
  };
  session.say = (text) => write(session.clean(text));
  // Unredacted: only for the sign-in URL, which holds the client id by design.
  session.write = write;
  const prompt = deps.prompt ?? ((question, { secret }) => readLine({ input, output, question, secret }));
  session.ask = async (question, { secret = false } = {}) => {
    session.guard.stopIfInterrupted();
    try {
      return String(await prompt(session.clean(question), { secret }));
    } catch (error) {
      if (error instanceof Interrupted) session.interrupted = true;
      throw error;
    }
  };
  return session;
}

// The wizard's own inputs never reach the checks, and so never the programs the checks start.
function withoutSetupNames(env) {
  const names = Object.keys(env).filter((name) => name.toUpperCase().startsWith("NIGHTSHIFT_SETUP_"));
  if (names.length === 0) return env;
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
}

/** The doctor's results for the groups; `env`, `reportConfig` and `store` let a candidate be judged before it is saved. */
async function check(session, groups, { env = session.processEnv, reportConfig, user = session.flags.user, store } = {}) {
  const only = doctorGroups(groups);
  const doctorDeps = { fetch: session.fetch, run: session.exec, ...session.deps.doctor, env: withoutSetupNames(env), reportConfig };
  const options = { home: session.home, only, probe: true };
  if (only.some((group) => GOOGLE_DOCTOR_GROUPS.includes(group))) {
    doctorDeps.store = doctorStore(store ?? googleStore(session));
    if (isValidUserId(user)) options.user = user;
  }
  // probe: a configured Omega backend is not proof, so the question is really asked.
  const { results } = await diagnose(options, doctorDeps);
  return results;
}

function showProblems(session, results) {
  const bad = results.filter((result) => !passes(result));
  session.say(renderText({ results: bad, summary: { message: "" } }).trimEnd());
}

function showSteps(session, group, steps) {
  session.say(`[needs you] ${group}:`);
  for (const step of steps) session.say(step);
}

async function originName(session) {
  try {
    return githubNameOf(await originOf(session.home, session.exec, session.processEnv));
  } catch {
    return null;
  }
}

async function manualGroup(session, group) {
  const fullName = group === "sonar" ? await originName(session) : null;
  showSteps(session, group, MANUAL[group](fullName));
  return "needs you";
}

async function githubGroup(session, results) {
  const env = session.env();
  if (!allPass(results) && String(env[CLIENT_ID_KEY] ?? "").trim() === "") {
    showSteps(session, "github", GITHUB_APP_STEPS);
    return "needs you";
  }
  if (!session.interactive || session.fromEnv || !session.deps.connect) {
    showSteps(session, "github", ["  1. Run `node ops/cli.mjs setup --only github` in an interactive terminal, without --from-env."]);
    return "needs you";
  }
  return session.guard.hold(() => connectGroup(session, env));
}

const GITHUB_REVOKE =
  "github: the access you approved is still valid at GitHub (the token was discarded here, not revoked); revoke it at https://github.com/settings/applications";

// The connect command writes before the doctor can judge, so every write is recorded and undone unless all pass.
async function connectGroup(session, env) {
  const journal = createJournal(session.io, session.envFile);
  let issued = false;
  const undo = () => {
    const undone = journal.rollback();
    if (issued) session.say(GITHUB_REVOKE);
    return undone;
  };
  let passed = false;
  try {
    const code = await session.deps.connect({
      home: session.home,
      env,
      reauth: session.flags.reconfigure === true,
      ask: (question) => session.ask(question),
      interrupted: session.guard.interrupted,
      beforeWrite: (file) => {
        // The only .env.local write of the connect command is a newly issued token.
        if (file === session.envFile) issued = true;
        session.guard.stopIfInterrupted();
      },
      onWrite: (file, record) => journal.record(file, record),
    });
    // The connect command catches every error, so an interrupted question is remembered here.
    session.guard.stopIfInterrupted();
    const after = await session.guard.unlessInterrupted(check(session, ["github"]));
    passed = code === 0 && allPass(after);
    if (!passed) showProblems(session, after);
  } catch (error) {
    const undone = undo();
    if (session.interrupted) throw noteInterrupt(session, undone);
    session.say(`[FAIL] github: ${outcomeOf(undone)}`);
    throw error;
  }
  if (passed) {
    session.say("[ok] github: connected and checked");
    return "ok";
  }
  session.say(`[FAIL] github: ${outcomeOf(undo())}`);
  return "FAIL";
}

function outcomeOf({ restored, problems }) {
  if (problems.length > 0) return problems.join("; ");
  return restored.length > 0 ? "the previous files were restored" : "nothing was saved";
}

function noteInterrupt(session, { restored, problems }) {
  session.undone.restored.push(...restored);
  session.undone.problems.push(...problems);
  return new Interrupted();
}

// The report file as it is now. A file that cannot be safely rewritten refuses the group.
function readReport(session, group) {
  let bytes = null;
  try {
    bytes = session.io.readFileSync(session.reportFile);
  } catch (error) {
    if (error?.code !== "ENOENT") throw refuse(`could not read ops/nightshift.report.json (${error?.code ?? "read error"}); nothing was saved`);
    return { bytes, text: "", json: {} };
  }
  const text = bytes.toString("utf8");
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!isObject(json) || (json[group] !== undefined && !isObject(json[group]))) {
    throw refuse("ops/nightshift.report.json is not valid JSON of the expected shape; repair it first, nothing was saved");
  }
  return { bytes, text, json };
}

function indentOf(text) {
  for (const line of text.split("\n")) {
    let width = 0;
    while (line[width] === " " || line[width] === "\t") width += 1;
    if (width > 0) return line.slice(0, width);
  }
  return "  ";
}

function reportText({ text }, next) {
  let out = JSON.stringify(next, null, indentOf(text));
  if (text === "" || text.endsWith("\n")) out += "\n";
  return text.includes("\r\n") ? out.replaceAll("\n", "\r\n") : out;
}

function configuredIds(session) {
  try {
    return loadReportConfig(session.reportFile);
  } catch {
    throw refuse("ops/nightshift.report.json cannot be read; nothing was saved");
  }
}

// Judges a candidate with the doctor. `only` names one check; without it every check of the group counts.
async function judge(session, group, token, { id, only }) {
  const spec = CREDENTIALS[group];
  const config = configuredIds(session);
  if (id !== undefined) config[group] = { [spec.key]: id };
  const env = { ...session.processEnv, [spec.secret]: token };
  const results = await check(session, [group], { env, reportConfig: config });
  const judged = only === undefined ? results : results.filter((result) => result.id === only);
  if (allPass(judged)) return true;
  showProblems(session, judged);
  if (judged.some((result) => result.status === "unchecked")) throw refuse(CANNOT_VALIDATE);
  return false;
}

// Asks (or reads from the environment) until `accept` takes a value; three attempts at a terminal, one otherwise.
async function obtain(session, { label, envName, read, shape, accept }) {
  const attempts = session.fromEnv ? 1 : ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const value = session.fromEnv ? String(session.processEnv[envName] ?? "") : await read();
    if (value === "") throw needsYou(`no ${label} was given; nothing was saved`);
    if (!shape(value)) session.say(`[FAIL] that ${label} has characters or a length that cannot be saved`);
    else if (await accept(value)) return value;
  }
  throw refuse(`the ${label} was not accepted; nothing was saved`);
}

const CHAT_FIELDS = ["message", "edited_message", "channel_post", "my_chat_member"];

// The distinct chats that wrote to the bot: type and numeric id only, nothing else leaves this function.
async function recentChats(session, token) {
  let updates;
  try {
    const response = await session.fetch(`${TELEGRAM_HOST}/bot${token}/getUpdates`, { method: "GET", signal: AbortSignal.timeout(20_000) });
    updates = (await response.json())?.result;
  } catch {
    // The error's text may hold the URL, and with it the token.
    return [];
  }
  const chats = new Map();
  for (const update of Array.isArray(updates) ? updates : []) {
    for (const field of CHAT_FIELDS) {
      const chat = update?.[field]?.chat;
      if (Number.isSafeInteger(chat?.id) && CHAT_TYPES.has(chat.type)) chats.set(String(chat.id), chat.type);
    }
  }
  return [...chats].map(([id, type]) => ({ id, type }));
}

async function askChatId(session, token, current) {
  await session.ask("Send any message to your bot, then press Enter: ");
  const chats = await recentChats(session, token);
  if (chats.length === 0) session.say("no recent chat was found; type the chat id");
  chats.forEach((chat, i) => session.say(`  ${i + 1}. ${chat.type} ${chat.id}`));
  const keep = current === null ? "" : ` (Enter keeps ${current})`;
  const answer = (await session.ask(`Number from the list, or a chat id${keep}: `)).trim();
  if (answer === "") return current ?? "";
  const picked = chats.find((_chat, i) => String(i + 1) === answer);
  return picked ? picked.id : answer;
}

async function askId(session, group, token) {
  const spec = CREDENTIALS[group];
  const current = configuredIds(session)[group][spec.key];
  if (group === "telegram") return askChatId(session, token, current);
  const keep = current === null ? "" : ` (Enter keeps ${current})`;
  const answer = (await session.ask(`${group} ${spec.idLabel}${keep}: `)).trim();
  return answer === "" ? (current ?? "") : answer;
}

async function writeSecret(session, journal, name, value) {
  const record = await saveSecret({
    envFile: session.envFile,
    name,
    value,
    isIgnored: session.deps.isIgnored ?? ((file) => gitIgnores(file, session.exec)),
    notIgnored: notIgnoredError,
    fs: session.io,
  });
  journal.record(session.envFile, record);
}

async function writeValues(session, journal, group, token, id) {
  const spec = CREDENTIALS[group];
  await writeSecret(session, journal, spec.secret, token);
  session.guard.stopIfInterrupted();
  // Read now, not before the wait above, so an edit made meanwhile is kept.
  const report = readReport(session, group);
  if (String(report.json[group]?.[spec.key] ?? "") === id) return;
  writeReport(session, journal, report, { ...report.json, [group]: { ...report.json[group], [spec.key]: id } });
}

function writeReport(session, journal, report, next) {
  session.io.mkdirSync(path.dirname(session.reportFile), { recursive: true });
  const mode = report.bytes === null ? 0o644 : session.io.statSync(session.reportFile).mode & 0o777;
  const written = Buffer.from(reportText(report, next));
  writeFileAtomic(session.reportFile, written, {
    mode,
    temp: `${session.reportFile}.${crypto.randomBytes(6).toString("hex")}.tmp`,
    fs: session.io,
  });
  journal.record(session.reportFile, { previous: report.bytes, mode, written });
}

// Writes, then judges what is on disk; anything short of all ok puts the files back.
async function save(session, group, token, id) {
  const spec = CREDENTIALS[group];
  const journal = createJournal(session.io, session.envFile);
  let problem;
  try {
    await writeValues(session, journal, group, token, id);
    const env = { ...session.processEnv };
    delete env[spec.secret];
    const results = await session.guard.unlessInterrupted(check(session, [group], { env }));
    if (!allPass(results)) {
      showProblems(session, results);
      problem = "the check after saving did not pass";
    }
  } catch (error) {
    problem = error?.message ?? String(error);
  }
  // Ctrl-C also reaches child processes, so whatever failed after it is the interrupt.
  if (session.interrupted) throw noteInterrupt(session, journal.rollback());
  if (problem === undefined) return;
  throw refuse(`${problem}; ${outcomeOf(journal.rollback())}`);
}

async function configure(session, group) {
  const spec = CREDENTIALS[group];
  if (!session.fromEnv && !session.interactive) throw needsYou("there is no terminal to ask in; run in one, or use --from-env");
  readReport(session, group);
  if (session.fromEnv) {
    const missing = [spec.tokenEnv, spec.idEnv].filter((name) => !session.processEnv[name]);
    session.secrets.push(...[session.processEnv[spec.tokenEnv]].filter(Boolean));
    if (missing.length > 0) throw needsYou(`set ${missing.join(" and ")}; nothing was saved`);
  } else {
    showSteps(session, group, spec.steps);
  }
  const token = await obtain(session, {
    label: spec.tokenLabel,
    envName: spec.tokenEnv,
    read: async () => {
      const value = await session.ask(`${spec.tokenLabel} (not shown; Enter skips): `, { secret: true });
      // Only spaces and tabs from a paste are dropped; a line break stays, and is refused.
      const trimmed = value.replace(/^[ \t]+/, "").trimEnd();
      const typed = value.includes("\n") ? value : trimmed;
      if (typed.length >= 4) session.secrets.push(typed);
      return typed;
    },
    shape: (value) => isSavableValue(value) && TOKEN_SHAPE.test(value),
    accept: (value) => judge(session, group, value, { only: spec.tokenCheck }),
  });
  const id = await obtain(session, {
    label: spec.idLabel,
    envName: spec.idEnv,
    read: () => askId(session, group, token),
    shape: (value) => spec.idShape.test(value),
    accept: (value) => judge(session, group, token, { id: value }),
  });
  await session.guard.hold(() => save(session, group, token, id));
  session.say(`[ok] ${group}: saved and checked (${spec.idLabel} ${id})`);
  if (session.processEnv[spec.secret] && session.processEnv[spec.secret] !== token) {
    session.say(`warning: ${spec.secret} is set in this shell and overrides .env.local; remove it from the shell`);
  }
}

async function credentialGroup(session, group) {
  try {
    await configure(session, group);
    return "ok";
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    session.say(`[${error.status}] ${group}: ${error.message}`);
    if (error.status === "needs you") for (const step of CREDENTIALS[group].steps) session.say(step);
    return error.status;
  }
}

// Own lines of .env.local through saveSecret, and the one userId key of the report file.
async function writeGoogle(session, journal, { clientId, clientSecret, userId }) {
  for (const [name, value] of [[ENV.GOOGLE_CLIENT_ID, clientId], [ENV.GOOGLE_CLIENT_SECRET, clientSecret]]) {
    session.guard.stopIfInterrupted();
    await writeSecret(session, journal, name, value);
  }
  session.guard.stopIfInterrupted();
  const report = readReport(session, "google");
  if (report.json.userId !== userId) writeReport(session, journal, report, { ...report.json, userId });
}

async function googleGroup(session) {
  try {
    if (session.flags.user !== undefined && !isValidUserId(session.flags.user)) {
      throw refuse("invalid user id: use 1-128 characters of A-Z a-z 0-9 . _ @ -; nothing was saved");
    }
    const results = await check(session, ["google"]);
    if (allPass(results) && session.flags.reconfigure !== true) {
      session.say(`[ok] google: already working - ${results.map((r) => r.detail).join("; ")}`);
      return "ok";
    }
    await configureGoogle(session, { refuse, needsYou, check, showProblems, allPass, readReport, writeGoogle, noteInterrupt });
    session.say("[ok] google: saved and checked");
    for (const name of [ENV.GOOGLE_CLIENT_ID, ENV.GOOGLE_CLIENT_SECRET]) {
      if (session.processEnv[name]) session.say(`warning: ${name} is set in this shell and overrides .env.local; remove it from the shell`);
    }
    return "ok";
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    session.say(`[${error.status}] google: ${error.message}`);
    if (error.status === "needs you") for (const step of GOOGLE_STEPS) session.say(step);
    return error.status;
  }
}

async function runGroup(session, group) {
  if (group === "google") return googleGroup(session);
  const results = await check(session, [group]);
  const manual = Object.hasOwn(MANUAL, group);
  if (allPass(results) && (manual || session.flags.reconfigure !== true)) {
    const detail = results.filter((r) => r.status === "ok").map((r) => r.detail).join("; ");
    session.say(`[ok] ${group}: already working - ${detail}`);
    return "ok";
  }
  if (manual) {
    showProblems(session, results);
    return manualGroup(session, group);
  }
  return group === "github" ? githubGroup(session, results) : credentialGroup(session, group);
}

// The table and the verdict come from one more doctor pass, not from what each step believed.
async function summarize(session, groups, outcomes) {
  session.summarizing = true;
  const results = await check(session, groups);
  let open = 0;
  session.say("");
  for (const group of SETUP_GROUPS) {
    let status = "skipped";
    if (groups.includes(group)) {
      const own = doctorGroups([group]);
      const passed = allPass(results.filter((result) => own.includes(result.group)));
      const attempted = outcomes.get(group);
      if (passed && attempted !== "FAIL") status = "ok";
      else status = attempted === "FAIL" ? "FAIL" : "needs you";
      if (status !== "ok") open += 1;
    }
    session.say(`[${status}] ${group}`);
  }
  session.say(open === 0 ? "setup complete: everything checked passed" : `setup incomplete: ${open} groups need you or failed`);
  return open === 0 ? 0 : 1;
}

async function runGroups(session, groups) {
  const outcomes = new Map();
  for (const group of groups) outcomes.set(group, await runGroup(session, group));
  return summarize(session, groups, outcomes);
}

// Says what Ctrl-C left behind; exit 1 instead of 130 when something could not be put back.
function reportInterrupt(session) {
  const { restored, problems } = session.undone;
  if (problems.length > 0) {
    session.say(`interrupted; ${problems.join("; ")}`);
    return 1;
  }
  if (restored.length > 0) session.say(`interrupted; restored what was there before: ${restored.join(", ")}`);
  else if (session.summarizing) session.say("interrupted during the final check; what the groups saved was kept");
  else session.say("interrupted; nothing was saved for the group in progress");
  return 130;
}

/** Runs the wizard and returns the exit code: 0 all ok, 1 something is open, 130 interrupted. */
export async function runSetup(flags = {}, deps = {}) {
  const groups = selectedGroups(flags.only);
  const session = createSession(flags, deps);
  const lock = acquireLock(session.home, { now: deps.now, alive: deps.pidAlive });
  if (lock.refusal) {
    session.say(`[FAIL] setup: ${lock.refusal}`);
    return 1;
  }
  session.guard = watchInterrupts(session, deps.signals);
  try {
    return await session.guard.race(runGroups(session, groups));
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error;
    return reportInterrupt(session);
  } finally {
    session.guard.stop();
    lock.release();
  }
}
