import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { strippedEnv, droppedNames } from "../harness/env.mjs";

const base = {
  PATH: "/bin",
  SystemRoot: "C:\\Windows",
  GITHUB_TOKEN: "ghp_x",
  SONAR_TOKEN: "sq_x",
  AWS_SECRET_ACCESS_KEY: "k",
  ANTHROPIC_API_KEY: "k",
  NPM_TOKEN: "t",
  RANDOM_THING: "1"
};

test("secrets and unknown variables never reach the child", () => {
  const env = strippedEnv(base);
  for (const name of ["GITHUB_TOKEN", "SONAR_TOKEN", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "NPM_TOKEN", "RANDOM_THING"]) {
    assert.equal(name in env, false, name);
  }
  assert.equal(env.PATH, "/bin");
});

test("install scripts are off and npm reads empty config files", () => {
  const env = strippedEnv(base);
  assert.equal(env.npm_config_ignore_scripts, "true");
  assert.equal(fs.readFileSync(env.npm_config_userconfig, "utf8"), "");
  assert.equal(fs.readFileSync(env.npm_config_globalconfig, "utf8"), "");
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig, "npm refuses one file loaded as both");
});

test("the stripped environment is usable by a real npm call", async () => {
  const { run } = await import("../harness/util.mjs");
  const r = await run("npm", ["config", "get", "ignore-scripts"], { env: strippedEnv() });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "true");
});

test("an allowed name that looks like a credential is still dropped", () => {
  assert.equal("TEMP" in strippedEnv({ TEMP: "x" }), true);
  assert.equal("APPDATA_TOKEN" in strippedEnv({ APPDATA_TOKEN: "x" }), false);
});

test("extra values are applied after filtering", () => {
  assert.equal(strippedEnv(base, { TIRION_BUILD_BASE_MODEL: "m" }).TIRION_BUILD_BASE_MODEL, "m");
});

test("droppedNames lists what was removed", () => {
  assert.ok(droppedNames(base).includes("GITHUB_TOKEN"));
});
