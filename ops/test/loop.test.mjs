import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runChore } from "../harness/loop.mjs";
import { readChain, verifyChain, appendAttestation } from "../harness/attest.mjs";
import { run } from "../harness/util.mjs";
import { gitOk, makeRepo, makeConfig, node, fakeChore, fakeBuilder, fakeAgents, loopDeps, sonarMissing, sonarPassed, tmpFile } from "./helpers.mjs";

const branches = (repo) => gitOk(repo, ["branch", "--list", "nightshift/*"]);
const go = (repo, o = {}) => runChore({ chore: o.chore ?? fakeChore(), repo, config: o.config ?? makeConfig(), deps: o.deps ?? loopDeps(), runId: o.runId ?? "run1", attestFile: o.attestFile });

test("green gate and approving reviewer: accepted, branch kept, attested with the commit", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const r = await go(repo, { attestFile });
  assert.equal(r.decision, "accept");
  assert.match(await branches(repo), /nightshift\/run1/);
  const [entry] = readChain(attestFile);
  assert.equal(entry.decision, "accept");
  assert.equal(entry.commit, r.commit);
  assert.equal(entry.gate.pass, true);
  assert.equal(entry.review.evidence, "art_1");
  assert.equal(verifyChain(attestFile).ok, true);
  // the base branch is untouched
  assert.equal(fs.existsSync(`${repo}/out.txt`), false);
});

test("a proposal from the analyser is recorded and attested; without one it is null", async () => {
  const proposal = { number: 7, url: "https://github.com/example/repo/pull/7", closed: true, branchDeleted: true };
  const proposing = { analyze: async () => ({ ...(await sonarPassed.analyze()), proposal }) };
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar: proposing }) });
  assert.equal(r.proposal.number, 7);
  assert.equal(r.proposal.url, proposal.url);
  assert.deepEqual(readChain(attestFile)[0].proposal, proposal);
  assert.equal(verifyChain(attestFile).ok, true);

  const repo2 = await makeRepo();
  const attestFile2 = tmpFile();
  const plain = await go(repo2, { attestFile: attestFile2 });
  assert.equal(plain.proposal, null);
  assert.equal(readChain(attestFile2)[0].proposal, null);
  assert.equal(verifyChain(attestFile2).ok, true);

  const repo3 = await makeRepo();
  const attestFile3 = tmpFile();
  const rejected = await go(repo3, { attestFile: attestFile3, deps: loopDeps({ sonar: { analyze: async () => ({ status: "unavailable", detail: "x", proposal }) } }) });
  assert.equal(rejected.decision, "reject");
  assert.deepEqual(readChain(attestFile3)[0].proposal, proposal);
  assert.equal(verifyChain(attestFile3).ok, true);
});

test("red tests: rejected, discarded cleanly, reviewer never asked, commit still attested", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const agents = fakeAgents();
  const r = await go(repo, { attestFile, config: makeConfig({ test: node("process.exit(1)") }), deps: loopDeps({ agents }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /gate red: tests/);
  assert.equal(agents.calls.reviewer, 0);
  assert.equal(await branches(repo), "");
  assert.equal(fs.existsSync(`${repo}/.nightshift/wt/run1`), false);
  const [entry] = readChain(attestFile);
  assert.equal(entry.decision, "reject");
  assert.ok(entry.commit, "the discarded commit is still named");
  assert.equal(await gitOk(repo, ["status", "--porcelain"]), "");
});

test("a reviewer cannot overrule a red gate, and a green gate still needs the reviewer", async () => {
  const repo = await makeRepo();
  const approving = fakeAgents({ approve: true });
  const red = await go(repo, { attestFile: tmpFile(), config: makeConfig({ test: node("process.exit(1)") }), deps: loopDeps({ agents: approving }) });
  assert.equal(red.decision, "reject");
  const repo2 = await makeRepo();
  const refusing = fakeAgents({ approve: false });
  const green = await go(repo2, { attestFile: tmpFile(), deps: loopDeps({ agents: refusing }) });
  assert.equal(green.decision, "reject");
  assert.match(green.reason, /review rejected/);
  assert.equal(await branches(repo2), "");
});

test("touching a protected path fails the scope stage", async () => {
  const repo = await makeRepo({ "a.txt": "x\n", "test/t.js": "1\n" });
  const chore = fakeChore({ allowedPaths: () => ["out.txt", "test/t.js"] });
  const r = await go(repo, { chore, attestFile: tmpFile(), deps: loopDeps({ builder: fakeBuilder({ "out.txt": "done\n", "test/t.js": "2\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.gate.stages[0].detail, /protected paths touched: test\/t.js/);
  assert.equal(r.gate.stages.find((s) => s.name === "tests").status, "skipped");
});

test("a change outside the chore's allowed paths is rejected", async () => {
  const repo = await makeRepo();
  const r = await go(repo, { attestFile: tmpFile(), deps: loopDeps({ builder: fakeBuilder({ "out.txt": "done\n", "extra.txt": "x\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.gate.stages[0].detail, /outside the allowed paths: extra.txt/);
});

test("the chore's own check can turn the gate red", async () => {
  const repo = await makeRepo();
  const r = await go(repo, { attestFile: tmpFile(), deps: loopDeps({ builder: fakeBuilder({ "out.txt": "wrong\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /chore:file-says-done/);
});

test("an unavailable analyser fails closed", async () => {
  const repo = await makeRepo();
  const r = await go(repo, { attestFile: tmpFile(), deps: loopDeps({ sonar: sonarMissing }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /static-analysis/);
  assert.equal(r.gate.stages.find((s) => s.name === "static-analysis").status, "unavailable");
});

test("a builder that fails is a rejection with no commit", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const r = await go(repo, { attestFile, deps: loopDeps({ builder: fakeBuilder({}, false) }) });
  assert.equal(r.decision, "reject");
  assert.equal(r.reason, "build-failed");
  assert.equal(readChain(attestFile)[0].commit, null);
  assert.equal(await branches(repo), "");
});

test("a builder that changes nothing is a rejection", async () => {
  const repo = await makeRepo();
  const r = await go(repo, { attestFile: tmpFile(), deps: loopDeps({ builder: fakeBuilder({}, true) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /changed nothing/);
});

// Fails the one git subcommand named, the way a process killed at start-up does: an exit code and no output.
const failingGit = (subcommand) => (cmd, args, options) =>
  cmd === "git" && args[0] === subcommand
    ? Promise.resolve({ code: 3221225794, stdout: "", stderr: "", timedOut: false })
    : run(cmd, args, options);

test("a failing git status reports its exit code and whether it timed out", async () => {
  const repo = await makeRepo();
  const r = await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps(), runId: "run1", attestFile: tmpFile(), run: failingGit("status") });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /git status failed:  \(exit 3221225794, timedOut false\)$/);
});

test("a failing git rev-parse HEAD reports its exit code and whether it timed out", async () => {
  const repo = await makeRepo();
  // The builder changes nothing, so the tree is clean and HEAD is asked for.
  const r = await runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps({ builder: fakeBuilder({}, true) }), runId: "run1", attestFile: tmpFile(), run: failingGit("rev-parse") });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /git rev-parse HEAD failed:  \(exit 3221225794, timedOut false\)$/);
});

test("a broken chain stops the run before any work happens", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  appendAttestation(attestFile, { n: 1 });
  fs.appendFileSync(attestFile, '{"seq":1,"prev":"x","hash":"x"}\n');
  const builder = fakeBuilder();
  await assert.rejects(go(repo, { attestFile, deps: loopDeps({ builder }) }), (e) => e.code === "chain_broken");
  assert.equal(builder.calls.length, 0);
});

test("nothing detected is attested too", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const agents = fakeAgents();
  const r = await go(repo, { attestFile, chore: fakeChore({ detect: async () => [] }), deps: loopDeps({ agents }) });
  assert.equal(r.decision, "nothing-to-do");
  assert.equal(readChain(attestFile)[0].decision, "nothing-to-do");
});

test("runs chain together: the second attestation links to the first", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  await go(repo, { attestFile, runId: "a" });
  await go(repo, { attestFile, runId: "b", config: makeConfig({ test: node("process.exit(1)") }) });
  const chain = readChain(attestFile);
  assert.equal(chain[1].prev, chain[0].hash);
  assert.equal(verifyChain(attestFile).length, 2);
});

test("an invalid chore is refused", async () => {
  const repo = await makeRepo();
  await assert.rejects(go(repo, { chore: { name: "Bad Name" }, attestFile: tmpFile() }), /invalid chore/);
});

test("a chore's finalize step runs after the builder and before the gate", async () => {
  const repo = await makeRepo();
  const order = [];
  const chore = fakeChore({
    finalize: async ({ wt }) => { order.push("finalize"); fs.writeFileSync(`${wt.path}/out.txt`, "done\n"); return { ok: true }; }
  });
  const builder = { name: "b", async build() { order.push("build"); return { ok: true, attempts: [{ attempt: 1, code: 0 }] }; } };
  const r = await go(repo, { chore, attestFile: tmpFile(), deps: loopDeps({ builder }) });
  assert.deepEqual(order, ["build", "finalize"]);
  assert.equal(r.decision, "accept", r.reason);
});

test("a failing finalize is a rejection with its reason", async () => {
  const repo = await makeRepo();
  const chore = fakeChore({ finalize: async () => ({ ok: false, detail: "ETARGET" }) });
  const r = await go(repo, { chore, attestFile: tmpFile() });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /finalize failed: ETARGET/);
  assert.equal((await branches(repo)), "");
});

// ---- a pull request the analysis left open (prompt 148) ----

const OPEN = { number: 7, url: "https://github.com/example/repo/pull/7", closed: false, branchDeleted: false };
const SETTLED = { ...OPEN, closed: true, branchDeleted: true };

/** An analyser that passes and leaves a pull request open; settleProposal records its calls. */
function keepingSonar({ settle } = {}) {
  const calls = [];
  return {
    calls,
    analyze: async () => ({ ...(await sonarPassed.analyze()), proposal: { ...OPEN } }),
    settleProposal: settle ?? (async (args) => {
      calls.push(args);
      return { ...SETTLED };
    }),
  };
}

test("an accepted change leaves the pull request open and never settles it", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar();
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar }) });
  assert.equal(r.decision, "accept");
  assert.equal(sonar.calls.length, 0);
  assert.deepEqual(readChain(attestFile)[0].proposal, OPEN);
  assert.equal(verifyChain(attestFile).ok, true);
});

test("a later red stage settles the pull request before the attestation", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar();
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, builder: fakeBuilder({ "out.txt": "wrong\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.equal(sonar.calls.length, 1);
  assert.deepEqual(sonar.calls[0].proposal, OPEN);
  assert.equal(sonar.calls[0].wt.branch, "nightshift/run1");
  assert.deepEqual(readChain(attestFile)[0].proposal, SETTLED);
  assert.equal(verifyChain(attestFile).ok, true);
});

test("a reviewer rejection settles the pull request", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar();
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, agents: fakeAgents({ approve: false }) }) });
  assert.equal(r.decision, "reject");
  assert.match(r.reason, /review rejected/);
  assert.equal(sonar.calls.length, 1);
  assert.deepEqual(readChain(attestFile)[0].proposal, SETTLED);
  assert.equal(verifyChain(attestFile).ok, true);
});

test("an early rejection after the proposal settles it too", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar();
  const agents = fakeAgents();
  agents.reviewer = async () => { throw new Error("reviewer down"); };
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, agents }) });
  assert.equal(r.decision, "reject");
  assert.equal(sonar.calls.length, 1);
  assert.deepEqual(readChain(attestFile)[0].proposal, SETTLED);
});

test("no proposal: settleProposal is never called", async () => {
  const repo = await makeRepo();
  let called = 0;
  const sonar = { analyze: sonarPassed.analyze, settleProposal: async () => { called += 1; return SETTLED; } };
  const r = await go(repo, { attestFile: tmpFile(), deps: loopDeps({ sonar, builder: fakeBuilder({ "out.txt": "wrong\n" }) }) });
  assert.equal(r.decision, "reject");
  assert.equal(r.proposal, null);
  assert.equal(called, 0);
});

test("a settle that throws keeps the decision and the proposal, and says so", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar({ settle: async () => { throw new Error("boom"); } });
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, agents: fakeAgents({ approve: false }) }) });
  assert.equal(r.decision, "reject");
  const [entry] = readChain(attestFile);
  assert.deepEqual(entry.proposal, OPEN);
  assert.ok(r.skipped.some((s) => s.reason === "proposal could not be settled"));
  assert.equal(entry.proposal.closed, false);
  const log = fs.readFileSync(path.join(r.runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.event === "proposal_settle_failed" && e.number === OPEN.number));
  assert.equal(verifyChain(attestFile).ok, true);
});

// ---- review fixes (prompt 151) ----

/** An analyser that passes, leaves a pull request open, and breaks the attestation chain before the attest step. */
function chainBreakingSonar(attestFile, { settle }) {
  return {
    analyze: async () => {
      fs.appendFileSync(attestFile, '{"seq":1,"prev":"x","hash":"x"}\n');
      return { ...(await sonarPassed.analyze()), proposal: { ...OPEN } };
    },
    settleProposal: settle,
  };
}

function orderedSettle(order, { throws = false } = {}) {
  return async () => {
    order.push("close");
    if (throws) throw new Error("boom");
    order.push("delete");
    return { ...SETTLED };
  };
}

test("a chain that breaks at attest time closes the accepted proposal, close before delete, and rethrows the original", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  appendAttestation(attestFile, { n: 1 });
  const order = [];
  const sonar = chainBreakingSonar(attestFile, { settle: orderedSettle(order) });
  await assert.rejects(go(repo, { attestFile, deps: loopDeps({ sonar }) }), (e) => e.code === "chain_broken" && /chain is broken/.test(e.message));
  assert.deepEqual(order, ["close", "delete"]);
});

test("a settle that throws while the chain is broken never replaces the original error", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  appendAttestation(attestFile, { n: 1 });
  const order = [];
  const sonar = chainBreakingSonar(attestFile, { settle: orderedSettle(order, { throws: true }) });
  await assert.rejects(go(repo, { attestFile, deps: loopDeps({ sonar }) }), (e) => e.code === "chain_broken");
  assert.deepEqual(order, ["close"]);
});

test("a resumable attest failure does not close the accepted proposal", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  const sonar = keepingSonar();
  // Only the append of the attestation fails; the run log keeps its clock.
  const now = () => {
    if (new Error().stack.includes("appendAttestation")) throw new Error("clock failed");
    return new Date().toISOString();
  };
  await assert.rejects(
    runChore({ chore: fakeChore(), repo, config: makeConfig(), deps: loopDeps({ sonar }), runId: "run1", attestFile, now }),
    (e) => e.message === "clock failed" && e.code === undefined,
  );
  assert.equal(sonar.calls.length, 0);
});

const readLog = (r) => fs.readFileSync(path.join(r.runDir, "log.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const PARTIAL = { ...OPEN, closed: false, branchDeleted: true };

test("a settle that stays partial is logged, noted and attested as it was confirmed", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  let calls = 0;
  const sonar = keepingSonar({ settle: async () => { calls += 1; return { ...PARTIAL }; } });
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, agents: fakeAgents({ approve: false }) }) });
  assert.equal(r.decision, "reject");
  assert.equal(calls, 2);
  assert.equal(readChain(attestFile)[0].proposal.closed, false);
  assert.ok(r.skipped.some((s) => s.reason === "proposal could not be settled"));
  assert.ok(readLog(r).some((e) => e.event === "proposal_settle_failed" && e.number === OPEN.number));
});

test("a settle that fails once and then succeeds is fully settled, with no event and no note", async () => {
  const repo = await makeRepo();
  const attestFile = tmpFile();
  let calls = 0;
  const sonar = keepingSonar({ settle: async () => { calls += 1; return calls === 1 ? { ...PARTIAL } : { ...SETTLED }; } });
  const r = await go(repo, { attestFile, deps: loopDeps({ sonar, agents: fakeAgents({ approve: false }) }) });
  assert.equal(calls, 2);
  assert.deepEqual(readChain(attestFile)[0].proposal, SETTLED);
  assert.ok(!r.skipped.some((s) => s.reason === "proposal could not be settled"));
  assert.ok(!readLog(r).some((e) => e.event === "proposal_settle_failed"));
});

test("a fully settled first call is made exactly once", async () => {
  const repo = await makeRepo();
  const sonar = keepingSonar();
  await go(repo, { attestFile: tmpFile(), deps: loopDeps({ sonar, agents: fakeAgents({ approve: false }) }) });
  assert.equal(sonar.calls.length, 1);
});
