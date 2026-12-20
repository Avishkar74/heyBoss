// Removes secret values from anything the harness writes: logs, run state, attestations and reports.
// A leaked token in a public repo is worse than no integration at all, so these functions never throw
// and never put a secret into an error message.

// The same name pattern env.mjs uses to keep credentials out of child processes.
export const SECRET_NAME = /(token|secret|passw|credential|api[_-]?key|private|session|auth)/i;

const KNOWN_NAMES = [
  "NIGHTSHIFT_TELEGRAM_TOKEN",
  "NIGHTSHIFT_DISCORD_TOKEN",
  "NIGHTSHIFT_SLACK_TOKEN",
  "NIGHTSHIFT_GOOGLE_CLIENT_SECRET",
  "SONAR_TOKEN",
  "GITHUB_TOKEN",
];

// Shorter values are too short to be a secret and would mangle ordinary text.
const MIN_SECRET_LENGTH = 8;
const TOKEN_SHAPE = "[redacted:token-shape]";
const UNREDACTABLE = "[unredactable]";

// Credentials recognised by their shape, whether or not any variable holds them.
const SHAPES = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token
  /(?<=bot)\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, // Telegram bot token inside an API URL (.../bot<token>/...)
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, // GitHub
  /\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}\b/g, // Discord
];
// The value of a "Bearer <token>" or "Bot <token>" authorization header; it must contain a digit,
// so ordinary prose after the word "Bot" is left alone.
const AUTH_HEADER = /\b([Bb]earer|Bot)(\s+)(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{16,}=*/g;

/** { name, value } for every environment variable holding a secret, longest value first. */
export function secretValues(env = process.env) {
  const found = [];
  try {
    const source = env ?? {};
    for (const name of Object.keys(source)) {
      if (!SECRET_NAME.test(name) && !KNOWN_NAMES.includes(name)) continue;
      const value = source[name];
      if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) continue;
      found.push({ name, value });
    }
  } catch {
    // An unreadable environment contributes no values; shape matching still applies.
  }
  return found.sort((a, b) => b.value.length - a.value.length);
}

// The forms a value takes when written raw, URL-encoded or inside a JSON string.
function formsOf(value) {
  const forms = new Set([value]);
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // a lone surrogate cannot be URL-encoded
  }
  forms.add(JSON.stringify(value).slice(1, -1));
  return [...forms];
}

function buildRules(options) {
  const { env = process.env, extra = [] } = options ?? {};
  const rules = [];
  for (const { name, value } of secretValues(env)) {
    // A value that kept its .env quotes is used without them, so the bare form is redacted too.
    const bare = /^(["'])(.*)\1$/s.exec(value.trim())?.[2].trim() ?? "";
    const values = bare.length < MIN_SECRET_LENGTH ? [value] : [value, bare];
    for (const find of values.flatMap(formsOf)) rules.push({ find, label: `[redacted:${name}]` });
  }
  for (const value of Array.isArray(extra) ? extra : []) {
    if (typeof value !== "string" || value === "") continue;
    for (const find of formsOf(value)) rules.push({ find, label: "[redacted]" });
  }
  // Longest first, so a secret that contains another is replaced whole.
  return rules.sort((a, b) => b.find.length - a.find.length);
}

function applyRules(text, rules) {
  let out = text;
  for (const { find, label } of rules) {
    if (out.includes(find)) out = out.split(find).join(label);
  }
  for (const shape of SHAPES) out = out.replace(shape, TOKEN_SHAPE);
  return out.replace(AUTH_HEADER, (_match, scheme, space) => `${scheme}${space}${TOKEN_SHAPE}`);
}

/** The text with every secret value (raw, URL-encoded, JSON-escaped) and token-shaped string replaced. */
export function redactText(text, options = {}) {
  try {
    return applyRules(typeof text === "string" ? text : String(text), buildRules(options));
  } catch {
    return UNREDACTABLE;
  }
}

function read(object, key) {
  try {
    return { ok: true, value: object[key] };
  } catch {
    return { ok: false };
  }
}

function walk(value, key, secretKey, rules, ancestors) {
  try {
    if (typeof value === "string") {
      // "not recorded" says a count is absent (model_usage has a "tokens" key); it is never a secret.
      return secretKey && value !== "not recorded" ? `[redacted:${secretKey}]` : applyRules(value, rules);
    }
    if (value === null || typeof value !== "object") return value;
    if (typeof value.toJSON === "function") {
      const json = value.toJSON(key ?? "");
      if (json !== value) return walk(json, key, secretKey, rules, ancestors);
    }
    if (ancestors.has(value)) return "[circular]";
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const out = [];
        for (let i = 0; i < value.length; i += 1) {
          const item = read(value, i);
          // Strings listed directly under a secret-named key are secrets too.
          out.push(item.ok ? walk(item.value, String(i), secretKey, rules, ancestors) : UNREDACTABLE);
        }
        return out;
      }
      const out = {};
      for (const name of Object.keys(value)) {
        const item = read(value, name);
        const copy = item.ok ? walk(item.value, name, SECRET_NAME.test(name) ? name : null, rules, ancestors) : UNREDACTABLE;
        // defineProperty, so a key such as "__proto__" stays an ordinary key.
        Object.defineProperty(out, name, { value: copy, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  } catch {
    return UNREDACTABLE;
  }
}

/** A redacted deep copy of a JSON-compatible value; string values under secret-named keys are replaced whole. */
export function redactDeep(value, options = {}) {
  let rules = [];
  try {
    rules = buildRules(options);
  } catch {
    // shape matching still applies
  }
  return walk(value, undefined, null, rules, new Set());
}
