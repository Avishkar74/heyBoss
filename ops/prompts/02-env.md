Create the file ops/harness/env.mjs. Touch no other file.
Node 24 ES module. It may import ./util.mjs only if needed.
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/env.mjs

Purpose: build the environment for any child process that runs code from the repository being maintained, so no secret reaches it.

Exports:
- strippedEnv(base = process.env, extra = {}): returns a NEW plain object.
  - Pass through ONLY names on an allow-list (compare case-insensitively): PATH, PATHEXT, SYSTEMROOT, WINDIR, COMSPEC, TEMP, TMP, OS, NUMBER_OF_PROCESSORS, PROCESSOR_ARCHITECTURE, LOCALAPPDATA, APPDATA, USERPROFILE, HOMEDRIVE, HOMEPATH, PROGRAMFILES, PROGRAMFILES(X86), PROGRAMDATA, SYSTEMDRIVE, LANG, TERM. Everything else is dropped.
  - Even an allowed name is dropped when it matches /(token|secret|passw|credential|api[_-]?key|private|session|auth)/i. Only string values are kept.
  - Create a fresh temp directory (os.tmpdir(), prefix "nightshift-npmrc-") containing two DIFFERENT empty files, user.npmrc and global.npmrc (npm refuses a single file loaded as both).
  - Then set: CI="1", NODE_ENV="test", npm_config_userconfig and npm_config_globalconfig to those two files, npm_config_ignore_scripts="true", npm_config_audit="false", npm_config_fund="false", npm_config_update_notifier="false".
  - Finally apply `extra` on top (not filtered) and return.
- droppedNames(base = process.env): the names present in base that strippedEnv(base) did not keep.
