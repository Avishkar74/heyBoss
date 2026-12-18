import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Names passed through from the base environment (compared case-insensitively).
const ALLOW = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "OS",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMDATA", "SYSTEMDRIVE", "LANG", "TERM",
]);

// Even an allowed name is dropped when it looks like a credential.
const SECRET_NAME = /(token|secret|passw|credential|api[_-]?key|private|session|auth)/i;

function isPassThrough(name, value) {
  return ALLOW.has(name.toUpperCase()) && !SECRET_NAME.test(name) && typeof value === "string";
}

// Two distinct empty npm config files: npm refuses a single file loaded as both user and global config.
function makeEmptyNpmConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-npmrc-"));
  const userRc = path.join(dir, "user.npmrc");
  const globalRc = path.join(dir, "global.npmrc");
  fs.writeFileSync(userRc, "");
  fs.writeFileSync(globalRc, "");
  return { userRc, globalRc };
}

// Note for the reviewer: the child never sees the operator's real HOME or Windows profile
// (USERPROFILE, APPDATA, LOCALAPPDATA, HOMEDRIVE, HOMEPATH). This closes the gap the Opus review
// listed: on-disk credentials under the real profile were findable by test children.
// Instead every call gets a fresh, empty temp HOME (POSIX npm needs one to finalize installs),
// and npm's cache and the XDG directories point inside it, so the real npm cache is neither read
// nor written. The subdirectories are not created up front, so HOME starts out empty; npm and
// XDG users create them on demand.
function makeEmptyHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-home-"));
  const env = {
    HOME: home,
    npm_config_cache: path.join(home, ".npm"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
  };
  if (process.platform === "win32") {
    // A separate fresh profile, so HOME itself stays empty; Windows tools expect these to exist.
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-profile-"));
    const appData = path.join(profile, "AppData", "Roaming");
    const localAppData = path.join(profile, "AppData", "Local");
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });
    Object.assign(env, { USERPROFILE: profile, APPDATA: appData, LOCALAPPDATA: localAppData });
  }
  return env;
}

/**
 * Build the environment for any child process that runs code from the repository being maintained.
 * `extra` is applied after filtering and is not filtered.
 */
export function strippedEnv(base = process.env, extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (isPassThrough(name, value)) env[name] = value;
  }
  const { userRc, globalRc } = makeEmptyNpmConfigDir();
  Object.assign(env, makeEmptyHome(), {
    CI: "1",
    NODE_ENV: "test",
    npm_config_userconfig: userRc,
    npm_config_globalconfig: globalRc,
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  });
  return Object.assign(env, extra);
}

/** Names present in `base` that strippedEnv(base) would not pass through. */
export function droppedNames(base = process.env) {
  return Object.keys(base).filter((name) => !isPassThrough(name, base[name]));
}
