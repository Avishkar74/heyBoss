import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

// UTF-16 code unit order, the same order as the default Array.prototype.sort on strings. Not localeCompare:
// canonical() feeds hashes, so its output must never depend on locale or change for existing inputs.
function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// Keys are sorted and undefined-valued keys dropped, so equal data always yields equal text.
export function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareCodeUnits);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// npm.cmd cannot be spawned without a shell on Windows, so run the CLI script with node instead. That layout
// (<node dir>/node_modules/npm) is Windows-only; elsewhere, or when the script is missing, PATH resolves npm.
export function resolveCommand(
  cmd,
  args,
  { platform = process.platform, execPath = process.execPath, exists = fs.existsSync } = {},
) {
  if ((cmd === "npm" || cmd === "npx") && platform === "win32") {
    const cli = path.win32.join(path.win32.dirname(execPath), "node_modules", "npm", "bin", `${cmd}-cli.js`);
    if (exists(cli)) return { cmd: execPath, args: [cli, ...args] };
  }
  return { cmd, args };
}

// Collects chunks up to maxBytes and stops growing after that.
function collector(maxBytes) {
  const chunks = [];
  let size = 0;
  return {
    push(chunk) {
      if (size >= maxBytes) return;
      const room = maxBytes - size;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      size += part.length;
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

const isWindows = process.platform === "win32";

// Absolute path to taskkill.exe, so the kill never resolves a program through PATH.
export function taskkillPath(env = process.env) {
  return path.win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", "taskkill.exe");
}

// Absolute path of the first git(.exe) found in env's PATH entries, or null. Relative entries are ignored.
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

export function findGit({ env = process.env, platform = process.platform, exists = isFile } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const searchPath = env.PATH ?? env.Path ?? env.path ?? "";
  const name = platform === "win32" ? "git.exe" : "git";
  for (const dir of searchPath.split(p.delimiter)) {
    let entry = dir.trim();
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    if (entry === "" || !p.isAbsolute(entry)) continue;
    const candidate = p.join(entry, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

let cachedGit = null;
// findGit for this process, resolved once; throws when no git is on PATH.
export function gitPath() {
  cachedGit ??= findGit();
  if (cachedGit === null) throw new Error("git was not found in any absolute PATH entry");
  return cachedGit;
}

// Kills the child and every process it started. Windows: taskkill walks the tree by parent pid, so it must run
// before the child itself dies; its failure is ignored apart from a direct kill as fallback. POSIX: the child
// was spawned detached, so it leads its own process group and the negative pid signals the whole group.
function killTree(child) {
  const pid = child.pid;
  if (!pid) return;
  if (isWindows) {
    let killer;
    try {
      killer = spawn(taskkillPath(), ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    } catch {
      child.kill("SIGKILL");
      return;
    }
    killer.on("error", () => child.kill("SIGKILL"));
    killer.on("exit", (code) => {
      if (code !== 0) child.kill("SIGKILL");
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// Detached POSIX children no longer share the terminal's process group, so take their groups down when we exit.
const liveGroups = new Set();
let exitHookInstalled = false;
function trackGroup(pid) {
  liveGroups.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const groupPid of liveGroups) {
      try {
        process.kill(-groupPid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}

function runOnce(cmd, args = [], { cwd, env, input, timeoutMs = 120000, maxBytes = 2000000 } = {}) {
  const resolved = resolveCommand(cmd, args);
  return new Promise((resolve) => {
    const out = collector(maxBytes);
    const err = collector(maxBytes);
    let settled = false;
    let timedOut = false;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout: out.text(), stderr: err.text() });
    };

    let child;
    try {
      child = spawn(resolved.cmd, resolved.args, { cwd, env, shell: false, windowsHide: true, detached: !isWindows });
    } catch (error) {
      finish({ code: -1, stdout: "", stderr: String(error.message), timedOut: false });
      return;
    }

    const groupPid = !isWindows ? child.pid : undefined;
    if (groupPid) trackGroup(groupPid);
    child.on("exit", () => {
      if (groupPid) liveGroups.delete(groupPid);
    });

    // Closed at once even without input: a child that asks a question reads end-of-file instead of waiting
    // for someone to answer until its timeout.
    if (child.stdin) {
      // A child that exits without reading closes the pipe; its exit code already says what happened.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }

    child.stdout?.on("data", (chunk) => out.push(chunk));
    child.stderr?.on("data", (chunk) => err.push(chunk));

    child.on("error", (error) => {
      err.push(Buffer.from(String(error.message)));
      finish({ code: -1, timedOut });
    });

    child.on("close", (code) => {
      finish({ code: timedOut ? -2 : (code ?? -1), timedOut });
    });

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      finish({ code: -2, timedOut: true });
    }, timeoutMs);
  });
}

// Windows STATUS_DLL_INIT_FAILED (0xC0000142): the OS killed the child while it was still starting.
const START_FAILED_CODE = 3221225794;
const START_RETRY_DELAYS_MS = [250, 500];

// Only git is retried: node and test commands run repository code, which must never be repeated.
export function isRetryableStartFailure(cmd, { code, stdout, stderr, timedOut }) {
  const name = path.win32.basename(String(cmd)).toLowerCase();
  return (name === "git" || name === "git.exe") && code === START_FAILED_CODE && stdout === "" && stderr === "" && !timedOut;
}

// Never rejects: resolves with the exit code, captured output, whether the timeout fired and the start retries made.
export async function run(cmd, args = [], options) {
  let result = await runOnce(cmd, args, options);
  let startRetries = 0;
  // A silent exit with this code is taken to mean the program never started. That is a heuristic, not a
  // proof, so it is applied to git alone.
  while (isWindows && startRetries < START_RETRY_DELAYS_MS.length && isRetryableStartFailure(cmd, result)) {
    await new Promise((resolve) => setTimeout(resolve, START_RETRY_DELAYS_MS[startRetries]));
    result = await runOnce(cmd, args, options);
    startRetries += 1;
  }
  return { ...result, startRetries };
}

// Last N lines of text with trailing whitespace trimmed; null/undefined count as "".
export function tail(text, lines = 20) {
  return String(text ?? "").trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}
