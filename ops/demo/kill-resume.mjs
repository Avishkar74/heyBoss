#!/usr/bin/env node
// Demo: a run killed in the middle of a step resumes at that step and does not redo finished work.
// Nothing is simulated. It starts the real CLI on a throwaway repo, kills its real process tree
// while Tirion is building, and starts the real resume command. Usage: node ops/demo/kill-resume.mjs
// Whether the resumed builder redid the edit is judged from file hashes and mtimes, not from its report.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { gitPath, taskkillPath } from "../harness/util.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const cli = path.join(root, "ops", "cli.mjs");

const FIXTURE = ["package.json", "package-lock.json", "src", "test", ".gitignore"];
const KILL_STEP = "build";
const MUST_SKIP = ["detect", "triage", "worktree"];
const POLL_MS = 250;
const BUILD_POLL_MS = 100;
const WATCH_POLL_MS = 50;
const MANIFEST = "package.json";
// The harness regenerates it in its finalize step, so a change to it says nothing about the builder.
const LOCKFILE = "package-lock.json";
const MAX_BLOB_BYTES = 256 * 1024 * 1024;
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
  const worktree = path.join(repo, ".nightshift", "wt", runId);

  say(`1. creating a throwaway repo on ${os.hostname()} (${process.platform}, node ${process.version})`);
  createFixture(repo);
  say(`   repo: ${repo}`);

  if (!(await runUntilKilled({ repo, runId, stateFile, worktree }))) return 1;

  // Taken once the process is gone, so it includes anything written between seeing the edit and the kill.
  const atKill = recordFiles(worktree);
  say(`   files in the worktree at the kill (${atKill.at}):`);
  printKillRecord(atKill);

  say("4. the process is gone; reading what it left on disk");
  const killed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  say(`   run status: ${killed.status}`);
  printSteps(killed);
  const buildStatus = killed.steps?.[KILL_STEP]?.status;
  if (killed.status !== "running" || buildStatus !== "running") {
    throw new Error(`expected run and ${KILL_STEP} to be "running" after the kill, got run "${killed.status}" and ${KILL_STEP} "${buildStatus}"`);
  }

  say(`5. resuming: node ${cli} resume ${runId} --repo ${repo}`);
  say(`   polling ${atKill.files.map((f) => f.path).join(", ")} every ${WATCH_POLL_MS} ms until it exits`);
  const { resumed, watch } = await resumeWatched({ repo, runId, stateFile, worktree, atKill });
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

  say("   comparing the files at the kill with the run's commit");
  const noRedo = checkNoRedo({ repo, runId, atKill, watch, commit: final.steps?.commit?.result?.commit ?? null });
  printNoRedo(noRedo);

  const keep = path.join(root, "runs", "demo", runId);
  fs.mkdirSync(keep, { recursive: true });
  for (const file of [stateFile, logFile]) fs.copyFileSync(file, path.join(keep, path.basename(file)));
  fs.writeFileSync(path.join(keep, "nodoredo.json"), `${JSON.stringify(noRedo, null, 2)}\n`);
  say(`7. evidence kept in ${keep}`);
  return problems.length > 0 || noRedo.reasons.length > 0 ? 1 : 0;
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
  // Commits must hold the exact bytes on disk, or their hashes could not be compared.
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fixture");
}

function git(cwd, ...args) {
  const result = spawnSync(gitPath(), args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

// Starts the run and returns true once it has been killed inside KILL_STEP with uncommitted edits.
// Returns false, leaving the run alone, if the step finished first. Throws if it never got there.
async function runUntilKilled({ repo, runId, stateFile, worktree }) {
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
    const result = spawnSync(taskkillPath(), ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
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
  // Only reached off Windows; an absolute path, so PATH never picks the program.
  const listing = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  if (listing.error) throw listing.error;
  const rows = listing.stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const found = [pid];
  // The list grows while it is walked, which visits every generation.
  for (const parent of found) {
    for (const [id, ppid] of rows) if (ppid === parent) found.push(id);
  }
  return found.slice(1);
}

// A declaration, not a const: main() runs above this line, before a const here would be initialized.
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// A missing file has null fields. Any other error is thrown.
function fingerprint(file) {
  try {
    const hash = sha256(fs.readFileSync(file));
    const { mtimeMs, size } = fs.statSync(file);
    return { sha256: hash, mtimeMs, size };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { sha256: null, mtimeMs: null, size: null };
  }
}

// Every uncommitted file, plus the manifest and the lockfile even when they are not edited yet.
function recordFiles(worktree) {
  const args = ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
  const entries = git(worktree, ...args).split("\0").filter(Boolean);
  const statuses = new Map(entries.map((entry) => [entry.slice(3), entry.slice(0, 2)]));
  const paths = new Set([...statuses.keys(), MANIFEST, LOCKFILE]);
  const files = [...paths].map((file) => ({
    path: file,
    gitStatus: statuses.get(file) ?? null,
    ...fingerprint(path.join(worktree, file)),
  }));
  return { at: new Date().toISOString(), files };
}

// Runs the real resume command and polls the recorded files from just before it starts until it exits.
async function resumeWatched({ repo, runId, stateFile, worktree, atKill }) {
  const watcher = createWatcher({ worktree, stateFile, files: atKill.files });
  watcher.poll();

  // Set by the child's callbacks; the loop below reads `settled` to know when to stop.
  const exit = { settled: false, resumed: null };
  const child = spawn(process.execPath, [cli, "resume", runId, "--repo", repo], { cwd: repo, stdio: "inherit" });
  const exited = new Promise((resolve) => {
    const settle = (outcome) => {
      if (exit.settled) return;
      exit.resumed = outcome;
      exit.settled = true;
      resolve();
    };
    child.on("exit", (status, signal) => settle({ status, signal }));
    child.on("error", (error) => settle({ error }));
  });
  while (!exit.settled) {
    watcher.poll();
    await Promise.race([exited, delay(WATCH_POLL_MS)]);
  }
  watcher.poll();
  const { resumed } = exit;
  if (resumed.error) throw resumed.error;
  return { resumed, watch: watcher.result() };
}

function createWatcher({ worktree, stateFile, files }) {
  const last = new Map(files.map((file) => [file.path, file]));
  const changes = [];
  const startedAt = new Date().toISOString();
  let polls = 0;
  let unreadable = 0;
  let longestGapMs = 0;
  let lastPoll = null;
  let disposedAt = null;

  function poll() {
    if (disposedAt) return;
    const now = Date.now();
    if (lastPoll !== null) longestGapMs = Math.max(longestGapMs, now - lastPoll);
    lastPoll = now;
    polls += 1;
    for (const { path: file } of files) {
      const before = last.get(file);
      let after;
      try {
        after = fingerprint(path.join(worktree, file));
      } catch {
        // Locked for a moment by its writer; a change is still there at the next poll.
        unreadable += 1;
        continue;
      }
      if (after.sha256 === before.sha256 && after.mtimeMs === before.mtimeMs) continue;

      const state = tryReadJson(stateFile);
      if (after.sha256 === null) {
        // The harness removes the whole worktree in its dispose step; that is not an edit.
        if (state?.steps?.dispose) {
          disposedAt = new Date().toISOString();
          return;
        }
        // Without the state it cannot be told apart from a deletion by the builder; ask again.
        if (state === null) continue;
      }
      const change = {
        time: new Date().toISOString(),
        path: file,
        kind: file === LOCKFILE ? "harness-regenerated" : "re-applied or changed by the resumed builder",
        runningStep: Object.entries(state?.steps ?? {}).find(([, step]) => step.status === "running")?.[0] ?? null,
        oldSha256: before.sha256,
        newSha256: after.sha256,
        oldMtimeMs: before.mtimeMs,
        newMtimeMs: after.mtimeMs,
      };
      last.set(file, after);
      changes.push(change);
      say(`   CHANGED ${file} (${change.kind}; step ${change.runningStep ?? "unknown"}): ${change.oldSha256} -> ${change.newSha256}`);
    }
  }

  const result = () => ({
    startedAt,
    endedAt: new Date().toISOString(),
    worktreeDisposedAt: disposedAt,
    pollMs: WATCH_POLL_MS,
    polls,
    longestGapMs,
    unreadable,
    changes,
  });
  return { poll, result };
}

// Hash of a file as committed, or null when the commit does not have it.
function committedHash(repo, commit, file) {
  if (git(repo, "ls-tree", "-z", commit, "--", file) === "") return null;
  const args = ["show", `${commit}:${file}`];
  const result = spawnSync(gitPath(), args, { cwd: repo, windowsHide: true, maxBuffer: MAX_BLOB_BYTES });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return sha256(result.stdout);
}

// A rejected run's branch is deleted, but its commit object stays readable in the throwaway repo.
function checkNoRedo({ repo, runId, atKill, watch, commit }) {
  const reasons = [];
  if (!commit) reasons.push("the run made no commit to compare with");
  const comparison = atKill.files.map((file) => {
    const changes = watch.changes.filter((change) => change.path === file.path);
    const row = {
      path: file.path,
      editedAtKill: file.gitStatus !== null,
      sha256AtKill: file.sha256,
      sha256InCommit: commit ? committedHash(repo, commit, file.path) : null,
      mtimeChangedDuringResume: changes.some((change) => change.newMtimeMs !== file.mtimeMs),
      note: file.path === LOCKFILE ? "harness-regenerated; not judged" : "",
    };
    if (file.path !== LOCKFILE) {
      if (commit && row.sha256AtKill !== row.sha256InCommit) reasons.push(`${file.path} in the commit differs from the kill`);
      if (row.mtimeChangedDuringResume) reasons.push(`${file.path} was written during the resume`);
      else if (changes.length > 0) reasons.push(`${file.path} changed content during the resume`);
    }
    return row;
  });
  const verdict = `NO-REDO CHECK: ${reasons.length > 0 ? `FAILED (${reasons.join("; ")})` : "PASSED"}`;
  return { runId, commit, verdict, reasons, comparison, atKill, watch };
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

function printKillRecord({ files }) {
  console.table(
    files.map((file) => ({
      path: file.path,
      git: file.gitStatus ?? "unmodified",
      sha256: file.sha256 ?? "missing",
      mtimeMs: file.mtimeMs,
      size: file.size,
    })),
  );
}

function printNoRedo({ commit, verdict, comparison, watch }) {
  const regenerated = watch.changes.filter((change) => change.path === LOCKFILE).length;
  say(`   commit: ${commit ?? "none"}; ${watch.polls} polls, longest gap ${watch.longestGapMs} ms`);
  say(`   changes during the resume: ${watch.changes.length - regenerated} to watched files, ${regenerated} to ${LOCKFILE} (harness-regenerated)`);
  console.table(
    comparison.map((row) => ({
      file: row.path,
      "sha256 at kill": row.sha256AtKill ?? "missing",
      "sha256 in commit": row.sha256InCommit ?? "missing",
      "mtime changed during resume": row.mtimeChangedDuringResume ? "yes" : "no",
      note: row.note,
    })),
  );
  say(verdict);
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
