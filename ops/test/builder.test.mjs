import test from "node:test";
import assert from "node:assert/strict";
import { createTirionBuilder } from "../harness/builder.mjs";

const fakeRun = (results) => {
  const calls = [];
  const fn = async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return results[Math.min(calls.length - 1, results.length - 1)]; };
  fn.calls = calls;
  return fn;
};
const ok = { code: 0, stdout: "done", stderr: "", timedOut: false };
const bad = { code: 1, stdout: "", stderr: "boom", timedOut: false };

test("one success is enough", async () => {
  const run = fakeRun([ok]);
  const r = await createTirionBuilder({ run, provider: "ollama", model: "m" }).build({ prompt: "p", cwd: "/w" });
  assert.equal(r.ok, true);
  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.calls[0].args.slice(-2), ["--prompt", "p"]);
});

test("two failures stop the step; there is no third try", async () => {
  const run = fakeRun([bad]);
  const r = await createTirionBuilder({ run }).build({ prompt: "p", cwd: "/w" });
  assert.equal(r.ok, false);
  assert.equal(run.calls.length, 2);
  assert.equal(r.attempts.length, 2);
});

test("a retry can recover", async () => {
  const run = fakeRun([bad, ok]);
  assert.equal((await createTirionBuilder({ run }).build({ prompt: "p", cwd: "/w" })).ok, true);
});

test("an 'error:' line or a timeout counts as failure even with exit 0", async () => {
  const errLine = fakeRun([{ code: 0, stdout: "error: no provider is configured", stderr: "", timedOut: false }]);
  assert.equal((await createTirionBuilder({ run: errLine }).build({ prompt: "p", cwd: "/w" })).ok, false);
  const slow = fakeRun([{ code: -2, stdout: "", stderr: "", timedOut: true }]);
  assert.equal((await createTirionBuilder({ run: slow }).build({ prompt: "p", cwd: "/w" })).ok, false);
});

test("the builder runs with a stripped environment plus its provider selection", async () => {
  const run = fakeRun([ok]);
  const baseEnv = { PATH: "/bin", GITHUB_TOKEN: "t", SONAR_TOKEN: "s", ANTHROPIC_API_KEY: "k" };
  await createTirionBuilder({ run, baseEnv, provider: "ollama", model: "qwen" }).build({ prompt: "p", cwd: "/w" });
  const env = run.calls[0].opts.env;
  assert.equal(env.TIRION_BUILD_PROVIDER_PROFILE, "ollama");
  assert.equal(env.TIRION_BUILD_BASE_MODEL, "qwen");
  for (const n of ["GITHUB_TOKEN", "SONAR_TOKEN", "ANTHROPIC_API_KEY"]) assert.equal(n in env, false);
  assert.equal(env.npm_config_ignore_scripts, "true");
});
