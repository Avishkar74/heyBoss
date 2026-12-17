import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";

export function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** JSON with sorted keys, so the same data always hashes the same. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** npm.cmd cannot be spawned without a shell on Windows, so run npm's own entry script with node. */
function resolveCommand(cmd, args) {
  if (cmd === "npm" || cmd === "npx") {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", `${cmd}-cli.js`);
    return { cmd: process.execPath, args: [cli, ...args] };
  }
  return { cmd, args };
}

/**
 * Run a command without a shell. Never throws: resolves with the exit code, captured output and
 * whether the timeout fired. Output is capped so a chatty command cannot exhaust memory.
 */
export function run(cmd, args = [], { cwd, env, timeoutMs = 120_000, maxBytes = 2_000_000 } = {}) {
  const resolved = resolveCommand(cmd, args);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(resolved.cmd, resolved.args, { cwd, env, windowsHide: true, shell: false });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: String(error.message), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (d) => { if (stdout.length < maxBytes) stdout += d; });
    child.stderr?.on("data", (d) => { if (stderr.length < maxBytes) stderr += d; });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(error.message), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? -2 : (code ?? -1), stdout, stderr, timedOut });
    });
  });
}

export function tail(text, lines = 20) {
  return String(text ?? "").trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}
