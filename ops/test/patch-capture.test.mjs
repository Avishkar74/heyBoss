import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runChore } from "../harness/loop.mjs";
import { appendAttestation, readChain, verifyChain } from "../harness/attest.mjs";
import { PATCH_CAP, capturePatch, verifyPatch } from "../harness/patch.mjs";
import { strippedEnv } from "../harness/env.mjs";
import { run } from "../harness/util.mjs";
import { createDocsDriftChore, FROZEN_DOCS } from "../chores/docs-drift/index.mjs";
import { applyDefaults, connectionDefaults } from "../cli.mjs";
import { gitOk, makeRepo, makeConfig, node, fakeChore, fakeBuilder, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

/** A run in temp dirs, removed when the test ends. */
async function setup(t, files) {
  const repo = await makeRepo(files);
  const attestFile = tmpFile();
  t.after(() => {
    for (const dir of [repo, path.dirname(attestFile)]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const runDir = path.join(path.dirname(attestFile), "run1");
  const go = (o = {}) =>
    runChore({ chore: o.chore ?? fakeChore(), repo, config: o.config ?? makeConfig(), deps: o.deps ?? loopDeps(), runId: "run1", attestFile });
  return { repo, attestFile, runDir, go };
}

const patchFile = (runDir) => path.join(runDir, "change.patch");
const hashFile = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readLog = (runDir) =>
  fs.readFileSync(path.join(runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const red = () => makeConfig({ test: node("process.exit(1)") });
const branches = (repo) => gitOk(repo, ["branch", "--list", "nightshift/*"]);

function assertEvents(runDir, last) {
  const wanted = ["change_committed", "decision_recorded", last];
  const found = readLog(runDir).filter((e) => wanted.includes(e.event));
  assert.deepEqual(found.map((e) => e.event), wanted);
  for (const entry of found) assert.ok(!Number.isNaN(Date.parse(entry.ts)), `timestamp on ${entry.event}`);
}

test("a rejected run keeps the patch after the worktree is discarded, bound to the attestation", async (t) => {
  const { repo, attestFile, runDir, go } = await setup(t);
  const r = await go({ config: red() });
  assert.equal(r.decision, "reject");
  assert.equal(fs.existsSync(path.join(repo, ".nightshift", "wt", "run1")), false);
  assert.equal(await branches(repo), "");
  const [entry] = readChain(attestFile);
  assert.equal(entry.patch.sha256, hashFile(patchFile(runDir)));
  assert.deepEqual(entry.patch, {
    sha256: r.patch.sha256,
    bytes: fs.statSync(patchFile(runDir)).size,
    files: 1,
    added: 1,
    removed: 0,
    stored: true,
    redacted: false,
  });
  assert.match(fs.readFileSync(patchFile(runDir), "utf8"), /\+done/);
  assert.equal(verifyChain(attestFile).ok, true);
  assert.deepEqual(verifyPatch(runDir, entry.patch).ok, true);
  assertEvents(runDir, "tree_restored");
});

test("an accepted run stores the patch and keeps the branch", async (t) => {
  const { repo, attestFile, runDir, go } = await setup(t);
  const r = await go();
  assert.equal(r.decision, "accept", r.reason);
  assert.match(await branches(repo), /nightshift\/run1/);
  const [entry] = readChain(attestFile);
  assert.equal(entry.patch.sha256, hashFile(patchFile(runDir)));
  assert.equal(verifyChain(attestFile).ok, true);
  assertEvents(runDir, "branch_kept");
});

test("verifyPatch names each way the file can fail", async (t) => {
  const { runDir, go } = await setup(t);
  const { patch } = await go();
  const bytes = fs.readFileSync(patchFile(runDir));

  const changed = Buffer.from(bytes);
  changed[0] ^= 1;
  fs.writeFileSync(patchFile(runDir), changed);
  assert.deepEqual(verifyPatch(runDir, patch), { ok: false, reason: "The patch file hash differs from the attested hash." });

  fs.writeFileSync(patchFile(runDir), bytes.subarray(1));
  assert.match(verifyPatch(runDir, patch).reason, /size differs/);

  fs.rmSync(patchFile(runDir));
  assert.match(verifyPatch(runDir, patch).reason, /missing/);
  assert.equal(verifyPatch(runDir, null).ok, false);
});

test("a token in the diff is stored redacted and the hash is of the stored bytes", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const token = ["gh", "p_"].join("") + "A1".repeat(20);
  await go({ deps: loopDeps({ builder: fakeBuilder({ "out.txt": "done\n", "notes.txt": `${token}\n` }) }) });
  const [entry] = readChain(attestFile);
  assert.equal(entry.patch.redacted, true);
  assert.equal(fs.readFileSync(patchFile(runDir), "utf8").includes(token), false);
  assert.equal(entry.patch.sha256, hashFile(patchFile(runDir)));
  assert.equal(verifyPatch(runDir, entry.patch).ok, true);
});

test("a diff over the cap is not stored and has no hash", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const big = `${"x".repeat(99)}\n`.repeat(Math.ceil(PATCH_CAP / 100) + 1);
  await go({ deps: loopDeps({ builder: fakeBuilder({ "out.txt": big }) }) });
  const [entry] = readChain(attestFile);
  assert.equal(entry.patch.stored, false);
  assert.equal(entry.patch.sha256, null);
  assert.ok(entry.patch.bytes > PATCH_CAP);
  assert.equal(fs.existsSync(patchFile(runDir)), false);
  assert.match(verifyPatch(runDir, entry.patch).reason, /not stored/);
});

test("no commit means patch null and no file", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const r = await go({ deps: loopDeps({ builder: fakeBuilder({}, true) }) });
  assert.equal(r.patch, null);
  assert.equal(readChain(attestFile)[0].patch, null);
  assert.equal(fs.existsSync(patchFile(runDir)), false);
});

test("a run stopped between patch and attest resumes with one file and one attestation", async (t) => {
  const { attestFile, runDir, go } = await setup(t);
  const agents = fakeAgents();
  const approve = agents.reviewer;
  // A directory where the log belongs makes the attest step, and only it, fail.
  agents.reviewer = async (input) => {
    fs.mkdirSync(attestFile);
    return approve(input);
  };
  await assert.rejects(go({ deps: loopDeps({ agents }) }));
  const state = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8"));
  assert.equal(state.steps.patch.status, "done");
  assert.notEqual(state.steps.attest.status, "done");
  const before = hashFile(patchFile(runDir));

  fs.rmdirSync(attestFile);
  const r = await go();
  assert.equal(r.resumed, true);
  assert.equal(r.decision, "accept", r.reason);
  assert.equal(hashFile(patchFile(runDir)), before);
  assert.equal(readChain(attestFile).length, 1);
  assert.equal(readChain(attestFile)[0].patch.sha256, before);
  assert.deepEqual(fs.readdirSync(runDir).filter((f) => f.startsWith("change.patch")), ["change.patch"]);
  assert.equal(readLog(runDir).filter((e) => e.event === "change_committed").length, 1);
});

test("capturing the same commit twice gives the same bytes", async (t) => {
  const { repo, runDir } = await setup(t);
  const baseCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-am", "change"]);
  const commit = await gitOk(repo, ["rev-parse", "HEAD"]);
  fs.mkdirSync(runDir, { recursive: true });
  const capture = () => capturePatch({ wt: { path: repo, baseCommit }, commit, runDir, env: strippedEnv(), run });
  const first = await capture();
  assert.deepEqual(await capture(), first);
  assert.equal(verifyPatch(runDir, first).ok, true);
});

test("an attestation entry without a patch field still verifies, and a new entry chains onto it", async (t) => {
  const { attestFile, go } = await setup(t);
  appendAttestation(attestFile, { runId: "old", decision: "reject", commit: null });
  await go();
  assert.equal(verifyChain(attestFile).ok, true);
  assert.equal(readChain(attestFile).length, 2);
});

// The frozen documents.

const SPEC = "docs/dashboard-spec.md";
const DRIFTED = "# Title\n\nSee `src/gone.js`.\n";
const driftedRepo = () => ({
  "package.json": JSON.stringify({ scripts: {} }),
  "src/a.js": "module.exports = {};\n",
  "docs/api.md": DRIFTED,
  [SPEC]: "# Spec\n\nRun `npm run nothing`. See `src/later.js` and `src/more.js`.\n",
});

/** The committed configuration as a run would use it in a clone that has no connection file. */
async function committedConfig(repo) {
  assert.equal(fs.existsSync(path.join(repo, ".nightshift")), false);
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "nightshift.config.json");
  const config = applyDefaults(JSON.parse(fs.readFileSync(file, "utf8")), await connectionDefaults({ repo }));
  return { ...config, install: node("0"), test: node("0"), stepTimeoutMs: 60_000 };
}

test("the chore never proposes a frozen document but still proposes another drifted one", async (t) => {
  const { repo } = await setup(t, driftedRepo());
  assert.ok(FROZEN_DOCS.includes(SPEC));
  const found = await createDocsDriftChore().detect({ repo });
  assert.deepEqual(found.map((c) => c.data.file), ["docs/api.md"]);
});

test("a builder that rewrites the frozen document anyway is rejected by the scope stage", async (t) => {
  const { repo, attestFile, go } = await setup(t, driftedRepo());
  const config = await committedConfig(repo);
  const builder = fakeBuilder({ "docs/api.md": "# Title\n\nSee `src/a.js`.\n", [SPEC]: "# Spec\n\nRewritten.\n" });
  const r = await go({ chore: createDocsDriftChore(), config, deps: loopDeps({ builder }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /gate red: scope \[failed\] protected paths touched: docs\/dashboard-spec\.md/);
  const [entry] = readChain(attestFile);
  assert.equal(entry.decision, "reject");
  assert.match(entry.reason, /scope/);
});

test("unprotect cannot exempt the frozen document", async (t) => {
  const { repo, go } = await setup(t, driftedRepo());
  const config = await committedConfig(repo);
  const chore = fakeChore({ allowedPaths: () => [SPEC], unprotect: () => [SPEC], check: async () => [{ name: "any", ok: true }] });
  const r = await go({ chore, config, deps: loopDeps({ builder: fakeBuilder({ [SPEC]: "# Spec\n\nRewritten.\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.gate.stages[0].detail, /never-exemptable paths: docs\/dashboard-spec\.md/);
});
