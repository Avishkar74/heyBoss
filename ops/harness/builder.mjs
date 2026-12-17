import { run as defaultRun, tail } from "./util.mjs";
import { strippedEnv } from "./env.mjs";

/**
 * The builder is Tirion, called as a subprocess inside the throwaway worktree with the stripped
 * environment. The harness never writes the change itself. Two failed calls stop the step.
 */
export function createTirionBuilder({ bin = "tirion", provider, model, timeoutMs = 900_000, attempts = 2, baseEnv = process.env, run = defaultRun } = {}) {
  return {
    name: "tirion",
    async build({ prompt, cwd }) {
      const env = strippedEnv(baseEnv, {
        ...(provider ? { TIRION_BUILD_PROVIDER_PROFILE: provider } : {}),
        ...(model ? { TIRION_BUILD_BASE_MODEL: model } : {})
      });
      const log = [];
      for (let n = 1; n <= attempts; n += 1) {
        const r = await run(bin, ["-C", cwd, "--mode", "build", "--prompt", prompt], { cwd, env, timeoutMs });
        const output = r.stdout + r.stderr;
        const failed = r.code !== 0 || r.timedOut || /^error:/m.test(output);
        log.push({ attempt: n, code: r.code, timedOut: r.timedOut, tail: tail(output, 6) });
        if (!failed) return { ok: true, attempts: log };
      }
      return { ok: false, attempts: log };
    }
  };
}
