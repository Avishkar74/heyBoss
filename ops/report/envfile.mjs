// Reads a simple KEY=VALUE file (such as .env.local) into a new env object.
// One KEY=VALUE per line; blank lines and lines starting with # are ignored; one pair of
// surrounding quotes is stripped; no variable expansion and no multi-line values.
// A variable the base env already defines (non-empty) is never overridden. Values are never
// logged and never appear in a thrown error.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SECRET_NAMES } from "./notify.mjs";

const KEY = /^[A-Za-z_]\w*$/;

const isSet = (value) => typeof value === "string" && value.trim() !== "";

export function parseEnvText(text) {
  const values = {};
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!KEY.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

// The only names saveSecret writes.
export const SAVABLE_SECRETS = Object.freeze([...SECRET_NAMES, "NIGHTSHIFT_GITHUB_TOKEN"]);
export const MAX_SECRET_LENGTH = 512;

// None of the saved secrets holds a space, "=" or these; each would change how the line is read back.
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\s"'#=]/u;

/** True when the value can be written to one line of an env file and read back unchanged. */
export const isSavableValue = (value) =>
  typeof value === "string" && value !== "" && value.length <= MAX_SECRET_LENGTH && !UNSAFE.test(value);

/** A refusal or failure of saveSecret. The message never holds the value. */
export class SecretWriteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SecretWriteError";
    this.code = code;
  }
}

// latin1 maps every byte to one character and back, so untouched lines keep their exact bytes.
function withLine(text, name, value) {
  const own = new RegExp(`^((?:\\xEF\\xBB\\xBF)?)[ \\t]*${name}[ \\t]*=`);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let replaced = false;
  const lines = [];
  for (const line of text.split(/(?<=\n)/)) {
    const match = own.exec(line);
    if (!match) {
      lines.push(line);
    } else if (!replaced) {
      replaced = true;
      lines.push(`${match[1]}${name}=${value}${/\r?\n$/.exec(line)?.[0] ?? ""}`);
    }
    // A second line of the same name would win on reading, so it is dropped.
  }
  let out = lines.join("");
  if (!replaced) {
    if (out !== "" && !out.endsWith("\n")) out += eol;
    out += `${name}=${value}${eol}`;
  }
  return out;
}

/** Writes beside the target and renames over it, so a reader never sees half a file. */
export function writeFileAtomic(file, data, { mode, temp, fs: io = fs }) {
  try {
    io.writeFileSync(temp, data, { flag: "wx", mode });
    io.renameSync(temp, file);
  } finally {
    io.rmSync(temp, { force: true });
  }
}

// Matches the usual ".env.*.local" ignore rule, in case the process dies before the rename.
export const envTempFile = (envFile) => path.join(path.dirname(envFile), `.env.tmp-${crypto.randomBytes(6).toString("hex")}.local`);

const defaultNotIgnored = (file) =>
  new SecretWriteError("not_ignored", `refusing to write the token: git does not confirm that ${file} is ignored`);

/**
 * Sets one secret line of a git-ignored env file and keeps every other byte. `isIgnored` answers whether git
 * ignores the file; without it nothing is written. `notIgnored` builds the refusal.
 */
export async function saveSecret({ envFile, name, value, isIgnored, notIgnored = defaultNotIgnored, fs: io = fs }) {
  if (!SAVABLE_SECRETS.includes(name)) throw new SecretWriteError("unknown_name", "not a known secret name; nothing was written");
  if (!isSavableValue(value)) {
    throw new SecretWriteError("invalid_value", `the value for ${name} cannot be saved; nothing was written`);
  }
  if (typeof isIgnored !== "function" || !(await isIgnored(envFile))) throw notIgnored(envFile);
  let text = "";
  try {
    text = io.readFileSync(envFile, "latin1");
  } catch (error) {
    if (error?.code !== "ENOENT") throw new SecretWriteError("read_failed", `could not read ${envFile}: ${error?.code ?? "read error"}`);
  }
  try {
    writeFileAtomic(envFile, Buffer.from(withLine(text, name, value), "latin1"), { mode: 0o600, temp: envTempFile(envFile), fs: io });
  } catch (error) {
    throw new SecretWriteError("write_failed", `could not write ${envFile}: ${error?.code ?? "write error"}`);
  }
}

export function loadEnvFile(file, baseEnv = process.env) {
  const env = { ...baseEnv };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return env;
    // Only the path and the error code: the file's contents never reach a message.
    throw new Error(`could not read env file ${file}: ${error?.code ?? "read error"}`);
  }
  for (const [key, value] of Object.entries(parseEnvText(text))) {
    // An empty value counts as unset, so it neither fills nor shadows anything.
    if (!isSet(value)) continue;
    if (isSet(baseEnv?.[key])) continue;
    env[key] = value;
  }
  return env;
}
