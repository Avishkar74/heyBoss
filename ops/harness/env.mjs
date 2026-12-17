import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Only these variables are passed through. Everything else (tokens, API keys, cloud credentials)
// is dropped by default rather than filtered out by name.
const ALLOW = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "OS", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "SYSTEMDRIVE", "LANG", "TERM"
]);

// Belt and braces: even an allowed name is dropped when it looks like a credential.
const SECRET_NAME = /(token|secret|passw|credential|api[_-]?key|private|session|auth)/i;

/**
 * Build the environment for any step that runs code from the target repo (install, tests, builder).
 * `extra` is set after filtering, so callers can add selected non-secret settings.
 * npm is pointed at empty config files, so a user-level .npmrc auth token cannot be read through npm.
 */
export function strippedEnv(base = process.env, extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (ALLOW.has(name.toUpperCase()) && !SECRET_NAME.test(name) && typeof value === "string") env[name] = value;
  }
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-npmrc-"));
  const userRc = path.join(emptyDir, "user.npmrc");
  const globalRc = path.join(emptyDir, "global.npmrc");
  fs.writeFileSync(userRc, "");
  fs.writeFileSync(globalRc, "");
  Object.assign(env, {
    CI: "1",
    NODE_ENV: "test",
    npm_config_userconfig: userRc,
    npm_config_globalconfig: globalRc,
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false"
  });
  return Object.assign(env, extra);
}

/** Names of variables in `base` that strippedEnv removed; used by tests and the run report. */
export function droppedNames(base = process.env) {
  const kept = strippedEnv(base);
  return Object.keys(base).filter((name) => !(name in kept));
}
