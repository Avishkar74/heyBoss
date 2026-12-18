import { run as runProcess, tail } from "./util.mjs";
import { strippedEnv } from "./env.mjs";

// Builds the change by invoking the Tirion CLI in build mode inside the working copy.
// Each attempt is judged on exit code, timeout, and any output line beginning with "error:".

const ERROR_LINE = /^error:/m;

function buildExtraEnv({ provider, model }) {
  const extra = {};
  if (provider) extra.TIRION_BUILD_PROVIDER_PROFILE = provider;
  if (model) extra.TIRION_BUILD_BASE_MODEL = model;
  return extra;
}

export function createTirionBuilder({
  bin = "tirion",
  provider,
  model,
  timeoutMs = 900000,
  attempts = 2,
  baseEnv = process.env,
  run = runProcess,
} = {}) {
  return {
    name: "tirion",
    async build({ prompt, cwd }) {
      const env = strippedEnv(baseEnv, buildExtraEnv({ provider, model }));
      const args = ["-C", cwd, "--mode", "build", "--prompt", prompt];
      const log = [];

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const result = await run(bin, args, { cwd, env, timeoutMs });
        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        const timedOut = Boolean(result.timedOut);
        const failed = result.code !== 0 || timedOut || ERROR_LINE.test(output);

        log.push({ attempt, code: result.code, timedOut, tail: tail(output, 6) });
        if (!failed) return { ok: true, attempts: log };
      }

      return { ok: false, attempts: log };
    },
  };
}
