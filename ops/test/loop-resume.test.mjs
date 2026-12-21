import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runChore } from "../harness/loop.mjs";
import { readChain, verifyChain } from "../harness/attest.mjs";
import { createRunRecord } from "../harness/runrecord.mjs";
import { gitOk, makeRepo, makeConfig, fakeChore, fakeBuilder, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

const rm = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** A repo and an attestation file in temp dirs, removed when the test ends. */
async function setup(t) {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  t.after(() => {
    rm(repo);
    rm(path.dirname(attestFile));
  });
  return { repo, attestFile, runDir: path.join(path.dirname(attestFile), "run1") };
}

/** A chore whose detector counts its calls. */
function countingChore(overrides = {}) {
  const calls = { detect: 0 };
  const base = fakeChore();
  const chore = fakeChore({
    detect: async (args) => { calls.detect += 1; return base.detect(args); },
    ...overrides,
  });
  return { chore, calls };
}

/** A builder whose build never settles: the run stops there, as if the process died mid-build. */
function dyingBuilder() {
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  return {
    builder: { name: "dying-builder", build() { started(); return new Promise(() => {}); } },
    started: startedPromise,
  };
}

const go = (repo, attestFile, o = {}) =>
  runChore({
    chore: o.chore ?? fakeChore(),
    repo,
    config: o.config ?? makeConfig(),
    deps: o.deps ?? loopDeps(),
    runId: o.runId ?? "run1",
    attestFile,
    runDir: o.runDir,
  });

const state = (runDir) => JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8"));
const entriesFor = (attestFile, runId = "run1") => readChain(attestFile).filter((e) => e.runId === runId);
const branches = (repo) => gitOk(repo, ["branch", "--list", "nightshift/*"]);

test("a run that dies mid-build resumes: finished steps skipped, build rerun, one attestation", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);

  // First try: dies while the builder runs. Its promise is left pending on purpose.
  const first = countingChore();
  const firstAgents = fakeAgents();
  const dying = dyingBuilder();
  void go(repo, attestFile, { chore: first.chore, deps: loopDeps({ agents: firstAgents, builder: dying.builder }) });
  await dying.started;

  const killed = state(runDir);
  assert.equal(killed.status, "running");
  assert.equal(killed.steps.detect.status, "done");
  assert.equal(killed.steps.triage.status, "done");
  assert.equal(killed.steps.worktree.status, "done");
  assert.equal(killed.steps.setup.status, "done");
  assert.equal(killed.steps.build.status, "running");
  assert.equal(entriesFor(attestFile).length, 0, "nothing is attested before the decision");
  assert.equal(first.calls.detect, 1);
  assert.equal(firstAgents.calls.triage, 1);

  // Second try with the same runId.
  const second = countingChore();
  const agents = fakeAgents();
  const builder = fakeBuilder();
  const r = await go(repo, attestFile, { chore: second.chore, deps: loopDeps({ agents, builder }) });

  assert.equal(r.resumed, true);
  assert.equal(r.runId, "run1");
  assert.equal(r.decision, "accept", r.reason);
  assert.equal(second.calls.detect, 0, "detect is not run again");
  assert.equal(agents.calls.triage, 0, "triage is not run again");
  assert.equal(builder.calls.length, 1, "the interrupted build reruns");
  assert.equal(agents.calls.reviewer, 1);
  assert.equal(agents.calls.reporter, 1);
  assert.ok(r.commit, "the rerun build is committed");

  const after = state(runDir);
  assert.equal(after.status, "done");
  assert.equal(after.resumes, 1);
  assert.equal(after.steps.build.attempts, 2);
  assert.equal(after.steps.detect.attempts, 1);
  assert.equal(after.steps.triage.attempts, 1);

  const log = fs.readFileSync(path.join(runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(log.find((e) => e.event === "process_stopped").step, "build");
  const picked = log.find((e) => e.event === "run_resumed");
  // This chore has no finalize, so that step is not counted.
  assert.deepEqual([picked.step, picked.stepNumber, picked.stepCount], ["build", 5, 13]);

  const entries = entriesFor(attestFile);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].decision, "accept");
  assert.equal(entries[0].commit, r.commit);
  assert.match(await branches(repo), /nightshift\/run1/);

  // Running the finished run again changes nothing and attests nothing new.
  const third = countingChore();
  const agents3 = fakeAgents();
  const builder3 = fakeBuilder();
  const again = await go(repo, attestFile, { chore: third.chore, deps: loopDeps({ agents: agents3, builder: builder3 }) });
  assert.equal(again.resumed, true);
  assert.equal(again.decision, "accept");
  assert.equal(again.commit, r.commit);
  assert.equal(third.calls.detect, 0);
  assert.deepEqual(agents3.calls, { triage: 0, reviewer: 0, reporter: 0 });
  assert.equal(builder3.calls.length, 0);
  assert.equal(entriesFor(attestFile).length, 1);
  assert.equal(readChain(attestFile).length, 1);
  assert.equal(verifyChain(attestFile).ok, true);
});

test("a run record written before a step existed resumes: the absent step is simply not done", async (t) => {
  const { runDir } = await setup(t);
  fs.mkdirSync(runDir, { recursive: true });
  // An older record: no settle step, plus a step name the current list does not know.
  fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify({
    runId: "run1", chore: "fake", status: "running", createdAt: new Date().toISOString(), resumes: 0,
    steps: {
      detect: { status: "done", attempts: 1, result: {} },
      retired: { status: "done", attempts: 1, result: null },
    },
  }));
  const steps = ["detect", "triage", "patch", "settle", "attest"];
  const rec = createRunRecord({ dir: runDir, runId: "run1", chore: "fake", steps });
  assert.equal(rec.resumed, true);
  assert.equal(rec.isDone("settle"), false);
  assert.deepEqual(await rec.step("settle", async () => ({ ok: true })), { ok: true });
  const log = fs.readFileSync(path.join(runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(log.find((e) => e.event === "run_resumed").step, "triage");
});

test("a fresh run reports resumed false", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);
  const r = await go(repo, attestFile);
  assert.equal(r.resumed, false);
  assert.equal(r.runDir, runDir);
  assert.equal(state(runDir).resumes, 0);
});

test("a run that dies after attesting keeps its decision on resume, even with a reviewer that would now approve", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);

  // First try: reviewer rejects, decision attested, then the reporter "dies".
  const refusing = fakeAgents({ approve: false });
  refusing.reporter = async () => { throw new Error("killed during report"); };
  await assert.rejects(go(repo, attestFile, { deps: loopDeps({ agents: refusing }) }), /killed during report/);
  assert.equal(state(runDir).status, "aborted");
  assert.equal(state(runDir).steps.attest.status, "done");
  assert.equal(state(runDir).steps.report.status, "failed");
  assert.equal(entriesFor(attestFile)[0].decision, "reject");

  const approving = fakeAgents({ approve: true });
  const builder = fakeBuilder();
  const r = await go(repo, attestFile, { deps: loopDeps({ agents: approving, builder }) });
  assert.equal(r.resumed, true);
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /review rejected: nope/);
  assert.equal(approving.calls.reviewer, 0, "the reviewer is not asked again");
  assert.equal(builder.calls.length, 0);
  assert.equal(approving.calls.reporter, 1, "the interrupted report reruns");
  assert.equal(entriesFor(attestFile).length, 1);
  assert.equal(state(runDir).status, "done");
  assert.equal(await branches(repo), "", "rejected work stays discarded");
});

test("an attested decision is final even when judging steps are missing from the run record", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);

  const agents = fakeAgents({ approve: false });
  agents.reporter = async () => { throw new Error("killed during report"); };
  await assert.rejects(go(repo, attestFile, { deps: loopDeps({ agents }) }), /killed/);
  const attested = entriesFor(attestFile)[0];
  assert.equal(attested.decision, "reject");

  // Pre-write state.json: the run is "running" and the build and later judging steps were never recorded.
  const s = state(runDir);
  s.status = "running";
  for (const name of ["build", "commit", "gate", "review"]) delete s.steps[name];
  fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(s));

  const builder = fakeBuilder();
  const approving = fakeAgents({ approve: true });
  const r = await go(repo, attestFile, { deps: loopDeps({ agents: approving, builder }) });
  assert.equal(r.resumed, true);
  assert.equal(r.decision, attested.decision);
  assert.equal(r.reason, attested.reason);
  assert.equal(builder.calls.length, 0, "no work is redone once the decision is attested");
  assert.equal(approving.calls.reviewer, 0);
  assert.equal(entriesFor(attestFile).length, 1);
  assert.equal(verifyChain(attestFile).ok, true);
});

test("the commit step records commit null when the builder changed nothing", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);
  const agents = fakeAgents();
  const r = await go(repo, attestFile, { deps: loopDeps({ agents, builder: fakeBuilder({}, true) }) });
  assert.equal(r.decision, "reject");
  assert.equal(r.reason, "the builder changed nothing");
  assert.equal(r.commit, null);
  const commitStep = state(runDir).steps.commit;
  assert.equal(commitStep.status, "done");
  assert.deepEqual(commitStep.result, { commit: null });
  assert.equal(state(runDir).steps.gate, undefined, "no gate without a commit");
  assert.equal(agents.calls.reviewer, 0);
  assert.equal(entriesFor(attestFile)[0].commit, null);
});

test("a run record that belongs to another runId is refused", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);
  await go(repo, attestFile);
  const builder = fakeBuilder();
  await assert.rejects(go(repo, attestFile, { runId: "run2", runDir, deps: loopDeps({ builder }) }), /belongs to run1, not run2/);
  assert.equal(builder.calls.length, 0);
  assert.equal(entriesFor(attestFile, "run2").length, 0);
});

test("an unreadable run record stops the resume before any work", async (t) => {
  const { repo, attestFile, runDir } = await setup(t);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "state.json"), "{not json");
  const { chore, calls } = countingChore();
  await assert.rejects(go(repo, attestFile, { chore }), /run state is unreadable/);
  assert.equal(calls.detect, 0);
  assert.equal(readChain(attestFile).length, 0);
});

test("a resumed run neither settles a proposal twice nor loses the settled state", async (t) => {
  const { repo, attestFile } = await setup(t);
  const calls = [];
  const sonar = {
    analyze: async () => ({ status: "passed", detail: "ok", conditions: [], proposal: { number: 7, url: "https://github.com/example/repo/pull/7", closed: false, branchDeleted: false } }),
    settleProposal: async ({ proposal }) => {
      calls.push(proposal);
      return { ...proposal, closed: true, branchDeleted: true };
    },
  };
  const agents = fakeAgents({ approve: false });
  let fail = true;
  agents.reporter = async () => {
    if (fail) throw new Error("report died");
    return "report.md";
  };
  await assert.rejects(go(repo, attestFile, { deps: loopDeps({ sonar, agents }) }), /report died/);
  fail = false;
  const resumed = await go(repo, attestFile, { deps: loopDeps({ sonar, agents }) });
  assert.equal(resumed.resumed, true);
  assert.equal(calls.length, 1);
  assert.equal(entriesFor(attestFile).length, 1);
  assert.equal(entriesFor(attestFile)[0].proposal.closed, true);
  assert.equal(verifyChain(attestFile).ok, true);
});
