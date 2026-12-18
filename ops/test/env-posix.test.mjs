import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strippedEnv, droppedNames } from "../harness/env.mjs";

const isWin = process.platform === "win32";

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isInsideOrSame(child, parent) {
  return path.resolve(child) === path.resolve(parent) || isInside(child, parent);
}

test("HOME is a fresh, empty temp directory and not the real HOME", () => {
  const env = strippedEnv();
  assert.equal(typeof env.HOME, "string");
  assert.ok(fs.statSync(env.HOME).isDirectory());
  assert.deepEqual(fs.readdirSync(env.HOME), []);
  assert.ok(isInside(env.HOME, fs.realpathSync(os.tmpdir())) || isInside(env.HOME, os.tmpdir()), env.HOME);
  assert.notEqual(path.resolve(env.HOME), path.resolve(os.homedir()));
  if (process.env.HOME) assert.notEqual(path.resolve(env.HOME), path.resolve(process.env.HOME));
});

test("two calls give two different HOME directories", () => {
  assert.notEqual(strippedEnv().HOME, strippedEnv().HOME);
});

test("on win32 the profile directories point at a fresh temp profile", { skip: !isWin }, () => {
  const env = strippedEnv();
  assert.ok(isInside(env.USERPROFILE, os.tmpdir()), env.USERPROFILE);
  assert.ok(isInside(env.APPDATA, env.USERPROFILE), env.APPDATA);
  assert.ok(isInside(env.LOCALAPPDATA, env.USERPROFILE), env.LOCALAPPDATA);
  for (const name of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    if (process.env[name]) assert.notEqual(path.resolve(env[name]), path.resolve(process.env[name]), name);
  }
});

test("npm cache and XDG directories point inside the temp HOME", () => {
  const env = strippedEnv();
  for (const name of ["npm_config_cache", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
    assert.ok(isInsideOrSame(env[name], env.HOME), `${name}=${env[name]}`);
  }
});

test("the real profile and credentials do not leak from the base environment", () => {
  const base = {
    PATH: "/bin",
    HOME: "/real/home",
    USERPROFILE: "C:\\Users\\operator",
    APPDATA: "C:\\Users\\operator\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\operator\\AppData\\Local",
    HOMEDRIVE: "C:",
    HOMEPATH: "\\Users\\operator",
    GITHUB_TOKEN: "ghp_leak_value",
    OPENAI_API_KEY: "sk-leak-value",
  };
  const env = strippedEnv(base);
  const values = Object.values(env);
  for (const name of Object.keys(base)) {
    if (name === "PATH") continue;
    assert.equal(values.includes(base[name]), false, `${name} leaked`);
  }
  assert.equal("HOMEDRIVE" in env, false);
  assert.equal("HOMEPATH" in env, false);
  assert.equal("GITHUB_TOKEN" in env, false);
  assert.equal("OPENAI_API_KEY" in env, false);
});

test("extra overrides HOME", () => {
  assert.equal(strippedEnv({}, { HOME: "/chosen/home" }).HOME, "/chosen/home");
});

test("droppedNames lists the profile variables present in base", () => {
  const dropped = droppedNames({
    PATH: "/bin",
    HOME: "/real/home",
    USERPROFILE: "C:\\Users\\operator",
    APPDATA: "C:\\Users\\operator\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\operator\\AppData\\Local",
  });
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    assert.ok(dropped.includes(name), name);
  }
  assert.equal(dropped.includes("PATH"), false);
});
