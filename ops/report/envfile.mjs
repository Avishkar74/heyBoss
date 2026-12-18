// Reads a simple KEY=VALUE file (such as .env.local) into a new env object.
// One KEY=VALUE per line; blank lines and lines starting with # are ignored; one pair of
// surrounding quotes is stripped; no variable expansion and no multi-line values.
// A variable the base env already defines (non-empty) is never overridden. Values are never
// logged and never appear in a thrown error.
import fs from "node:fs";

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
