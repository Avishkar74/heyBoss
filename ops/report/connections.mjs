// Per-user connection store for the morning report's sources. Each user connects their own
// accounts; records are keyed by userId, then provider. The store file lives outside the repo
// (default ~/.nightshift/connections.json) and is the only place a refresh or access token is
// ever written. No error, log line or list()/users() result carries a token.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROVIDERS = Object.freeze(["google", "slack", "discord"]);
export const CONNECTIONS_FILE_ENV = "NIGHTSHIFT_CONNECTIONS_FILE";
export const USER_ID_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;
const STORE_VERSION = 1;

export function defaultConnectionsFile(env = process.env) {
  const fromEnv = env?.[CONNECTIONS_FILE_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), ".nightshift", "connections.json");
}

export function isValidUserId(userId) {
  return typeof userId === "string" && USER_ID_PATTERN.test(userId);
}

// The thrown messages name the rule, never the rejected value.
export function assertUserId(userId) {
  if (!isValidUserId(userId)) throw new TypeError("invalid userId: expected 1-128 characters of A-Z a-z 0-9 . _ @ -");
  return userId;
}

export function assertProvider(provider) {
  if (!PROVIDERS.includes(provider)) throw new TypeError(`unknown provider: expected one of ${PROVIDERS.join(", ")}`);
  return provider;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function emptyData() {
  return { version: STORE_VERSION, users: {} };
}

// Reads the store. A missing file is an empty store; a file that cannot be read or parsed is an
// empty store marked corrupt. The parse error's text is dropped: V8 quotes file content in it.
function readStore(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { data: emptyData(), corrupt: false, exists: false };
    return { data: emptyData(), corrupt: true, exists: true, reason: `unreadable (${error?.code ?? "error"})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { data: emptyData(), corrupt: true, exists: true, reason: "not valid JSON" };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.users)) {
    return { data: emptyData(), corrupt: true, exists: true, reason: "unexpected shape" };
  }
  const users = {};
  for (const [userId, providers] of Object.entries(parsed.users)) {
    if (!isValidUserId(userId) || !isPlainObject(providers)) continue;
    const kept = {};
    for (const [provider, record] of Object.entries(providers)) {
      if (PROVIDERS.includes(provider) && isPlainObject(record)) kept[provider] = record;
    }
    users[userId] = kept;
  }
  return { data: { version: STORE_VERSION, users }, corrupt: false, exists: true };
}

function chmodQuiet(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch {
    // Not every platform or filesystem supports POSIX modes.
  }
}

// Writes the whole store to a temp file beside it (mode 0o600), flushes, then renames over it.
function writeStore(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    try {
      fs.fsyncSync(fd);
    } catch {
      // fsync can be unsupported (some Windows filesystems); the rename still replaces atomically.
    }
    fs.closeSync(fd);
    fd = null;
    chmodQuiet(temp, 0o600);
    fs.renameSync(temp, file);
    chmodQuiet(file, 0o600);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
    fs.rmSync(temp, { force: true });
    throw new Error(`could not write connection store ${file}: ${error?.code ?? "write failed"}`);
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function createConnectionStore({ file, env = process.env, now = () => Date.now() } = {}) {
  const target = path.resolve(file ?? defaultConnectionsFile(env));

  // Moves a file that failed to parse aside, so no write ever replaces it.
  function quarantine(state) {
    const stamp = new Date(Number(now())).toISOString().replace(/[:.]/g, "-");
    const aside = `${target}.corrupt-${stamp}`;
    try {
      fs.renameSync(target, aside);
    } catch (error) {
      throw new Error(`connection store ${target} is ${state.reason} and could not be moved aside: ${error?.code ?? "rename failed"}`);
    }
    chmodQuiet(aside, 0o600);
    return aside;
  }

  return {
    file: target,

    // Why the file cannot be used, or null. Reads only: nothing is moved aside.
    problem() {
      const state = readStore(target);
      return state.corrupt ? state.reason : null;
    },

    put(userId, provider, record) {
      assertUserId(userId);
      assertProvider(provider);
      if (!isPlainObject(record)) throw new TypeError("a connection record must be an object");
      const state = readStore(target);
      if (state.corrupt) {
        const aside = quarantine(state);
        throw new Error(`connection store was ${state.reason}; moved it to ${aside} and wrote nothing. Connect again.`);
      }
      const { data } = state;
      const existing = Object.hasOwn(data.users, userId) ? data.users[userId] : {};
      data.users[userId] = { ...existing, [provider]: { ...clone(record), updatedAt: new Date(Number(now())).toISOString() } };
      writeStore(target, data);
    },

    get(userId, provider) {
      if (!isValidUserId(userId) || !PROVIDERS.includes(provider)) return null;
      const { data } = readStore(target);
      if (!Object.hasOwn(data.users, userId)) return null;
      const providers = data.users[userId];
      return Object.hasOwn(providers, provider) ? clone(providers[provider]) : null;
    },

    delete(userId, provider) {
      assertUserId(userId);
      assertProvider(provider);
      const state = readStore(target);
      // A corrupt store has nothing to delete, and is left untouched.
      if (state.corrupt) return false;
      const { data } = state;
      if (!Object.hasOwn(data.users, userId) || !Object.hasOwn(data.users[userId], provider)) return false;
      delete data.users[userId][provider];
      if (Object.keys(data.users[userId]).length === 0) delete data.users[userId];
      writeStore(target, data);
      return true;
    },

    // Provider names only, never a record.
    list(userId) {
      if (!isValidUserId(userId)) return [];
      const { data } = readStore(target);
      if (!Object.hasOwn(data.users, userId)) return [];
      return PROVIDERS.filter((provider) => Object.hasOwn(data.users[userId], provider));
    },

    users() {
      const { data } = readStore(target);
      return Object.keys(data.users).filter((userId) => Object.keys(data.users[userId]).length > 0).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
  };
}
