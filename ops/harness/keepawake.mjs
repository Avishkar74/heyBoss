// Holds the machine awake for the life of a session by keeping one child process alive.
//
// It only holds an execution-state request (or the platform's inhibitor) and changes no power setting
// and no registry value: when the child ends, the request ends with it. It never throws; where the
// request cannot be held it says so and the session carries on.
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import path from "node:path";
import { taskkillPath } from "./util.mjs";

// The child outlives the planned span by this much, so a late last cycle is still covered.
const MARGIN_MS = 3_600_000;
const READY = "nightshift-awake";
const READY_TIMEOUT_MS = 60_000;
// A POSIX inhibitor prints nothing, so one still running after this long is taken to be holding.
const GRACE_MS = 2_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];

// The command that holds the machine awake on this platform, or null when there is none.
export function keepAwakeCommand({ spanMs, platform = process.platform, env = process.env }) {
  const seconds = Math.ceil((Math.max(0, spanMs) + MARGIN_MS) / 1000);
  if (platform === "win32") {
    // No double quote appears in the script, so it needs no command-line escaping. 80000001 is
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$member = '[DllImport({0}kernel32.dll{0})] public static extern uint SetThreadExecutionState(uint esFlags);' -f [char]34",
      "$power = Add-Type -MemberDefinition $member -Name Power -Namespace Nightshift -PassThru",
      "if ($power::SetThreadExecutionState([Convert]::ToUInt32('80000001', 16)) -eq 0) { exit 1 }",
      `[Console]::Out.WriteLine('${READY}')`,
      `Start-Sleep -Seconds ${seconds}`,
    ].join("; ");
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    return {
      method: "SetThreadExecutionState",
      command: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
    };
  }
  if (platform === "darwin") return { method: "caffeinate", command: "caffeinate", args: ["-i", "-t", String(seconds)] };
  if (platform === "linux") {
    const args = ["--what=sleep", "--who=nightshift", "--why=unattended run", "sleep", String(seconds)];
    return { method: "systemd-inhibit", command: "systemd-inhibit", args };
  }
  return null;
}

// Synchronous, so it also works inside a process 'exit' handler.
function endTree(child, platform) {
  if (child.pid && platform === "win32") {
    const result = spawnSync(taskkillPath(), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    if (result.status === 0) return;
  } else if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // no group of its own
    }
  }
  child.kill("SIGKILL");
}

const notHeld = (method, reason) => ({ held: false, method, reason, release() {}, ended: () => null });

export async function startKeepAwake({
  spanMs,
  platform = process.platform,
  env = process.env,
  spawn = nodeSpawn,
  killTree = endTree,
  proc = process,
  readyTimeoutMs = READY_TIMEOUT_MS,
  graceMs = GRACE_MS,
}) {
  const plan = keepAwakeCommand({ spanMs, platform, env });
  if (!plan) return notHeld("none", `keep-awake is unavailable on ${platform}`);

  let child;
  try {
    child = spawn(plan.command, plan.args, {
      shell: false,
      windowsHide: true,
      detached: platform !== "win32",
      stdio: ["ignore", platform === "win32" ? "pipe" : "ignore", "ignore"],
    });
  } catch (error) {
    return notHeld(plan.method, `the keep-awake process could not start: ${error.message}`);
  }

  let ended = null;
  let released = false;
  const handlers = [];
  function release() {
    if (released) return;
    released = true;
    for (const [event, handler] of handlers) proc.removeListener(event, handler);
    if (ended !== null) return;
    try {
      killTree(child, platform);
    } catch {
      // already gone
    }
  }
  const listen = (event, handler) => {
    handlers.push([event, handler]);
    proc.once(event, handler);
  };
  listen("exit", release);
  for (const signal of SIGNALS) {
    listen(signal, () => {
      release();
      // Listening replaced the default of ending the process; with no other listener, restore it.
      if (proc.listenerCount(signal) > 0) return;
      try {
        proc.kill(proc.pid, signal);
      } catch {
        proc.exit(1);
      }
    });
  }

  let timer;
  const failure = await new Promise((resolve) => {
    const gone = (reason) => {
      ended = reason;
      resolve(reason);
    };
    timer = setTimeout(() => resolve("the keep-awake process did not confirm in time"), readyTimeoutMs);
    child.on("error", (error) => gone(`the keep-awake process could not start: ${error.message}`));
    child.on("exit", (code) => gone(`the keep-awake process ended (exit ${code})`));
    if (platform === "win32") {
      let output = "";
      child.stdout.on("data", (chunk) => {
        output = (output + chunk).slice(-200);
        if (output.includes(READY)) resolve(null);
      });
    } else {
      child.once("spawn", () => {
        clearTimeout(timer);
        timer = setTimeout(() => resolve(null), graceMs);
      });
    }
  });
  clearTimeout(timer);
  if (failure !== null) {
    release();
    return notHeld(plan.method, failure);
  }
  // Neither the child nor its pipe may keep the CLI running.
  child.unref?.();
  child.stdout?.unref?.();
  return { held: true, method: plan.method, reason: "sleep is held off while the session runs", release, ended: () => ended };
}
