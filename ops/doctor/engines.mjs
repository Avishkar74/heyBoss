// The two engines the harness runs on: Tirion (builds) and Omega (triage and review).
import path from "node:path";
import { clean, fail, isText, offline, ok, unchecked } from "./result.mjs";

export const TIRION_ARGS = Object.freeze(["doctor", "--json", "--no-update-check", "--no-repo-profile", "--only", "provider"]);
export const TIRION_TIMEOUT_MS = 60_000;
export const PROBE_TIMEOUT_MS = 60_000;
const BACKEND = "claude-code";
const SIGNED_IN = /signed in/i;
const SIGNED_OUT = /(not|n't) signed in/i;
const SAFE_SETTING = /^[\w.:/[\]-]{1,80}$/;

const SIGN_IN_FIX = "sign in to Claude Code in a terminal with `claude auth login`, then run `tirion doctor`";

function profileOf(ctx) {
  try {
    const config = JSON.parse(ctx.fs.readFileSync(path.join(ctx.home, "ops", "nightshift.config.json"), "utf8"));
    return isText(config?.tirion?.provider) ? config.tirion.provider : null;
  } catch {
    return null;
  }
}

function parseReport(stdout) {
  try {
    const report = JSON.parse(String(stdout ?? "").trim());
    return report?.schema === 1 && report.command === "doctor.report" && Array.isArray(report.data?.checks) ? report : null;
  } catch {
    return null;
  }
}

function unreadable(ctx, result) {
  const tail = clean(ctx, `${result.stdout ?? ""}\n${result.stderr ?? ""}`).slice(-200);
  const what = result.timedOut ? "timed out after 60 s" : `exit code ${result.code}`;
  return fail(
    `\`tirion doctor\` gave no usable report (${what}): ${tail || "no output"}`,
    "run `tirion doctor --json --only provider` in a terminal, fix what it reports, and update Tirion if it prints no JSON",
  );
}

// Tirion exits 1 when any of its checks fails and still prints the report, so the exit code is judged here.
function providerResult(report, profile, code) {
  const check = report.data.checks.find((entry) => entry?.name === `provider:${profile}`);
  if (!check) {
    return fail(
      `Tirion reported no provider check for profile ${profile}`,
      `run \`tirion providers list\` and make ${profile} your provider, or set tirion.provider in ops/nightshift.config.json`,
    );
  }
  const detail = String(check.detail ?? "");
  if (check.status !== "ok" || !SIGNED_IN.test(detail) || SIGNED_OUT.test(detail)) {
    return fail(`provider ${profile} is not signed in and ready: ${detail || "no detail"}`, SIGN_IN_FIX);
  }
  if (code !== 0) {
    const other = report.data.checks.find((entry) => entry?.status !== "ok")?.name;
    return fail(
      `Tirion itself reports another problem (exit code ${code}): ${isText(other) ? `check ${other}` : "it names no failing check"}`,
      "run `tirion doctor` in a terminal and fix what it reports",
    );
  }
  return ok(`Tirion ${report.data.version ?? "(version not reported)"}, provider ${profile}: ${detail}`);
}

async function tirionProvider(ctx) {
  if (isText(ctx.processEnv.ANTHROPIC_API_KEY)) {
    return fail(
      "ANTHROPIC_API_KEY is set: the build would fall back to a metered key",
      "remove ANTHROPIC_API_KEY from the shell (`Remove-Item Env:ANTHROPIC_API_KEY`) and from the user environment variables, then open a new terminal",
    );
  }
  const profile = profileOf(ctx);
  if (profile === null) {
    return fail("the harness config names no Tirion provider", "set tirion.provider in ops/nightshift.config.json (for example claude-plan)");
  }
  // Runs under --offline too: without --probe, Tirion reads the sign-in on this machine and sends nothing.
  const result = await ctx.run("tirion", [...TIRION_ARGS], { cwd: ctx.home, env: ctx.processEnv, timeoutMs: TIRION_TIMEOUT_MS });
  if (result.code === -1 && /ENOENT/.test(result.stderr ?? "")) {
    return fail("tirion was not found on PATH", "install Tirion, then rerun `node ops/cli.mjs doctor`");
  }
  const report = parseReport(result.stdout);
  return report ? providerResult(report, profile, result.code) : unreadable(ctx, result);
}

const isDigit = (char) => char >= "0" && char <= "9";
const VERSION_TAIL = /[\w.+-]/;

/** The first `digits.digits.digits` in the text with whatever version characters follow it, in one pass. */
export function versionIn(text) {
  let start = -1;
  let dots = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (isDigit(text[i])) {
      if (start < 0) start = i;
      if (dots === 2) {
        let end = i + 1;
        while (end < text.length && VERSION_TAIL.test(text[end])) end += 1;
        return text.slice(start, end);
      }
    } else if (text[i] === "." && isDigit(text[i - 1])) {
      dots += 1;
    } else {
      start = -1;
      dots = 0;
    }
  }
  return undefined;
}

async function omegaLauncher(ctx) {
  const launcher = ctx.resolveLauncher({ env: ctx.processEnv });
  const install = "install Omega with `npm install -g @future-agi/omega` (or set OMEGA_LAUNCH to omega-launch.cjs), then run `omega --version`";
  if (!launcher) return fail("the omega launcher was not found", install);
  const result = await ctx.run(launcher.cmd, [...launcher.prefix, "--version"], { env: ctx.processEnv, timeoutMs: 30_000 });
  const version = versionIn(String(result.stdout ?? ""));
  if (result.code !== 0 || !version) return fail(`\`omega --version\` failed with exit code ${result.code}`, install);
  return ok(`omega ${version} starts`);
}

const setting = (value) => (typeof value === "string" && SAFE_SETTING.test(value) ? value : null);

// Only the two named strings leave this function; no other key and no other file is touched.
function omegaSettings(ctx, file) {
  try {
    const { backend, model } = JSON.parse(ctx.fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return { backend: setting(backend), model: setting(model) };
  } catch {
    return null;
  }
}

async function omegaBackend(ctx) {
  const file = path.join(ctx.homedir, ".omega", "config.json");
  const fix = `run \`omega config\`, or edit ${file} and set "backend": "${BACKEND}"`;
  const settings = omegaSettings(ctx, file);
  if (!settings) return fail(`${file} is missing or is not valid JSON`, fix);
  const model = settings.model ?? "(not set)";
  if (settings.backend !== BACKEND) {
    return fail(`omega's backend is ${settings.backend ?? "(not set)"}, not ${BACKEND}; model is ${model}`, fix);
  }
  return ok(`omega is configured for the ${BACKEND} backend (the Claude Code sign-in); model is ${model}`);
}

const NAME = "omega answers on the same Claude plan";

async function omegaPlan(ctx) {
  const how = "run `node ops/cli.mjs doctor --probe`, which spends one short turn";
  if (ctx.offline) return offline();
  if (!ctx.probe) return unchecked(`${NAME}: a configured backend is not proof`, how);
  const advisor = ctx.createAdvisor({ env: ctx.processEnv, timeoutMs: PROBE_TIMEOUT_MS });
  const answer = await advisor.ask({ system: "Answer in one word.", user: "Reply with the word ready." });
  if (answer?.ok === true && isText(answer.providerId)) return ok(`${NAME}: answered by ${answer.providerId}`);
  return fail(
    `${NAME}: the probe turn failed: ${answer?.error ?? "no providerId in the reply"}`,
    "run `claude auth login`, check `claude auth status` shows your plan and ANTHROPIC_API_KEY is unset, then rerun `node ops/cli.mjs doctor --probe`",
  );
}

export const ENGINE_CHECKS = Object.freeze([
  { id: "tirion-provider", group: "tirion", required: true, run: tirionProvider },
  { id: "omega-launcher", group: "omega", required: true, run: omegaLauncher },
  { id: "omega-backend", group: "omega", required: true, run: omegaBackend },
  { id: "omega-plan", group: "omega", required: true, run: omegaPlan },
]);
