// GitHub connection. No test reaches the network or needs git: fetch is a fake GitHub, time is a fake
// clock, the ignore check is injected, and every token is generated here at run time.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyDefaults, connectCommand, connectionDefaults, repoDirFor, testCommandFor } from "../cli.mjs";
import {
  DEVICE_CODE_URL,
  TOKEN_URL,
  connectionFileFor,
  detectProject,
  detectTestCommand,
  githubNameOf,
  listRepositories,
  parseTestCommand,
  pollForToken,
  requestDeviceCode,
  saveToken,
  validateToken,
} from "../connect/github.mjs";

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-connect-"));
  temps.push(dir);
  return dir;
}

const random = (n = 18) => crypto.randomBytes(n).toString("hex");
const newToken = () => "gh" + "o_" + random();
const newClientId = () => "Ov" + "23li" + random(8);
const ignored = async () => true;

function reply(status, body, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), json: async () => body };
}

function clock() {
  let time = Date.parse("2026-01-01T00:00:00.000Z");
  const sleeps = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  };
}

const file = (text) => ({ type: "file", content: Buffer.from(text).toString("base64") });
const npmManifest = JSON.stringify({ scripts: { test: "node --test" } });

// A fake GitHub for one user. `polls` are the token endpoint's answers before it grants the token.
function fakeGitHub({ login, repos, files = { "package.json": npmManifest }, dirs = [], polls = [], token = newToken(), pageSize = 100 }) {
  const calls = [];
  const deviceCode = "dc-" + random();
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === DEVICE_CODE_URL) {
      return reply(200, { device_code: deviceCode, user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    }
    if (url === TOKEN_URL) {
      const error = polls.shift();
      return reply(200, error ? { error } : { access_token: token });
    }
    if (init.headers.authorization !== `Bearer ${token}`) return reply(401, { message: "Bad credentials" });
    const parsed = new URL(url);
    if (parsed.pathname === "/user") return reply(200, { login }, { "x-oauth-scopes": "repo, read:org" });
    if (parsed.pathname === "/user/repos") {
      const page = Number(parsed.searchParams.get("page") ?? 1);
      const body = repos.slice((page - 1) * pageSize, page * pageSize).map((fullName) => ({
        full_name: fullName,
        private: true,
        default_branch: "trunk",
        clone_url: `https://github.com/${fullName}.git`,
        pushed_at: "2026-01-01T00:00:00Z",
        permissions: { push: true },
      }));
      const next = page * pageSize < repos.length;
      return reply(200, body, next ? { link: `<https://api.github.com/user/repos?page=${page + 1}>; rel="next"` } : {});
    }
    const name = /\/contents\/?(.*)$/.exec(parsed.pathname)?.[1];
    if (name === "") {
      return reply(200, [...Object.keys(files).map((n) => ({ type: "file", name: n })), ...dirs.map((n) => ({ type: "dir", name: n }))]);
    }
    return Object.hasOwn(files, name) ? reply(200, file(files[name])) : reply(404, {});
  };
  return { fetch, calls, token, deviceCode };
}

// A fake git for a clone at `dir` whose origin is `origin` (null: no origin). Every call is recorded.
function fakeGit({ dir, origin }) {
  const calls = [];
  const exec = async (cmd, args, options = {}) => {
    calls.push({ cmd, args, options });
    if (args[0] === "rev-parse") return { code: 0, stdout: `${dir ?? options.cwd}\n`, stderr: "" };
    return origin === null ? { code: 2, stdout: "", stderr: "no such remote" } : { code: 0, stdout: `${origin}\n`, stderr: "" };
  };
  return { exec, calls };
}

// Runs connectCommand against a fake GitHub and captures everything it says. Unless told otherwise, the
// user has a clone of whichever repository is chosen: the fake git's origin follows --repo.
async function connect(github, { flags = {}, env, repo = tempDir(), answers = [], interactive = false, isIgnored = ignored, git, local = tempDir() } = {}) {
  if (local !== null) flags = { local, ...flags };
  const chosen = flags.repo;
  const exec = git?.exec ?? fakeGit({ origin: `https://github.com/${chosen ?? "org/beta-two"}.git` }).exec;
  const out = [];
  const questions = [];
  const time = clock();
  const code = await connectCommand(
    { target: "github", flags, repo },
    {
      env: env ?? { NIGHTSHIFT_GITHUB_CLIENT_ID: newClientId() },
      fetch: github.fetch,
      sleep: time.sleep,
      now: time.now,
      write: (line) => out.push(line),
      writeError: (line) => out.push(line),
      prompt: async (question) => {
        questions.push(question);
        assert.ok(answers.length > 0, `unexpected question: ${question}`);
        return answers.shift();
      },
      interactive,
      isIgnored,
      exec,
    },
  );
  const connectionFile = connectionFileFor(repo);
  const envFile = path.join(repo, ".env.local");
  return {
    code,
    repo,
    envFile,
    out: out.join("\n"),
    questions,
    connection: fs.existsSync(connectionFile) ? JSON.parse(fs.readFileSync(connectionFile, "utf8")) : null,
    connectionText: fs.existsSync(connectionFile) ? fs.readFileSync(connectionFile, "utf8") : "",
    envText: fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : null,
  };
}

test("the device code request sends the client id and scope and asks for JSON", async () => {
  const github = fakeGitHub({ login: "u", repos: [] });
  const clientId = newClientId();
  const device = await requestDeviceCode({ clientId, scope: "repo", fetch: github.fetch });
  const [{ url, init }] = github.calls;
  assert.equal(url, DEVICE_CODE_URL);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.accept, "application/json");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), { client_id: clientId, scope: "repo" });
  assert.deepEqual(device, {
    deviceCode: github.deviceCode,
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
    expiresIn: 900,
    interval: 5,
  });
});

const poll = (github, time, extra = {}) =>
  pollForToken({ clientId: "c", deviceCode: "d", interval: 5, expiresIn: 900, fetch: github.fetch, sleep: time.sleep, now: time.now, ...extra });

test("polling waits through pending and adds 5 seconds on slow_down", async () => {
  const github = fakeGitHub({ login: "u", repos: [], polls: ["authorization_pending", "slow_down", "authorization_pending"] });
  const time = clock();
  assert.equal(await poll(github, time), github.token);
  assert.deepEqual(time.sleeps, [5000, 5000, 10000, 10000]);
  const form = Object.fromEntries(new URLSearchParams(github.calls[0].init.body));
  assert.deepEqual(form, { client_id: "c", device_code: "d", grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
});

test("polling stops on expired_token, access_denied and unknown errors", async () => {
  for (const [error, message] of [
    ["expired_token", /device code expired/],
    ["access_denied", /access was denied/],
    ["incorrect_client_credentials", /GitHub token request failed: incorrect_client_credentials$/],
  ]) {
    const github = fakeGitHub({ login: "u", repos: [], polls: [error] });
    await assert.rejects(poll(github, clock()), message);
    assert.equal(github.calls.length, 1, error);
  }
});

test("polling never goes past expiresIn", async () => {
  const github = fakeGitHub({ login: "u", repos: [], polls: Array(100).fill("authorization_pending") });
  const time = clock();
  await assert.rejects(poll(github, time, { expiresIn: 12 }), /device code expired/);
  assert.deepEqual(time.sleeps, [5000, 5000]);
  assert.equal(github.calls.length, 2);
});

test("validateToken returns the login and scopes, and names only the status on failure", async () => {
  const github = fakeGitHub({ login: "someone", repos: [] });
  assert.deepEqual(await validateToken({ token: github.token, fetch: github.fetch }), { login: "someone", scopes: ["repo", "read:org"] });
  assert.equal(github.calls[0].init.headers["x-github-api-version"], "2022-11-28");
  await assert.rejects(validateToken({ token: newToken(), fetch: github.fetch }), /^GitHubError: GitHub token check failed with HTTP status 401$/);
  await assert.rejects(validateToken({ token: "t", fetch: async () => reply(403, {}) }), /status 403$/);
  const token = newToken();
  await assert.rejects(
    validateToken({ token, fetch: async () => Promise.reject(new Error(`boom ${token}`)) }),
    (error) => error.message === "GitHub token check failed: network error" && !String(error.stack).includes(token),
  );
});

test("a token that fails validation is not saved", async () => {
  const github = fakeGitHub({ login: "u", repos: ["u/a"] });
  const fetch = async (url, init) => (url.endsWith("/user") ? reply(401, {}) : github.fetch(url, init));
  const result = await connect({ fetch }, { flags: { repo: "u/a", yes: true } });
  assert.equal(result.code, 1);
  assert.match(result.out, /status 401/);
  assert.equal(result.envText, null);
  assert.equal(result.connection, null);
});

test("the repository list follows pagination and never leaves the API host", async () => {
  const repos = Array.from({ length: 5 }, (_, i) => `org/r${i}`);
  const github = fakeGitHub({ login: "u", repos, pageSize: 2 });
  const listed = await listRepositories({ token: github.token, fetch: github.fetch });
  assert.deepEqual(listed.map((r) => r.fullName), repos);
  assert.equal(github.calls.length, 3);
  assert.match(github.calls[0].url, /per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member$/);
  assert.deepEqual(listed[0], {
    fullName: "org/r0",
    private: true,
    defaultBranch: "trunk",
    cloneUrl: "https://github.com/org/r0.git",
    pushed: "2026-01-01T00:00:00Z",
    canPush: true,
  });

  const urls = [];
  await listRepositories({
    token: "t",
    fetch: async (url) => {
      urls.push(url);
      return reply(200, [], { link: '<https://elsewhere.example/x>; rel="next"' });
    },
  });
  assert.equal(urls.length, 1);
});

test("detectTestCommand reads the repository root for each outcome", async () => {
  const stub = JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } });
  for (const [files, expected] of [
    [{ "package.json": npmManifest }, { command: "npm test", source: "package.json" }],
    [{ "tox.ini": "" }, { command: "python -m pytest", source: "tox.ini" }],
    [{ "go.mod": "" }, { command: "go test ./...", source: "go.mod" }],
    [{ "Cargo.toml": "" }, { command: "cargo test", source: "Cargo.toml" }],
    [{ "README.md": "" }, null],
    [{ "package.json": stub }, null],
  ]) {
    const github = fakeGitHub({ login: "u", repos: [], files });
    const found = await detectTestCommand({ token: github.token, fullName: "u/a", defaultBranch: "trunk", fetch: github.fetch });
    assert.deepEqual(found, expected, Object.keys(files).join());
  }
});

test("saveToken replaces its own line and keeps every other byte", async () => {
  const dir = tempDir();
  const envFile = path.join(dir, ".env.local");
  const before = Buffer.concat([
    Buffer.from("# c\r\nOTHER = 'x y' \r\nNIGHTSHIFT_GITHUB_TOKEN=old\r\nRAW="),
    Buffer.from([0xff, 0xfe]),
  ]);
  fs.writeFileSync(envFile, before);
  const token = newToken();
  await saveToken({ envFile, token, isIgnored: ignored });
  const expected = Buffer.from(before.toString("latin1").replace("=old", `=${token}`), "latin1");
  assert.deepEqual(fs.readFileSync(envFile), expected);
  assert.deepEqual(fs.readdirSync(dir), [".env.local"]);
  if (process.platform !== "win32") assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);

  fs.writeFileSync(envFile, "A=1");
  await saveToken({ envFile, token, isIgnored: ignored });
  assert.equal(fs.readFileSync(envFile, "utf8"), `A=1\nNIGHTSHIFT_GITHUB_TOKEN=${token}\n`);
});

test("saveToken refuses a file git does not ignore", async () => {
  const dir = tempDir();
  const envFile = path.join(dir, ".env.local");
  const token = newToken();
  await assert.rejects(saveToken({ envFile, token, isIgnored: async () => false }), (error) => {
    assert.match(error.message, /refusing to write the token/);
    return !error.message.includes(token);
  });
  assert.deepEqual(fs.readdirSync(dir), []);

  const github = fakeGitHub({ login: "u", repos: ["u/a"] });
  const result = await connect(github, { isIgnored: async () => false });
  assert.equal(result.code, 1);
  assert.equal(github.calls.length, 0, "the user is not asked to approve a token that cannot be saved");
});

test("a full connection works for two unrelated users", async () => {
  for (const [login, fullName] of [["alice", "alice/notes"], ["bob-7", "Some-Org/service.api"]]) {
    const github = fakeGitHub({ login, repos: ["x/other", fullName] });
    const local = tempDir();
    const result = await connect(github, { local, flags: { repo: fullName.toUpperCase(), yes: true } });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /Open https:\/\/github\.com\/login\/device and enter the code: ABCD-1234/);
    assert.match(result.out, /"repo" scope/);
    assert.equal(result.envText, `NIGHTSHIFT_GITHUB_TOKEN=${github.token}\n`);
    assert.deepEqual(result.connection, {
      github: {
        login,
        repo: { fullName, defaultBranch: "trunk", private: true, cloneUrl: `https://github.com/${fullName}.git` },
        localPath: path.resolve(local),
        testCommand: "npm test",
        testCommandSource: "package.json",
        installCommand: null,
        installCommandSource: null,
        protectedPaths: [".github/", ".git/"],
        neverExemptPaths: ["package.json"],
        connectedAt: "2026-01-01T00:00:05.000Z",
      },
    });
  }
});

test("an unknown --repo fails and writes no connection", async () => {
  const result = await connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags: { repo: "u/nope", yes: true } });
  assert.equal(result.code, 1);
  assert.match(result.out, /repository u\/nope is not among the repositories/);
  assert.equal(result.connection, null);
});

test("interactive use filters the list, picks by number and confirms the command", async () => {
  const github = fakeGitHub({ login: "u", repos: ["u/alpha", "u/beta", "org/beta-two"] });
  const result = await connect(github, { interactive: true, answers: ["beta", "2", "n", "make check"] });
  assert.equal(result.code, 0, result.out);
  assert.equal(result.connection.github.repo.fullName, "org/beta-two");
  assert.equal(result.connection.github.testCommand, "make check");
  assert.equal(result.connection.github.testCommandSource, "entered");
});

test("without a terminal nothing is guessed", async () => {
  const noRepo = await connect(fakeGitHub({ login: "u", repos: ["u/a"] }));
  assert.equal(noRepo.code, 1);
  assert.match(noRepo.out, /pass --repo/);

  const unconfirmed = await connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags: { repo: "u/a" } });
  assert.equal(unconfirmed.code, 1);
  assert.match(unconfirmed.out, /pass --yes to accept it/);
  assert.equal(unconfirmed.connection, null);

  const undetected = await connect(fakeGitHub({ login: "u", repos: ["u/a"], files: {} }), { flags: { repo: "u/a", yes: true } });
  assert.equal(undetected.code, 1);
  assert.match(undetected.out, /pass --test-command/);
});

test("a valid stored token skips the device flow, and --reauth forces it", async () => {
  const github = fakeGitHub({ login: "u", repos: ["u/a"] });
  const env = { NIGHTSHIFT_GITHUB_CLIENT_ID: newClientId(), NIGHTSHIFT_GITHUB_TOKEN: github.token };
  const reused = await connect(github, { env, flags: { repo: "u/a", yes: true } });
  assert.equal(reused.code, 0, reused.out);
  assert.match(reused.out, /already connected as u/);
  assert.equal(reused.envText, null);
  assert.ok(!github.calls.some((c) => c.url === DEVICE_CODE_URL));

  const forced = await connect(github, { env, flags: { repo: "u/a", yes: true, reauth: true } });
  assert.equal(forced.code, 0, forced.out);
  assert.ok(github.calls.some((c) => c.url === DEVICE_CODE_URL));
});

test("a missing client id prints the registration steps and exits 1", async () => {
  const github = fakeGitHub({ login: "u", repos: [] });
  const result = await connect(github, { env: {} });
  assert.equal(result.code, 1);
  for (const step of [/OAuth Apps/, /New OAuth App/, /Enable Device Flow/, /NIGHTSHIFT_GITHUB_CLIENT_ID/, /--client-id/]) {
    assert.match(result.out, step);
  }
  assert.equal(github.calls.length, 0);
});

test("canary: the token appears nowhere but .env.local", async () => {
  const streams = [];
  const originals = { out: process.stdout.write, err: process.stderr.write };
  const tap = (original, stream) =>
    function write(chunk, ...rest) {
      streams.push(String(chunk));
      return original.call(stream, chunk, ...rest);
    };
  process.stdout.write = tap(originals.out, process.stdout);
  process.stderr.write = tap(originals.err, process.stderr);
  const seen = [];
  const secrets = [];
  try {
    // A token of no recognisable shape, so only the value rules can catch it.
    for (const token of [newToken(), random()]) {
      secrets.push(token);
      const github = fakeGitHub({ login: "u", repos: ["u/a"], token });
      const ok = await connect(github, { flags: { repo: "u/a", yes: true } });
      assert.ok(ok.envText.includes(token));
      // A hostile server echoes the token where it can reach a message.
      const echo = fakeGitHub({ login: token, repos: [`u/${token}`], token });
      const echoed = await connect(echo, { flags: { repo: token, yes: true } });
      const thrown = await connect(
        {
          fetch: async (url, init) => {
            if (url.includes("/user/repos")) throw new Error(`failed with ${token}`);
            return github.fetch(url, init);
          },
        },
        { flags: { repo: "u/a", yes: true } },
      );
      for (const fetchFailure of [
        () => validateToken({ token, fetch: async () => reply(500, { message: token }) }),
        () => listRepositories({ token, fetch: async () => reply(500, { message: token }) }),
      ]) {
        await fetchFailure().catch((error) => seen.push(error.message, String(error.stack)));
      }
      // A clone whose origin URL carries the token, for the right repository and for a wrong one.
      for (const name of ["u/a", "u/other"]) {
        const git = fakeGit({ origin: `https://x:${token}@github.com/${name}.git` });
        const cloned = await connect(github, { git, flags: { repo: "u/a", yes: true } });
        seen.push(cloned.out, cloned.connectionText);
        for (const entry of fs.readdirSync(cloned.repo, { recursive: true, withFileTypes: true })) {
          if (entry.isFile() && entry.name !== ".env.local") seen.push(fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
        }
      }
      seen.push(ok.out, ok.connectionText, echoed.out, thrown.out);
    }
  } finally {
    process.stdout.write = originals.out;
    process.stderr.write = originals.err;
  }
  const everything = [...streams, ...seen].join("\n");
  for (const token of secrets) assert.ok(!everything.includes(token), "the token leaked");
});

test("the local clone is accepted for https, ssh and .git forms of the origin, whatever the case", async () => {
  for (const origin of [
    "https://github.com/Some-Org/Service.api",
    "https://github.com/some-org/service.api.git",
    "https://someone@GitHub.com/SOME-ORG/SERVICE.API.git/",
    "git@github.com:some-org/service.api.git",
    "ssh://git@github.com/Some-Org/service.api",
    "ssh://git@ssh.github.com:443/some-org/service.api.git",
  ]) {
    const local = tempDir();
    const github = fakeGitHub({ login: "u", repos: ["Some-Org/service.api"] });
    const result = await connect(github, { local, git: fakeGit({ origin }), flags: { repo: "some-org/service.api", yes: true } });
    assert.equal(result.code, 0, `${origin}: ${result.out}`);
    assert.equal(result.connection.github.localPath, path.resolve(local), origin);
  }
});

test("a clone of another repository is refused with both names", async () => {
  for (const [origin, shown] of [
    ["git@github.com:other/thing.git", "other/thing"],
    ["https://gitlab.example/u/a.git", "gitlab.example/u/a.git"],
    [null, "no origin remote"],
  ]) {
    const github = fakeGitHub({ login: "u", repos: ["u/a"] });
    const result = await connect(github, { git: fakeGit({ origin }), flags: { repo: "u/a", yes: true } });
    assert.equal(result.code, 1, shown);
    assert.ok(result.out.includes(`its origin is ${shown}, the chosen repository is u/a`), result.out);
    assert.equal(result.connection, null);
  }
  assert.equal(githubNameOf("C:\\work\\a"), null);
});

test("without a terminal and without --local the clone command is printed", async () => {
  const github = fakeGitHub({ login: "u", repos: ["u/a"] });
  const git = fakeGit({ origin: "https://github.com/u/a" });
  const result = await connect(github, { local: null, git, flags: { repo: "u/a", yes: true } });
  assert.equal(result.code, 1);
  assert.match(result.out, /git clone https:\/\/github\.com\/u\/a\.git /);
  assert.match(result.out, /--local <path>/);
  assert.equal(result.connection, null);
  assert.equal(git.calls.length, 0);
});

test("the token is never an argument of a child process", async () => {
  const github = fakeGitHub({ login: "u", repos: ["u/a"] });
  const git = fakeGit({ origin: "git@github.com:u/a.git" });
  const result = await connect(github, { git, flags: { repo: "u/a", yes: true } });
  assert.equal(result.code, 0, result.out);
  assert.ok(git.calls.length > 0);
  for (const { cmd, args } of git.calls) {
    assert.ok(![cmd, ...args].join(" ").includes(github.token));
    assert.ok(!args.includes("clone"));
  }
});

test("the install command comes only from package-lock.json, and --install-command wins", async () => {
  const lock = { "package.json": npmManifest, "package-lock.json": "{}" };
  for (const [files, expected] of [
    [lock, { command: "npm ci --ignore-scripts", source: "package-lock.json" }],
    [{ "package.json": npmManifest }, null],
    [{ "pyproject.toml": "", "requirements.txt": "" }, null],
    [{ "go.mod": "" }, null],
    [{ "Cargo.toml": "", "Cargo.lock": "" }, null],
  ]) {
    const github = fakeGitHub({ login: "u", repos: [], files });
    const found = await detectProject({ token: github.token, fullName: "u/a", defaultBranch: "trunk", fetch: github.fetch });
    assert.deepEqual(found.install, expected, Object.keys(files).join());
  }

  const flags = { repo: "u/a", yes: true };
  const chosen = await connect(fakeGitHub({ login: "u", repos: ["u/a"], files: lock }), { flags: { ...flags, "install-command": "make deps" } });
  assert.equal(chosen.connection.github.installCommand, "make deps");
  assert.equal(chosen.connection.github.installCommandSource, "--install-command");

  const unknown = await connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags });
  assert.match(unknown.out, /no install command known for this repository; pass --install-command/);
  await assert.rejects(
    connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags: { ...flags, "install-command": "a && b" } }),
    /--install-command: the install command runs without a shell/,
  );
});

test("test locations and manifests are detected, --protect adds to them, and none found is a warning", async () => {
  const files = { "package.json": npmManifest, "main_test.go": "", "requirements-dev.txt": "", "README.md": "" };
  const github = fakeGitHub({ login: "u", repos: ["u/a"], files, dirs: ["Tests", "spec", "src"] });
  const flags = { repo: "u/a", yes: true };
  const result = await connect(github, { flags: { ...flags, protect: ["qa\\cases", "fixtures/"] } });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(result.connection.github.protectedPaths, [
    "main_test.go", "Tests/", "spec/", ".github/", ".git/", "qa/cases", "qa/cases/", "fixtures/",
  ]);
  assert.deepEqual(result.connection.github.neverExemptPaths, ["package.json", "requirements-dev.txt"]);
  assert.doesNotMatch(result.out, /may be able to edit your tests/);

  const bare = await connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags });
  assert.match(bare.out, /may be able to edit your tests; name them with --protect <path>/);

  for (const bad of ["/etc", "C:\\tests", "\\\\host\\share", "a/../b", "..", ".", "tests/*"]) {
    await assert.rejects(connect(fakeGitHub({ login: "u", repos: ["u/a"] }), { flags: { ...flags, protect: [bad] } }), /--protect: /, bad);
  }
});

// Writes a connection file into a fresh directory standing for the harness's own.
function connectedHome(github) {
  const home = tempDir();
  const target = connectionFileFor(home);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ github }));
  return home;
}

const stored = {
  repo: { fullName: "o/r" },
  testCommand: "cargo test",
  installCommand: "make deps",
  protectedPaths: ["spec/"],
  neverExemptPaths: ["Cargo.toml"],
};
const base = {
  test: { cmd: "npm", args: ["test"] },
  install: { cmd: "npm", args: ["ci"] },
  protectedPaths: ["test/", ".git/"],
  neverExemptPaths: ["package.json"],
};

test("connection defaults apply to the connected repository, after the flags", async () => {
  const home = connectedHome(stored);
  const { exec } = fakeGit({ origin: "git@github.com:O/R.git" });
  const config = applyDefaults(base, await connectionDefaults({ repo: tempDir(), home, exec }));
  assert.deepEqual(config, {
    test: { cmd: "cargo", args: ["test"] },
    install: { cmd: "make", args: ["deps"] },
    protectedPaths: ["test/", ".git/", "spec/"],
    neverExemptPaths: ["package.json", "Cargo.toml"],
  });
  const flags = { "test-command": "go test", "install-command": "go mod download" };
  const flagged = applyDefaults(base, await connectionDefaults({ repo: tempDir(), home, flags, exec }));
  assert.deepEqual(flagged.test, { cmd: "go", args: ["test"] });
  assert.deepEqual(flagged.install, { cmd: "go", args: ["mod", "download"] });
});

test("connection paths cannot remove an entry or create a list the configuration lacks", async () => {
  const home = connectedHome({ ...stored, protectedPaths: [], neverExemptPaths: [] });
  const { exec } = fakeGit({ origin: "https://github.com/o/r" });
  const defaults = await connectionDefaults({ repo: tempDir(), home, exec });
  assert.deepEqual(applyDefaults(base, defaults).protectedPaths, base.protectedPaths);
  assert.deepEqual(applyDefaults(base, defaults).neverExemptPaths, base.neverExemptPaths);
  const { neverExemptPaths: _omitted, ...without } = base;
  assert.equal("neverExemptPaths" in applyDefaults(without, defaults), false);
});

test("another repository ignores the connection defaults and says so", async () => {
  const home = connectedHome(stored);
  for (const origin of ["https://github.com/o/other", null]) {
    const defaults = await connectionDefaults({ repo: tempDir(), home, exec: fakeGit({ origin }).exec });
    assert.match(defaults.note, /^connection defaults ignored: .*the connected repository is o\/r$/);
    assert.doesNotMatch(defaults.note, /\n/);
    assert.deepEqual(applyDefaults(base, defaults), base);
  }
});

test("the connected local clone is the default repository; --repo wins and no file changes nothing", () => {
  const clone = tempDir();
  const home = connectedHome({ ...stored, localPath: clone });
  assert.equal(repoDirFor({ home }), path.resolve(clone));
  assert.equal(repoDirFor({ home, flags: { repo: home } }), path.resolve(home));
  assert.equal(repoDirFor({ home, fromConnection: false }), path.resolve(home));
  const empty = tempDir();
  assert.equal(repoDirFor({ home: empty }), path.resolve(empty));
  assert.throws(() => repoDirFor({ home: connectedHome({ ...stored, localPath: path.join(clone, "gone") }) }), /does not exist/);
});

test("two users and repositories get independent connection files", async () => {
  const results = [];
  for (const [login, fullName, dirs] of [["carol", "carol/site", ["e2e"]], ["dan", "dan-co/tool", ["__tests__"]]]) {
    const local = tempDir();
    const github = fakeGitHub({ login, repos: [fullName], dirs });
    results.push({ local, fullName, result: await connect(github, { local, flags: { repo: fullName, yes: true } }) });
  }
  const [first, second] = results.map(({ result }) => result.connection.github);
  assert.notEqual(results[0].result.repo, results[1].result.repo);
  assert.deepEqual([first.login, first.repo.fullName, first.protectedPaths[0]], ["carol", "carol/site", "e2e/"]);
  assert.deepEqual([second.login, second.repo.fullName, second.protectedPaths[0]], ["dan", "dan-co/tool", "__tests__/"]);
  assert.deepEqual([first.localPath, second.localPath], results.map(({ local }) => path.resolve(local)));
});

test("parseTestCommand splits on spaces and quotes and refuses shell operators", () => {
  assert.deepEqual(parseTestCommand(`node --test "test/a b/*.js"`), { cmd: "node", args: ["--test", "test/a b/*.js"] });
  for (const bad of ["", "npm test && npm run lint", "a | b", 'a "b']) assert.throws(() => parseTestCommand(bad), bad);
});

test("the test command default: flag beats file, and no file changes nothing", () => {
  const repo = tempDir();
  assert.equal(testCommandFor({ repo, flags: {} }), null);
  const target = connectionFileFor(repo);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ github: { repo: { fullName: "o/r" }, testCommand: "cargo test" } }));
  assert.deepEqual(testCommandFor({ repo, flags: {} }).test, { cmd: "cargo", args: ["test"] });
  assert.deepEqual(testCommandFor({ repo, flags: { "test-command": "go test ./..." } }).test, { cmd: "go", args: ["test", "./..."] });
  fs.writeFileSync(target, "not json");
  assert.throws(() => testCommandFor({ repo, flags: {} }), /not a connection file/);
  assert.equal(testCommandFor({ repo, flags: { "test-command": "x" } }).test.cmd, "x");
});
