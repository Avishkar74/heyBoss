// First-run GitHub connection: OAuth device flow (no hosted callback, no client secret), repository
// listing, test command detection, and the two files a connection writes. Every GitHub call goes
// through the fetch passed in. The access token is never put in a message and is written only to the
// git-ignored env file.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strippedEnv } from "../harness/env.mjs";
import { redactText } from "../harness/redact.mjs";
import { run } from "../harness/util.mjs";

export const DEVICE_CODE_URL = "https://github.com/login/device/code";
export const TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEVICE_PAGE_URL = "https://github.com/login/device";
export const API_URL = "https://api.github.com";
export const API_VERSION = "2022-11-28";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const TOKEN_KEY = "NIGHTSHIFT_GITHUB_TOKEN";
export const CLIENT_ID_KEY = "NIGHTSHIFT_GITHUB_CLIENT_ID";
export const MAX_REPOSITORY_PAGES = 20;

const SLOW_DOWN_SECONDS = 5;
const DEFAULT_INTERVAL_SECONDS = 5;
const FULL_NAME = /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/;
const TOKEN_CHARS = /^[\w.-]+$/;
// C0, DEL, C1, the Unicode line and paragraph separators, and the bidi controls.
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

export class GitHubError extends Error {
  constructor(code, message, { status } = {}) {
    super(redactText(message));
    this.name = "GitHubError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

// GitHub's error identifiers are safe to repeat; anything else in a response body is dropped.
const errorCodeOf = (body) => (typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : null);

const isOk = (status) => status >= 200 && status < 300;

async function request(fetch, url, init, label) {
  try {
    return await fetch(url, init);
  } catch {
    // The underlying message is dropped: it may repeat a header or a body.
    throw new GitHubError("network", `${label} failed: network error`);
  }
}

async function jsonOf(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function postForm(fetch, url, form, label) {
  const response = await request(
    fetch,
    url,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    },
    label,
  );
  return { status: response.status, body: await jsonOf(response) };
}

export async function requestDeviceCode({ clientId, scope, fetch }) {
  const { status, body } = await postForm(fetch, DEVICE_CODE_URL, { client_id: clientId, scope }, "GitHub device code request");
  const code = errorCodeOf(body);
  if (!isOk(status) || code !== null) {
    throw new GitHubError(
      code ?? "device_code_failed",
      `GitHub device code request failed with status ${status}${code ? ` (${code})` : ""}; check the client id and that "Enable Device Flow" is ticked`,
      { status },
    );
  }
  if (!body?.device_code || !body.user_code) {
    throw new GitHubError("device_code_failed", "GitHub returned no device code", { status });
  }
  return {
    deviceCode: String(body.device_code),
    userCode: String(body.user_code),
    verificationUri: String(body.verification_uri ?? DEVICE_PAGE_URL),
    expiresIn: Number(body.expires_in) || 900,
    interval: Number(body.interval) || DEFAULT_INTERVAL_SECONDS,
  };
}

const expired = () => new GitHubError("expired_token", "the device code expired before access was approved; run connect again");

export async function pollForToken({ clientId, deviceCode, interval, expiresIn, fetch, sleep, now }) {
  const deadline = now() + expiresIn * 1000;
  let wait = interval > 0 ? interval : DEFAULT_INTERVAL_SECONDS;
  for (;;) {
    // A poll that could only happen after expiry is not made.
    if (now() + wait * 1000 > deadline) throw expired();
    await sleep(wait * 1000);
    if (now() > deadline) throw expired();
    const { status, body } = await postForm(
      fetch,
      TOKEN_URL,
      { client_id: clientId, device_code: deviceCode, grant_type: DEVICE_GRANT },
      "GitHub token request",
    );
    if (isOk(status) && typeof body?.access_token === "string" && body.access_token !== "") return body.access_token;
    const code = errorCodeOf(body);
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      wait += SLOW_DOWN_SECONDS;
      continue;
    }
    if (code === "expired_token") throw expired();
    if (code === "access_denied") throw new GitHubError(code, "access was denied on GitHub; nothing was saved");
    throw new GitHubError(code ?? "token_failed", `GitHub token request failed: ${code ?? `status ${status}`}`, { status });
  }
}

const apiHeaders = (token) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "x-github-api-version": API_VERSION,
  "user-agent": "nightshift",
});

const apiGet = (fetch, url, token, label) => request(fetch, url, { method: "GET", headers: apiHeaders(token) }, label);

export async function validateToken({ token, fetch }) {
  const response = await apiGet(fetch, `${API_URL}/user`, token, "GitHub token check");
  const { status } = response;
  const body = status === 200 ? await jsonOf(response) : null;
  if (status !== 200 || typeof body?.login !== "string" || body.login === "") {
    throw new GitHubError("invalid_token", `GitHub token check failed with HTTP status ${status}`, { status });
  }
  const scopes = String(response.headers?.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
  return { login: body.login, scopes };
}

// The next page from a Link header. Only API URLs are followed, so the token is never sent elsewhere.
function nextPage(response) {
  const link = String(response.headers?.get("link") ?? "");
  for (const part of link.split(",")) {
    const match = /<([^<>]*)>\s*;(.*)/.exec(part);
    if (match && /\brel="next"/.test(match[2])) return match[1].startsWith(`${API_URL}/`) ? match[1] : null;
  }
  return null;
}

const repositoryOf = (entry) => ({
  fullName: entry.full_name,
  private: entry.private === true,
  defaultBranch: String(entry.default_branch ?? ""),
  cloneUrl: String(entry.clone_url ?? ""),
  pushed: entry.pushed_at ?? null,
  canPush: entry.permissions?.push === true,
});

/** Repositories the token can reach, most recently pushed first. `truncated` is set on the array at the page cap. */
export async function listRepositories({ token, fetch }) {
  let url = `${API_URL}/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member`;
  const repositories = [];
  for (let page = 0; url !== null && page < MAX_REPOSITORY_PAGES; page += 1) {
    const response = await apiGet(fetch, url, token, "GitHub repository list");
    const body = response.status === 200 ? await jsonOf(response) : null;
    if (!Array.isArray(body)) {
      throw new GitHubError("list_failed", `GitHub repository list failed with HTTP status ${response.status}`, { status: response.status });
    }
    for (const entry of body) {
      if (typeof entry?.full_name === "string" && FULL_NAME.test(entry.full_name)) repositories.push(repositoryOf(entry));
    }
    url = nextPage(response);
  }
  repositories.truncated = url !== null;
  return repositories;
}

// The body of a contents API request, or null for 404 (which an empty repository also answers).
async function contents({ token, fetch, fullName, ref, file }) {
  const suffix = file ? `/${encodeURIComponent(file)}` : "";
  const url = `${API_URL}/repos/${fullName}/contents${suffix}?ref=${encodeURIComponent(ref)}`;
  const response = await apiGet(fetch, url, token, "GitHub file read");
  if (response.status === 404) return null;
  if (response.status !== 200) {
    throw new GitHubError("contents_failed", `GitHub file read failed with HTTP status ${response.status}`, { status: response.status });
  }
  return jsonOf(response);
}

function hasNpmTest(file) {
  try {
    const manifest = JSON.parse(Buffer.from(String(file?.content ?? ""), "base64").toString("utf8").replace(/^\uFEFF/, ""));
    const script = manifest?.scripts?.test;
    return typeof script === "string" && script.trim() !== "" && !script.includes("no test specified");
  } catch {
    return false;
  }
}

const TEST_FILES = [
  ["pyproject.toml", "python -m pytest"],
  ["pytest.ini", "python -m pytest"],
  ["setup.cfg", "python -m pytest"],
  ["tox.ini", "python -m pytest"],
  ["go.mod", "go test ./..."],
  ["Cargo.toml", "cargo test"],
];

// The entries at the repository root, with the target to read further files from.
async function readRoot({ token, fullName, defaultBranch, fetch }) {
  if (!FULL_NAME.test(fullName)) throw new GitHubError("bad_repository", "not a repository name of the form owner/name");
  const target = { token, fetch, fullName, ref: defaultBranch };
  const root = await contents(target);
  const entries = (Array.isArray(root) ? root : []).filter((e) => typeof e?.name === "string" && e.name !== "");
  return { target, entries, files: new Set(entries.filter((e) => e.type === "file").map((e) => e.name)) };
}

const TEST_LOCATIONS = new Set(["test", "tests", "__tests__", "spec", "e2e"]);
const MANIFESTS = new Set(["package.json", "package-lock.json", "pyproject.toml", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock"]);
const isRequirements = (name) => name.startsWith("requirements") && name.endsWith(".txt");

// The protected-path patterns for one root entry that holds tests; none for any other entry.
function testPatterns({ name, type }) {
  if (type === "file" && name.endsWith("_test.go")) return [name];
  if (!TEST_LOCATIONS.has(name.toLowerCase())) return [];
  if (type === "dir") return [`${name}/`];
  // A symlink or submodule may stand for a directory, so both forms are protected.
  return type === "file" ? [name] : [name, `${name}/`];
}

/**
 * What the repository root says about installing and guarding the project. Only package-lock.json yields an
 * install command: for other ecosystems installing runs build scripts, so nothing is guessed.
 */
export async function detectProject({ token, fullName, defaultBranch, fetch }) {
  const { entries, files } = await readRoot({ token, fullName, defaultBranch, fetch });
  return {
    install: files.has("package-lock.json") ? { command: "npm ci --ignore-scripts", source: "package-lock.json" } : null,
    testLocations: entries.flatMap(testPatterns),
    manifests: [...files].filter((name) => MANIFESTS.has(name) || isRequirements(name)),
  };
}

/** { command, source } judged from the files at the repository root, or null. Nothing is cloned or run. */
export async function detectTestCommand({ token, fullName, defaultBranch, fetch }) {
  const { target, files } = await readRoot({ token, fullName, defaultBranch, fetch });
  if (files.has("package.json") && hasNpmTest(await contents({ ...target, file: "package.json" }))) {
    return { command: "npm test", source: "package.json" };
  }
  const found = TEST_FILES.find(([name]) => files.has(name));
  return found ? { command: found[1], source: found[0] } : null;
}

/**
 * Splits a test command into { cmd, args } for a spawn without a shell. Quotes group words; shell
 * operators are refused, because without a shell the part after them would silently not run.
 */
export function parseTestCommand(text, label = "the test command") {
  const words = [];
  let word = null;
  let quote = null;
  for (const char of String(text ?? "")) {
    if (char === "\n" || char === "\r") throw new GitHubError("bad_command", `${label} must be a single line`);
    if (quote !== null) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === " " || char === "\t") {
      if (word !== null) words.push(word);
      word = null;
    } else if ("&|;<>".includes(char)) {
      throw new GitHubError("bad_command", `${label} runs without a shell: & | ; < > are not supported (put them in a script)`);
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote !== null) throw new GitHubError("bad_command", `${label} has an unclosed quote`);
  if (word !== null) words.push(word);
  if (words.length === 0 || words[0] === "") throw new GitHubError("bad_command", `${label} is empty`);
  const [cmd, ...args] = words;
  return { cmd, args };
}

const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);
const REMOTE_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:", "git+ssh:"]);
const SCP_REMOTE = /^(?:[^@/\s]+@)?([^@:/\s]+):(.*)$/;

// { host, path } of a remote URL, without any user name or password; null when it is not a network URL.
function remoteParts(url) {
  const text = String(url ?? "").trim();
  let host;
  let pathname;
  if (text.includes("://")) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    if (!REMOTE_PROTOCOLS.has(parsed.protocol)) return null;
    host = parsed.hostname;
    pathname = parsed.pathname;
  } else {
    const scp = SCP_REMOTE.exec(text);
    if (!scp) return null;
    [, host, pathname] = scp;
  }
  let start = 0;
  let end = pathname.length;
  while (start < end && pathname[start] === "/") start += 1;
  while (end > start && pathname[end - 1] === "/") end -= 1;
  return { host: host.toLowerCase(), path: pathname.slice(start, end) };
}

/** owner/name of a github.com remote URL (https or ssh form, ".git" removed), or null. */
export function githubNameOf(url) {
  const parts = remoteParts(url);
  if (!parts || !GITHUB_HOSTS.has(parts.host)) return null;
  const name = parts.path.toLowerCase().endsWith(".git") ? parts.path.slice(0, -4) : parts.path;
  return FULL_NAME.test(name) ? name : null;
}

export const sameRepository = (url, fullName) => {
  const name = githubNameOf(url);
  return name !== null && name.toLowerCase() === String(fullName ?? "").toLowerCase();
};

/** An origin URL as it may appear in a message: never the URL itself, which may hold a credential. */
export function describeOrigin(url) {
  if (url === null) return "no origin remote";
  const name = githubNameOf(url);
  if (name !== null) return name;
  const parts = remoteParts(url);
  return parts ? `${parts.host}/${parts.path}` : "a local or unrecognised remote";
}

// The environment of the git children of `connect github`: no token the operator exported reaches them.
// Built once, because strippedEnv makes temp directories.
let connectEnv;
const connectChildEnv = () => (connectEnv ??= strippedEnv());

/** The origin URL of the git work tree at dir, or null. */
export async function originOf(dir, exec = run, env) {
  const result = await exec("git", ["remote", "get-url", "origin"], { cwd: dir, env });
  return result.code === 0 ? result.stdout.trim() : null;
}

/** The top of the user's clone at localPath, after checking that its origin is the repository fullName. */
export async function verifyLocalClone({ localPath, fullName, exec = run }) {
  const dir = path.resolve(localPath);
  const env = connectChildEnv();
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir, env });
  if (top.code !== 0 || top.stdout.trim() === "") throw new GitHubError("not_a_work_tree", `${dir} is not a git work tree`);
  const root = path.resolve(top.stdout.trim());
  const origin = await originOf(root, exec, env);
  if (!sameRepository(origin, fullName)) {
    throw new GitHubError(
      "origin_mismatch",
      `${root} is not a clone of the chosen repository: its origin is ${describeOrigin(origin)}, the chosen repository is ${fullName}`,
    );
  }
  return root;
}

const PATH_GLOBS = /[*?[\]{}!]/;

/**
 * The protected-path patterns for one --protect value. A pattern ending in "/" covers a directory and any
 * other names one file, so a value without the slash yields both.
 */
export function protectPatterns(value) {
  const text = String(value ?? "").trim().replaceAll("\\", "/");
  const bad = (why) => new GitHubError("bad_path", `"${value}" ${why}`);
  if (text.startsWith("/") || /^[A-Za-z]:/.test(text)) throw bad("is absolute; give a path relative to the repository root");
  const segments = text.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) throw bad('must not contain ".."');
  if (segments.length === 0) throw bad("does not name a file or directory");
  if (PATH_GLOBS.test(text)) throw bad("has wildcard characters, which are not supported");
  const clean = segments.join("/");
  return text.endsWith("/") ? [`${clean}/`] : [clean, `${clean}/`];
}

/** True when git confirms the file is ignored (a tracked file is not). */
export async function gitIgnores(file, exec = run) {
  const result = await exec("git", ["check-ignore", "-q", "--", path.basename(file)], { cwd: path.dirname(file), env: connectChildEnv() });
  return result.code === 0;
}

export function notIgnoredError(file) {
  return new GitHubError(
    "not_ignored",
    `refusing to write the token: git does not confirm that ${file} is ignored. Add ${path.basename(file)} to .gitignore, then run connect again`,
  );
}

// Written beside the target and renamed over it, so a reader never sees half a file.
function writeAtomic(file, data, { mode, temp }) {
  try {
    fs.writeFileSync(temp, data, { flag: "wx", mode });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const TOKEN_LINE = new RegExp(`^((?:\\xEF\\xBB\\xBF)?)[ \\t]*${TOKEN_KEY}[ \\t]*=`);

// latin1 maps every byte to one character and back, so untouched lines keep their exact bytes.
function withTokenLine(text, token) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let replaced = false;
  const lines = [];
  for (const line of text.split(/(?<=\n)/)) {
    const match = TOKEN_LINE.exec(line);
    if (!match) {
      lines.push(line);
    } else if (!replaced) {
      replaced = true;
      lines.push(`${match[1]}${TOKEN_KEY}=${token}${/\r?\n$/.exec(line)?.[0] ?? ""}`);
    }
    // A second line of the same name would win on reading, so it is dropped.
  }
  let out = lines.join("");
  if (!replaced) {
    if (out !== "" && !out.endsWith("\n")) out += eol;
    out += `${TOKEN_KEY}=${token}${eol}`;
  }
  return out;
}

export async function saveToken({ envFile, token, isIgnored = gitIgnores }) {
  if (typeof token !== "string" || !TOKEN_CHARS.test(token)) {
    throw new GitHubError("invalid_token", "the token has unexpected characters; nothing was written");
  }
  if (!(await isIgnored(envFile))) throw notIgnoredError(envFile);
  let text = "";
  try {
    text = fs.readFileSync(envFile, "latin1");
  } catch (error) {
    if (error?.code !== "ENOENT") throw new GitHubError("read_failed", `could not read ${envFile}: ${error?.code ?? "read error"}`);
  }
  // Matches the usual ".env.*.local" ignore rule, in case the process dies before the rename.
  const temp = path.join(path.dirname(envFile), `.env.tmp-${crypto.randomBytes(6).toString("hex")}.local`);
  try {
    writeAtomic(envFile, Buffer.from(withTokenLine(text, token), "latin1"), { mode: 0o600, temp });
  } catch (error) {
    throw new GitHubError("write_failed", `could not write ${envFile}: ${error?.code ?? "write error"}`);
  }
}

export const connectionFileFor = (repoDir) => path.join(repoDir, ".nightshift", "connection.json");

// Only the named fields are written, so nothing else (a token, above all) can reach the file.
export function saveConnection({ file, login, repo, connectedAt, ...settings }) {
  const { fullName, defaultBranch, private: isPrivate, cloneUrl } = repo;
  const { localPath, testCommand, testCommandSource, installCommand, installCommandSource, protectedPaths, neverExemptPaths } = settings;
  const connection = {
    github: {
      login,
      repo: { fullName, defaultBranch, private: isPrivate, cloneUrl },
      localPath,
      testCommand,
      testCommandSource,
      installCommand,
      installCommandSource,
      protectedPaths,
      neverExemptPaths,
      connectedAt,
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(connection, null, 2)}\n`, { mode: 0o600, temp: `${file}.${crypto.randomBytes(6).toString("hex")}.tmp` });
  return connection;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value !== "";

function isProtectable(entry) {
  if (!isText(entry)) return false;
  try {
    protectPatterns(entry);
    return true;
  } catch {
    return false;
  }
}

/**
 * The "github" value of a connection file, checked against what saveConnection writes. Nothing is coerced
 * or dropped: a wrong field throws, naming the field and never its content.
 */
export function validateConnection(github) {
  const check = (ok, field) => {
    if (!ok) throw new GitHubError("bad_connection", `invalid field in the connection file: ${field}; run connect github again`);
  };
  check(isPlainObject(github), "github");
  check(isPlainObject(github.repo) && isText(github.repo.fullName) && FULL_NAME.test(github.repo.fullName), "github.repo.fullName");
  const { localPath } = github;
  check(localPath === undefined || localPath === null || (isText(localPath) && !UNPRINTABLE.test(localPath)), "github.localPath");
  for (const key of ["testCommand", "installCommand"]) check(github[key] === null || isText(github[key]), `github.${key}`);
  for (const key of ["protectedPaths", "neverExemptPaths"]) {
    check(Array.isArray(github[key]) && github[key].every(isProtectable), `github.${key}`);
  }
  return github;
}

/** The parsed content of a connection file's text. A malformed one throws. */
export function parseConnection(text, file) {
  try {
    const parsed = JSON.parse(text);
    if (parsed?.github && typeof parsed.github === "object") return parsed;
  } catch {
    // reported below, without the file's content
  }
  throw new GitHubError("bad_connection", `${file} is not a connection file; delete it or run connect github again`);
}

/** The connection file's content, or null when there is none. An unreadable or malformed file throws. */
export function readConnection(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new GitHubError("read_failed", `could not read ${file}: ${error?.code ?? "read error"}`);
  }
  return parseConnection(text, file);
}
