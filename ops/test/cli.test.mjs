// The command line, exercised as a child process against temp repositories. No test reaches a build:
// every case stops at argument checking, a run record check, or the publish step of a cycle whose
// result the session record already holds.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../harness/util.mjs";
import { makeRepo } from "./helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir(prefix = "ns-cli-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function cli(args, { cwd } = {}) {
  const dir = cwd ?? tempDir();
  const result = await run(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ...result, out: `${result.stdout}\n${result.stderr}` };
}

// Every check that does not need a repository gets an empty temp dir as its --repo.
const cliIn = (args) => {
  const repo = tempDir();
  return cli([...args, "--repo", repo], { cwd: repo });
};

function writeState(repo, id, state) {
  const dir = path.join(repo, "runs", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId: id, status: "running", createdAt: new Date().toISOString(), resumes: 0, steps: {}, ...state }));
  return dir;
}

const each = (items, fn) => Promise.all(items.map(fn));

const git = async (cwd, ...args) => {
  const result = await run("git", args, { cwd });
  assert.equal(result.code, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

// Loading the CLI costs a few seconds per process, so the cases run side by side.
describe("ops/cli.mjs", { concurrency: 8 }, () => {

test("no arguments exits 2 and prints usage", async () => {
  const r = await cli([]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no chore given/);
  assert.match(r.stderr, /usage:/);
  assert.match(r.stderr, /node ops\/cli\.mjs schedule/);
});

test("an unknown chore exits 2", async () => {
  await each([["run", "no-such-chore"], ["no-such-chore"], ["schedule", "no-such-chore", "--hours", "1", "--every", "1h"]], async (args) => {
    const r = await cliIn(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /unknown chore or command: no-such-chore/);
    assert.match(r.stderr, /usage:/);
  });
});

test("invalid --every exits 2", async () => {
  await each([["--every", "0s"], ["--every", "abc"], ["--every", "5d"], []], async (every) => {
    const r = await cliIn(["schedule", "docs-drift", "--hours", "1", ...every]);
    assert.equal(r.code, 2, every.join(" ") || "no --every");
    assert.match(r.stderr, /--every must be a positive duration/);
  });
});

test("invalid --hours exits 2", async () => {
  await each([["--hours", "-1"], ["--hours", "abc"], ["--hours", "Infinity"], []], async (hours) => {
    const r = await cliIn(["schedule", "docs-drift", ...hours, "--every", "1h"]);
    assert.equal(r.code, 2, hours.join(" ") || "no --hours");
    assert.match(r.stderr, /--hours must be a positive number/);
  });
});

test("a flag without a value exits 2", async () => {
  const r = await cliIn(["run", "docs-drift", "--run-id"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--run-id needs a value/);
});

test("ids with path separators are rejected", async () => {
  const cases = [
    ["run", "docs-drift", "--run-id", "a/b"],
    ["run", "docs-drift", "--run-id", "a\\b"],
    ["resume", "../escape"],
    ["schedule", "docs-drift", "--hours", "1", "--every", "1h", "--session", "s/../t"],
  ];
  await each(cases, async (args) => {
    const repo = tempDir();
    const r = await cli([...args, "--repo", repo], { cwd: repo });
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /invalid id:/);
    assert.equal(fs.existsSync(path.join(repo, "runs")), false, "nothing written for a refused id");
  });
});

test("an unknown option is rejected", async () => {
  await each([
    [["run", "docs-drift", "--bogus", "1"], /unknown option for run: --bogus/],
    [["resume", "--hours", "1"], /unknown option for resume: --hours/],
    [["run", "docs-drift", "extra"], /unexpected argument: extra/],
  ], async ([args, message]) => {
    const r = await cliIn(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, message);
  });
});

test("connect and --test-command reject bad arguments with exit 2", async () => {
  await each([
    [["connect"], /connect what\?/],
    [["connect", "elsewhere"], /unknown connection: elsewhere/],
    [["connect", "github", "--bogus", "1"], /unknown option for connect: --bogus/],
    [["connect", "github", "--test-command", "a && b"], /--test-command: .*without a shell/],
    [["connect", "github", "--install-command", "a | b"], /--install-command: .*without a shell/],
    [["connect", "github", "--protect", "ok", "--protect", "../up"], /--protect: .*must not contain/],
  ], async ([args, message]) => {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, message);
  });
});

test("report --json writes the report file, and refuses a directory", async () => {
  const repo = tempDir();
  const file = path.join(repo, "out", "report.json");
  const ok = await cli(["report", "--json", file, "--repo", repo], { cwd: repo });
  assert.equal(ok.code, 0, ok.out);
  assert.equal(typeof JSON.parse(fs.readFileSync(file, "utf8")).headline, "string");

  const refused = await cli(["report", "--json", repo, "--repo", repo], { cwd: repo });
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /--json needs a file path, not a directory/);
  assert.match(refused.stderr, /--json <file>/);
});

test("--publish-branch without --publish is rejected", async () => {
  const r = await cliIn(["schedule", "docs-drift", "--hours", "1", "--every", "1h", "--publish-branch", "night"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--publish-branch needs --publish/);
});

test("--publish with a URL instead of a remote name is rejected", async () => {
  await each(["https://user:secret@example.com/r.git", "../bare.git"], async (remote) => {
    const repo = tempDir();
    const r = await cli(["schedule", "docs-drift", "--hours", "1", "--every", "1h", "--publish", remote, "--repo", repo], { cwd: repo });
    assert.equal(r.code, 2, remote);
    assert.match(r.stderr, /--publish must be the name of a git remote/);
    assert.equal(fs.existsSync(path.join(repo, "runs")), false, "no session was started");
  });
});

test("resume with no unfinished run exits 1", async () => {
  // An empty repo, and one whose only run is finished: neither has a run to continue.
  const repo = tempDir();
  writeState(repo, "old", { chore: "docs-drift", status: "done" });
  const [empty, done] = await Promise.all([cliIn(["resume"]), cli(["resume", "--repo", repo], { cwd: repo })]);
  for (const r of [empty, done]) {
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no unfinished run/);
  }
});

test("resume of a named run without a record exits 1", async () => {
  const r = await cliIn(["resume", "missing-run"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no run record for missing-run/);
});

test("resume on a schedule session record points to the schedule command", async () => {
  const repo = tempDir();
  writeState(repo, "sess-1", { chore: "schedule" });
  await each([["resume"], ["resume", "sess-1"]], async (args) => {
    const r = await cli([...args, "--repo", repo], { cwd: repo });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.stderr, /sess-1 is a schedule; continue it with: schedule <chore> .*--session sess-1/);
  });
});

test("resume of a run whose chore no longer exists exits 2", async () => {
  const repo = tempDir();
  writeState(repo, "r-gone", { chore: "retired-chore" });
  const r = await cli(["resume", "r-gone", "--repo", repo], { cwd: repo });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown chore or command: retired-chore/);
});

test("a run id already belonging to another chore is refused", async () => {
  const repo = tempDir();
  const dir = writeState(repo, "taken", { chore: "dependency-watch" });
  const before = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  const r = await cli(["run", "docs-drift", "--run-id", "taken", "--repo", repo], { cwd: repo });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /run aborted: taken already belongs to dependency-watch, not docs-drift/);
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), before, "the other chore's record is untouched");

  // A schedule session id that is some run's record is refused the same way.
  const s = await cli(["schedule", "docs-drift", "--hours", "1", "--every", "1h", "--session", "taken", "--repo", repo], { cwd: repo });
  assert.equal(s.code, 1);
  assert.match(s.stderr, /run aborted: taken already belongs to dependency-watch, not schedule/);
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), before);
});

// A repository with a local bare remote that already holds main, and a schedule session whose only
// cycle is recorded as done, so the schedule goes straight to publishing without running a build.
async function publishFixture(sessionId) {
  const repo = await makeRepo({ "README.md": "# r\n" });
  temps.push(repo);
  const bare = path.join(tempDir("ns-bare-"), "remote.git");
  await git(path.dirname(bare), "init", "-q", "--bare", bare);
  await git(repo, "remote", "add", "origin", bare);
  // Gives the remote a main to compare against. Some sandboxes cannot run git's local transport;
  // the remote then stays empty and the refs comparison below still holds.
  await run("git", ["push", "-q", "origin", "main"], { cwd: repo });
  const head = await git(repo, "rev-parse", "HEAD");
  writeState(repo, sessionId, {
    chore: "schedule",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    steps: {
      "cycle-1": {
        status: "done",
        attempts: 1,
        result: { cycle: 1, ok: true, summary: { decision: "reject", reason: "nothing to do", resumed: false } },
      },
    },
  });
  return { repo, bare, head };
}

async function remoteRefs(bare) {
  return git(bare, "for-each-ref", "--format=%(refname) %(objectname)");
}

test("--publish refuses to push to the current branch main", async () => {
  const { repo, bare, head } = await publishFixture("pub-main");
  const refsBefore = await remoteRefs(bare);

  const r = await cli(
    ["schedule", "docs-drift", "--hours", "0.000001", "--every", "1h", "--session", "pub-main", "--publish", "origin", "--no-preflight", "--repo", repo],
    { cwd: repo },
  );
  assert.equal(r.code, 0, r.out);
  assert.match(r.stdout, /publish 1: FAILED: refusing to publish to protected branch main/);
  assert.match(r.stdout, /cycle 1: REJECT: nothing to do/);
  assert.equal(await remoteRefs(bare), refsBefore, "nothing was pushed");
  assert.equal(await git(repo, "rev-parse", "HEAD"), head, "no commit was made");
  assert.equal(await git(repo, "diff", "--cached", "--name-only"), "", "nothing was staged");

  const state = JSON.parse(fs.readFileSync(path.join(repo, "runs", "pub-main", "state.json"), "utf8"));
  assert.equal(state.status, "done");
  assert.match(state.steps["publish-1"].result.error, /protected branch main/);
});

test("--publish refuses an explicit --publish-branch master from an unprotected branch", async () => {
  const second = await publishFixture("pub-master");
  await git(second.repo, "checkout", "-q", "-b", "feature");
  const refsBefore2 = await remoteRefs(second.bare);
  const m = await cli(
    ["schedule", "docs-drift", "--hours", "0.000001", "--every", "1h", "--session", "pub-master",
      "--publish", "origin", "--publish-branch", "MASTER", "--no-preflight", "--repo", second.repo],
    { cwd: second.repo },
  );
  assert.equal(m.code, 0, m.out);
  assert.match(m.stdout, /publish 1: FAILED: refusing to publish to protected branch MASTER/);
  assert.equal(await remoteRefs(second.bare), refsBefore2, "nothing was pushed");
  assert.equal(await git(second.repo, "rev-parse", "HEAD"), second.head, "no commit was made");
});

// The handlers that reach the home anchor run while cli.mjs is still being evaluated. A copy of the harness
// gives them a home of their own, so connect accept never writes the anchor of this checkout.
test("publish refusal and connect accept reach no binding before its initialisation", async () => {
  const source = path.dirname(CLI);
  const home = tempDir("ns-home-");
  const skipped = new Set(["test", "demo", "prompts", "reviews"]);
  fs.cpSync(source, path.join(home, "ops"), {
    recursive: true,
    filter: (from) => !skipped.has(path.relative(source, from)),
  });
  const modules = path.join(home, "node_modules");
  fs.symlinkSync(path.join(source, "..", "node_modules"), modules, "junction");
  const runCopy = async (args, cwd) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const r = await run(process.execPath, [path.join(home, "ops", "cli.mjs"), ...args], { cwd, env });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.doesNotMatch(out, /before initialization/, args.join(" "));
    return { ...r, out };
  };

  try {
    const { repo } = await publishFixture("pub-tdz");
    const published = await runCopy(
      ["schedule", "docs-drift", "--hours", "0.000001", "--every", "1h", "--session", "pub-tdz", "--publish", "origin", "--no-preflight", "--repo", repo],
      repo,
    );
    assert.equal(published.code, 0, published.out);
    assert.match(published.stdout, /publish 1: FAILED: refusing to publish to protected branch main/);

    // A changed config takes connect accept through the comparison with the anchor the schedule created.
    fs.appendFileSync(path.join(home, "ops", "nightshift.config.json"), "\n");
    const accepted = await runCopy(["connect", "accept", "--yes"], home);
    assert.equal(accepted.code, 0, accepted.out);
    assert.match(accepted.stdout, /changed: nightshift\.config\.json/);
    assert.match(accepted.stdout, /anchor updated/);
  } finally {
    // The link goes first, so that removing the temp home cannot reach the real node_modules.
    fs.rmSync(modules, { force: true, recursive: false });
  }
});

});
