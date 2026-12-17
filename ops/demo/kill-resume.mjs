#!/usr/bin/env node
// Demo: a run killed in the middle of a step resumes at that step and does not redo finished work.
// Nothing is simulated. It starts the real CLI on a throwaway repo, kills its real process tree
// while Tirion is building, and starts the real resume command. Usage: node ops/demo/kill-resume.mjs
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const cli = path.join(root, "ops", "cli.mjs");

const FIXTURE = ["package.json", "package-lock.json", "src", "test", ".gitignore"];
const KILL_STEP = "build";
const MUST_SKIP = ["detect", "triage", "worktree"];
const POLL_MS = 250;
const BUILD_POLL_MS = 100;
const REACH_STEP_MS = 15 * 60_000;
const EXIT_WAIT_MS = 30_000;
const LOG_TAIL_LINES = 20;

const say = (message) => console.log(`[${new Date().toISOString()}] ${message}`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  process.exitCode = await main();
} catch (error) {
  say(`ERROR: ${error?.message ?? error}`);
  process.exitCode = 1;
}

async function main() {
  const runId = `demo-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const repo = path.join(root, ".nightshift", "demo", runId);
  const runDir = path.join(repo, "runs", runId);
  const stateFile = path.join(runDir, "state.json");
  const logFile = path.join(runDir, "log.ndjson");

  say(`1. creating a throwaway repo on ${os.hostname()} (${process.platform}, node ${process.version})`);
  createFixture(repo);
  say(`   repo: ${repo}`);

  if (!(await runUntilKilled({ repo, runId, stateFile }))) return 1;

  say("4. the process is gone; reading what it left on disk");
  const killed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  say(`   run status: ${killed.status}`);
  printSteps(killed);
  const buildStatus = killed.steps?.[KILL_STEP]?.status;
  if (killed.status !== "running" || buildStatus !== "running") {
    throw new Error(`expected run and ${KILL_STEP} to be "running" after the kill, got run "${killed.status}" and ${KILL_STEP} "${buildStatus}"`);
  }

  say(`5. resuming: node ${cli} resume ${runId} --repo ${repo}`);
  const resumed = spawnSync(process.execPath, [cli, "resume", runId, "--repo", repo], { cwd: repo, stdio: "inherit" });
  if (resumed.error) throw resumed.error;
  say(`   resume exit code: ${resumed.status ?? `none (signal ${resumed.signal})`}`);

  say("6. checking the run's own log");
  const final = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const events = readEvents(logFile);
  const evidence = collectEvidence(events);
  printEvidence(evidence);
  const problems = findProblems({ evidence, final, exitCode: resumed.status });
  if (problems.length > 0) {
    say(`NOT VERIFIED: ${problems.join("; ")}`);
  } else {
    say("KILL-AND-RESUME VERIFIED");
    say(`   skipped on resume: ${evidence.skipped.map((e) => e.step).join(", ")}`);
    say(`   ${KILL_STEP} restarted at ${evidence.restart.ts} (attempt ${evidence.restart.attempts})`);
  }
  // Resuming correctly and accepting the change are separate facts, so the decision is always shown.
  say(`   final run status: ${final.status}; decision: ${final.summary?.decision ?? "none"} (${final.summary?.reason ?? final.summary?.error ?? "no reason"})`);

  const keep = path.join(root, "runs", "demo", runId);
  fs.mkdirSync(keep, { recursive: true });
  for (const file of [stateFile, logFile]) fs.copyFileSync(file, path.join(keep, path.basename(file)));
  say(`7. evidence kept in ${keep}`);
  return problems.length > 0 ? 1 : 0;
}

function createFixture(repo) {
  fs.mkdirSync(repo, { recursive: true });
  for (const name of FIXTURE) {
    const source = path.join(root, name);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(repo, name), { recursive: true });
  }
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "nightshift");
  git(repo, "config", "user.email", "nightshift@localhost");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fixture");
}

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

// Starts the run and returns true once it has been killed inside KILL_STEP with uncommitted edits.
// Returns false, leaving the run alone, if the step finished first. Throws if it never got there.
async function runUntilKilled({ repo, runId, stateFile }) {
  const outputFile = path.join(repo, "runs", `${runId}.stdout.log`);
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  const output = fs.openSync(outputFile, "a");
  const args = [cli, "run", "dependency-watch", "--repo", repo, "--run-id", runId];
  const child = spawn(process.execPath, args, {
    cwd: repo,
    stdio: ["ignore", output, output],
    detached: false,
    windowsHide: true,
  });
  fs.closeSync(output);

  let ended = null;
  const gone = new Promise((resolve) => {
    const end = (how) => {
      ended ??= how;
      resolve();
    };
    child.on("exit", (code, signal) => end(`exit code ${code}, signal ${signal}`));
    child.on("error", (error) => end(`could not start: ${error.message}`));
  });

  say(`2. started: node ${args.join(" ")}`);
  say(`   pid: ${child.pid}; output: ${outputFile}`);
  say(`3. waiting for the ${KILL_STEP} step to be running with uncommitted edits in its worktree`);

  const worktree = path.join(repo, ".nightshift", "wt", runId);
  const deadline = Date.now() + REACH_STEP_MS;
  let state = null;
  let edits = "";
  for (;;) {
    state = tryReadJson(stateFile);
    if (state?.steps?.[KILL_STEP]?.status === "done") {
      say(`NOT VERIFIED: ${KILL_STEP} finished before a mid-edit kill was possible`);
      return false;
    }
    if (ended !== null) {
      const lines = fs.readFileSync(outputFile, "utf8").trimEnd().split(/\r?\n/).slice(-LOG_TAIL_LINES);
      throw new Error(`the run ended before it could be killed in ${KILL_STEP} (${ended}). Last output:\n${lines.join("\n")}`);
    }
    const building = state?.steps?.[KILL_STEP]?.status === "running";
    if (building) {
      // Without optional locks, so polling never blocks a git command of the builder.
      edits = git(worktree, "--no-optional-locks", "status", "--porcelain").trimEnd();
      // The step may have finished while git ran, so it is read again before deciding to kill.
      if (edits && tryReadJson(stateFile)?.steps?.[KILL_STEP]?.status === "running") break;
    }
    if (Date.now() >= deadline) {
      killTree(child.pid);
      throw new Error(`${KILL_STEP} was not running with uncommitted edits after ${REACH_STEP_MS / 60_000} minutes; the run was killed`);
    }
    await delay(building ? BUILD_POLL_MS : POLL_MS);
  }

  const elapsed = (Date.now() - Date.parse(state.steps[KILL_STEP].startedAt)) / 1000;
  say(`   uncommitted edits seen ${elapsed.toFixed(2)}s after ${KILL_STEP} started; git status --porcelain:`);
  for (const line of edits.split(/\r?\n/)) console.log(`     ${line}`);

  const done = Object.keys(state.steps).filter((name) => state.steps[name].status === "done");
  say(`   ${KILL_STEP} is running; already done: ${done.join(", ") || "none"}`);
  say(`   KILLING the process tree of pid ${child.pid}`);
  killTree(child.pid);

  const timeout = new AbortController();
  await Promise.race([gone, delayUnlessAborted(EXIT_WAIT_MS, timeout.signal)]);
  timeout.abort();
  if (ended === null) throw new Error(`pid ${child.pid} is still alive ${EXIT_WAIT_MS / 1000}s after the kill`);
  say(`   pid ${child.pid} is gone: ${ended}`);
  return true;
}

function delayUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

function killTree(pid) {
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`.trim();
    for (const line of text.split(/\r?\n/).filter(Boolean)) say(`   taskkill: ${line}`);
    return;
  }
  // The child is not detached, so it leads no process group and kill(-pid) would miss it.
  for (const target of [pid, ...descendants(pid)]) {
    try {
      process.kill(target, "SIGKILL");
      say(`   SIGKILL sent to pid ${target}`);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

function descendants(pid) {
  const listing = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  if (listing.error) throw listing.error;
  const rows = listing.stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const found = [pid];
  // The list grows while it is walked, which visits every generation.
  for (const parent of found) {
    for (const [id, ppid] of rows) if (ppid === parent) found.push(id);
  }
  return found.slice(1);
}

// Null while the file is missing, locked or half written; the caller polls again.
function tryReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readEvents(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`${file} line ${index + 1} is not JSON: ${error.message}`, { cause: error });
    }
  });
}

// Only what was logged after run_resumed counts as behaviour of the resume.
function collectEvidence(events) {
  const at = events.findIndex((e) => e.event === "run_resumed");
  const after = at === -1 ? [] : events.slice(at + 1);
  const starts = Map.groupBy(events.filter((e) => e.event === "step_start"), (e) => e.step);
  return {
    resumedLine: events[at] ?? null,
    skipped: after.filter((e) => e.event === "step_skipped"),
    restart: after.find((e) => e.event === "step_start" && e.step === KILL_STEP && e.attempts === 2) ?? null,
    startedTwice: [...starts.values()].filter((list) => list.length === 2).flat(),
  };
}

function findProblems({ evidence, final, exitCode }) {
  const problems = [];
  if (!evidence.resumedLine) problems.push("the log has no run_resumed line");
  const skipped = new Set(evidence.skipped.map((e) => e.step));
  const redone = MUST_SKIP.filter((step) => !skipped.has(step));
  if (redone.length > 0) problems.push(`not skipped on resume: ${redone.join(", ")}`);
  if (!evidence.restart) problems.push(`${KILL_STEP} was not started a second time`);
  if (final.status !== "done") problems.push(`the run ended "${final.status}", not "done"`);
  if (exitCode !== 0) problems.push(`resume exited with ${exitCode}`);
  return problems;
}

function printSteps(state) {
  for (const [name, { status, attempts }] of Object.entries(state.steps ?? {})) {
    console.log(`     ${name.padEnd(10)} ${status.padEnd(8)} attempt ${attempts}`);
  }
}

function printEvidence({ resumedLine, skipped, startedTwice }) {
  const rows = [...(resumedLine ? [resumedLine] : []), ...skipped, ...startedTwice];
  rows.sort((a, b) => a.ts.localeCompare(b.ts));
  console.table(
    rows.map(({ ts, event, step, attempts, completed }) => ({
      time: ts,
      event,
      step: step ?? "",
      detail: completed ? `completed: ${completed.join(", ")}` : attempts ? `attempt ${attempts}` : "",
    })),
  );
}
