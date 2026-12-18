Create the file ops/harness/builder.mjs. Touch no other file.
Node 24 ES module. Imports (exist): { run as defaultRun, tail } from "./util.mjs"; { strippedEnv } from "./env.mjs".
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/builder.mjs
No chore-specific words (no: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog).

Export: createTirionBuilder({ bin = "tirion", provider, model, timeoutMs = 900000, attempts = 2, baseEnv = process.env, run = defaultRun }) -> { name: "tirion", async build({ prompt, cwd }) }.
build: env = strippedEnv(baseEnv, extra) where extra holds TIRION_BUILD_PROVIDER_PROFILE=provider and TIRION_BUILD_BASE_MODEL=model (each only if given). Up to `attempts` times call run(bin, ["-C", cwd, "--mode", "build", "--prompt", prompt], { cwd, env, timeoutMs }). An attempt FAILED when exit code != 0, or it timed out, or the combined output has a line starting "error:". Record { attempt, code, timedOut, tail: tail(output, 6) } for every attempt. Return { ok: true, attempts } on the first success; after the last failed attempt return { ok: false, attempts }. Never retry beyond `attempts`.
