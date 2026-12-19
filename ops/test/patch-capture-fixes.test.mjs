import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runChore } from "../harness/loop.mjs";
import { readChain, verifyChain } from "../harness/attest.mjs";
import { capturePatch, verifyPatch } from "../harness/patch.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { run } from "../harness/util.mjs";
import { gitOk, makeRepo, makeConfig, node, fakeChore, fakeBuilder, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** A run in temp dirs, removed when the test ends. */
async function setup(t) {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  t.after(() => {
    for (const dir of [repo, path.dirname(attestFile)]) remove(dir);
  });
  const runDir = path.join(path.dirname(attestFile), "run1");
  const go = (o = {}) =>
    runChore({ chore: fakeChore(), repo, config: o.config ?? makeConfig(), deps: o.deps ?? loopDeps(), runId: "run1", attestFile, run: o.run });
  return { repo, attestFile, runDir, go };
}

/** A repo with one commit on top of its base, and a capture of it. */
async function committed(t, content = "two\n") {
  const { repo, runDir } = await setup(t);
  const baseCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(repo, "a.txt"), content);
  await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "change"]);
  const commit = await gitOk(repo, ["rev-parse", "HEAD"]);
  fs.mkdirSync(runDir, { recursive: true });
  const capture = (o = {}) => capturePatch({ wt: { path: repo, baseCommit }, commit, runDir, env: strippedEnv(), run, ...o });
  return { runDir, capture };
}

const red = () => makeConfig({ test: node("process.exit(1)") });
const patchFiles = (runDir) => fs.readdirSync(runDir).filter((f) => f.startsWith("change.patch"));
const events = (runDir, name) =>
  fs.readFileSync(path.join(runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === name);
const errorWithCode = (code) => Object.assign(new Error(`${code}: C:\\private\\place`), { code });

/** Makes the first `times` renames onto change.patch fail with EPERM; returns how often one was tried. */
function failRename(t, times) {
  const rename = fs.renameSync;
  const seen = { tries: 0 };
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(String(to)) === "change.patch") {
      seen.tries += 1;
      if (seen.tries <= times) throw errorWithCode("EPERM");
    }
    return rename(from, to);
  });
  return { seen, restore: () => mock.mock.restore() };
}

function assertNotKept(entry, error) {
  assert.deepEqual(entry.patch, { sha256: null, bytes: 0, files: null, added: null, removed: null, stored: false, redacted: false, error });
}

function assertDiscarded(repo) {
  assert.equal(fs.existsSync(path.join(repo, ".nightshift", "wt", "run1")), false);
}

test("a diff command that throws is recorded, and the run is still attested and disposed", async (t) => {
  const { repo, attestFile, runDir, go } = await setup(t);
  const exec = (cmd, args, options) =>
    args.includes("--no-textconv") ? Promise.reject(new Error("boom in C:\\private\\place")) : run(cmd, args, options);
  const r = await go({ config: red(), run: exec });
  assert.equal(r.decision, "reject");
  const [entry] = readChain(attestFile);
  assertNotKept(entry, "reading the diff failed");
  assert.equal(verifyChain(attestFile).ok, true);
  assert.deepEqual(verifyPatch(runDir, entry.patch), { ok: false, reason: "no patch was kept: reading the diff failed" });
  assert.deepEqual(patchFiles(runDir), []);
  assertDiscarded(repo);
});

test("a rename refused five times then allowed still stores the patch", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const { seen } = failRename(t, 5);
  await go();
  const [entry] = readChain(attestFile);
  assert.equal(seen.tries, 6);
  assert.equal(entry.patch.stored, true);
  assert.equal(verifyPatch(runDir, entry.patch).ok, true);
  assert.deepEqual(patchFiles(runDir), ["change.patch"]);
});

test("a rename that is always refused is attested as not kept and the worktree is discarded", async (t) => {
  const { repo, attestFile, runDir, go } = await setup(t);
  failRename(t, Infinity);
  const r = await go({ config: red() });
  assert.equal(r.decision, "reject");
  const [entry] = readChain(attestFile);
  assertNotKept(entry, "writing the patch file failed (EPERM)");
  assert.equal(verifyChain(attestFile).ok, true);
  assert.deepEqual(patchFiles(runDir), []);
  assertDiscarded(repo);
});

test("a failed capture is not retried by a resume after a stop before attest", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const failing = failRename(t, Infinity);
  const agents = fakeAgents();
  const approve = agents.reviewer;
  // A directory where the log belongs makes the attest step, and only it, fail.
  agents.reviewer = async (input) => {
    fs.mkdirSync(attestFile);
    return approve(input);
  };
  await assert.rejects(go({ deps: loopDeps({ agents }) }));
  assert.equal(events(runDir, "decision_recorded").length, 0, "a failed append claims nothing");

  failing.restore();
  fs.rmdirSync(attestFile);
  const r = await go();
  assert.equal(r.resumed, true);
  assert.equal(readChain(attestFile).length, 1);
  assertNotKept(readChain(attestFile)[0], "writing the patch file failed (EPERM)");
  assert.equal(events(runDir, "decision_recorded").length, 1);
});

test("a stale file and a link at the old temp name are removed and never written through", async (t) => {
  const { runDir, capture } = await committed(t);
  const oldTemp = path.join(runDir, "change.patch.tmp");
  fs.writeFileSync(oldTemp, "stale");
  assert.equal((await capture()).stored, true);
  assert.deepEqual(patchFiles(runDir), ["change.patch"]);

  const victim = path.join(runDir, "victim.txt");
  fs.writeFileSync(victim, "untouched");
  try {
    fs.symlinkSync(victim, oldTemp, "file");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS"].includes(error?.code)) throw error;
    t.diagnostic("the platform refuses symlinks; the link case was not run");
    return;
  }
  assert.equal((await capture()).stored, true);
  assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
  assert.deepEqual(patchFiles(runDir), ["change.patch"]);
});

test("output that fills the cap is marked truncated and is not stored", async (t) => {
  const { runDir, capture } = await committed(t, `${"x".repeat(500)}\n`);
  const patch = await capture({ maxDiffBytes: 200 });
  assert.equal(patch.truncated, true);
  assert.equal(patch.stored, false);
  assert.equal(patch.bytes, 200);
  assert.deepEqual(patchFiles(runDir), []);
  assert.equal("truncated" in (await capture()), false);
});

test("a change that is not UTF-8 is marked lossy, and other changes are not", async (t) => {
  const latin = await committed(t, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  assert.equal((await latin.capture()).lossy, true);
  const plain = await committed(t);
  assert.equal("lossy" in (await plain.capture()), false);
});

test("a directory that cannot be synced is tolerated, another sync failure is recorded", async (t) => {
  const { runDir, capture } = await committed(t);
  const open = fs.openSync;
  let code = "EINVAL";
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (file === runDir) throw errorWithCode(code);
    return open(file, ...rest);
  });
  assert.equal((await capture()).stored, true);
  code = "EIO";
  assert.equal((await capture()).error, "writing the patch file failed (EIO)");
  assert.deepEqual(patchFiles(runDir), []);
});

// Publishing.

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

test("a published session contains no patch or temp file, and both stay on disk", async (t) => {
  const repo = await makeRepo();
  const bare = fs.mkdtempSync(path.join(path.dirname(repo), "ns-bare-"));
  t.after(() => {
    remove(repo);
    remove(bare);
  });
  await gitOk(bare, ["init", "-q", "--bare"]);
  await gitOk(repo, ["remote", "add", "origin", bare]);
  await gitOk(repo, ["config", "user.name", "t"]);
  await gitOk(repo, ["config", "user.email", "t@t"]);
  await gitOk(repo, ["checkout", "-q", "-b", "feature"]);

  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const cycle = { status: "done", attempts: 1, result: { cycle: 1, ok: true, summary: { decision: "reject", reason: "nothing to do", resumed: false } } };
  write("runs/pub/state.json", JSON.stringify({ runId: "pub", chore: "schedule", status: "running", createdAt: new Date(Date.now() - 60_000).toISOString(), resumes: 0, steps: { "cycle-1": cycle } }));
  const local = ["runs/pub/change.patch", "runs/pub-c1/change.patch", "runs/pub-c1/change.patch.0a1b.tmp"];
  for (const file of local) write(file, "local only\n");
  write("runs/pub-c1/log.ndjson", "{}\n");

  const r = await run(
    process.execPath,
    [CLI, "schedule", "docs-drift", "--hours", "0.000001", "--every", "1h", "--session", "pub", "--publish", "origin", "--no-preflight", "--repo", repo],
    { cwd: repo, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
  );
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);

  // The commit is checked rather than the remote: some sandboxes cannot run git's local transport.
  const published = (await gitOk(repo, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n");
  assert.ok(published.includes("runs/pub-c1/log.ndjson"), `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(published.filter((f) => f.includes("change.patch") || f.endsWith(".tmp")), []);
  for (const file of local) assert.equal(fs.existsSync(path.join(repo, file)), true, file);
});
