// A judgement from Claude, asked through Omega's own claude-code backend (the operator's Claude plan).
//
// The advisor only answers questions. The Omega agents own every decision, their memory and the record:
// they may use an answer, and they fall back to their deterministic rules whenever the advisor fails.
// ask() never throws and never puts a secret into an error message.
//
// This runs only inside the Omega agent process. The child inherits the environment unchanged because
// the Claude login lives in the operator's home directory; the build and test sandboxes keep their
// stripped environment and never reach this file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run as runProcess } from "../harness/util.mjs";
import { redactText } from "../harness/redact.mjs";
import { DEFAULT_RUN_MODEL, mentionsLimit } from "../harness/budget.mjs";
const DEFAULT_BACKEND = "claude-code";
const DEFAULT_TIMEOUT_MS = 180000;
const OUTPUT_CAP_BYTES = 1000000;
const COMPLETED_EVENT = "model.stream.completed";
const API_KEY_REFUSAL = "ANTHROPIC_API_KEY is set: the call would use a metered key, not the Claude plan";

// Where the omega launcher lives. On Windows `omega` is omega.cmd, which Node will not spawn without a
// shell, so the script it runs is spawned with node instead. Null when it cannot be found.
export function resolveLauncher({ platform = process.platform, env = process.env, exists = fs.existsSync, execPath = process.execPath } = {}) {
  if (platform !== "win32") return { cmd: "omega", prefix: [] };
  const source = env ?? {};
  const explicit = source.OMEGA_LAUNCH;
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return exists(explicit) ? { cmd: execPath, prefix: [explicit] } : null;
  }
  // Windows variable names are case-insensitive; the PATH entry is often spelt "Path".
  const pathKey = Object.keys(source).find((key) => key.toUpperCase() === "PATH");
  const entries = String((pathKey && source[pathKey]) ?? "").split(";");
  for (const raw of entries) {
    const dir = unquote(raw.trim());
    if (dir === "") continue;
    if (!exists(path.win32.join(dir, "omega.cmd"))) continue;
    const launcher = path.win32.join(dir, "node_modules", "@future-agi", "omega", "omega-launch.cjs");
    if (exists(launcher)) return { cmd: execPath, prefix: [launcher] };
  }
  return null;
}

function unquote(text) {
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

// The result line of one `omega chat --json` turn: the last stdout line that starts with "{" and parses
// as an object with a string content. Notice lines (directory trust and the like) come before it.
export function parseTurn(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (value === null || typeof value !== "object" || typeof value.content !== "string") continue;
    const events = Array.isArray(value.events) ? value.events : [];
    let completed = null;
    for (const event of events) {
      if (event && event.kind === COMPLETED_EVENT) completed = event;
    }
    const meta = completed?.metadata ?? {};
    const usage = tokenCounts(value.usage) ?? tokenCounts(meta.usage) ?? tokenCounts(completed?.usage);
    return {
      ...(usage ? { usage } : {}),
      content: value.content,
      providerId: typeof meta.providerId === "string" && meta.providerId !== "" ? meta.providerId : null,
      api: typeof meta.api === "string" && meta.api !== "" ? meta.api : null,
    };
  }
  return null;
}

// Token counts where a turn carries them under either usual spelling; null otherwise.
function tokenCounts(usage) {
  const input = usage?.inputTokens ?? usage?.input_tokens;
  const output = usage?.outputTokens ?? usage?.output_tokens;
  const isCount = (n) => Number.isInteger(n) && n >= 0;
  return isCount(input) && isCount(output) ? { input, output } : null;
}

// The first JSON object in a model's text, tolerating prose or a code fence around it; null when none.
// One pass over the text: brace depth is tracked outside and inside JSON strings, and each balanced
// top-level span is parsed once, so adversarial input cannot make this slow.
export function parseJudgement(text) {
  if (typeof text !== "string") return null;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (depth === 0) {
      if (ch === "{") {
        depth = 1;
        start = i;
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const parsed = tryParse(text.slice(start, i + 1));
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

function tryParse(span) {
  try {
    const value = JSON.parse(span);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function apiKeyIsSet(env) {
  const value = env?.ANTHROPIC_API_KEY;
  return typeof value === "string" && value.trim() !== "";
}

export function createAdvisor({
  model = DEFAULT_RUN_MODEL,
  backend = DEFAULT_BACKEND,
  run,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowApiKey = false,
  env = process.env,
  workDir,
} = {}) {
  let workspace = null;

  function workspaceDir() {
    if (workspace) return workspace;
    if (workDir) {
      fs.mkdirSync(workDir, { recursive: true });
      workspace = workDir;
    } else {
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), "omega-advisor-"));
    }
    return workspace;
  }

  function defaultRun({ args, env: childEnv, timeoutMs: limit }) {
    const launcher = resolveLauncher({ env: childEnv });
    if (!launcher) return Promise.resolve({ code: null, stdout: "", stderr: "", unavailable: true });
    // Argument array, shell: false (inside run); the prompt is one argv element, never a shell string.
    return runProcess(launcher.cmd, [...launcher.prefix, ...args], {
      cwd: workspaceDir(),
      env: childEnv,
      timeoutMs: limit,
      maxBytes: OUTPUT_CAP_BYTES,
    });
  }

  const runTurn = typeof run === "function" ? run : defaultRun;

  // Provider check. A stale ANTHROPIC_API_KEY silently makes the local claude CLI bill a metered API key
  // instead of the operator's Claude plan, and this project has already been bitten by that. So the
  // model is not called while one is set, unless the caller opts in with allowApiKey.
  function check() {
    if (!allowApiKey && apiKeyIsSet(env)) return { ok: false, error: API_KEY_REFUSAL };
    return { ok: true };
  }

  async function ask({ system, user } = {}) {
    const started = Date.now();
    const fail = (error, extra = {}) => ({ ok: false, error, ms: Date.now() - started, ...extra });
    try {
      const provider = check();
      if (!provider.ok) return fail(provider.error, { refused: true });

      const prompt = `${String(system ?? "")}\n\n${String(user ?? "")}`;
      const args = [
        "chat",
        "--backend", backend,
        "--model", model,
        "--workspace", workspaceDir(),
        "--solo", "--lean", "--no-learning", "--no-memory-blocks", "--no-tui", "--plain", "--json",
        prompt,
      ];

      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      });
      let result;
      try {
        result = await Promise.race([Promise.resolve().then(() => runTurn({ args, env, timeoutMs })), timeout]);
      } finally {
        clearTimeout(timer);
      }

      if (!result || typeof result !== "object") return fail("omega returned no result");
      if (result.timedOut) return fail(`omega did not answer within ${timeoutMs} ms`);
      if (result.unavailable) return fail("omega launcher not found");
      // Looked for only when the turn failed, so a judgement that talks about limits is not mistaken.
      const limited = () => {
        const last = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trimEnd().split(/\r?\n/).slice(-5).join("\n");
        return mentionsLimit(last) ? { limitHit: true } : {};
      };
      if (result.code !== 0) return fail(`omega exited with code ${result.code}`, limited());

      const turn = parseTurn(result.stdout);
      if (!turn) return fail("no JSON result line in omega's output", limited());
      // The model that answered is the one the turn reports, never the one that was asked for.
      if (!turn.providerId) return fail("the turn reported no providerId");
      return {
        ok: true,
        text: redactText(turn.content, { env }),
        providerId: turn.providerId,
        api: turn.api,
        ...(turn.usage ? { usage: turn.usage } : {}),
        ms: Date.now() - started,
      };
    } catch {
      // The thrown error could carry anything, so its text is not passed on.
      return fail("the advisor call failed");
    }
  }

  return { model, backend, timeoutMs, check, ask };
}
