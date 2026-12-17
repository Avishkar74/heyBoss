import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

// Keys are sorted and undefined-valued keys dropped, so equal data always yields equal text.
export function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// npm.cmd cannot be spawned without a shell on Windows, so run the CLI script with node instead.
function resolveCommand(cmd, args) {
  if (cmd === "npm" || cmd === "npx") {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", `${cmd}-cli.js`);
    return { cmd: process.execPath, args: [cli, ...args] };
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

// Never rejects: resolves with the exit code, captured output and whether the timeout fired.
export function run(cmd, args = [], { cwd, env, timeoutMs = 120000, maxBytes = 2000000 } = {}) {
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
      child = spawn(resolved.cmd, resolved.args, { cwd, env, shell: false, windowsHide: true });
    } catch (error) {
      finish({ code: -1, stdout: "", stderr: String(error.message), timedOut: false });
      return;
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
      child.kill("SIGKILL");
      finish({ code: -2, timedOut: true });
    }, timeoutMs);
  });
}

// Last N lines of text with trailing whitespace trimmed; null/undefined count as "".
export function tail(text, lines = 20) {
  return String(text ?? "").trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}
