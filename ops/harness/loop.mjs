import fs from "node:fs";
import path from "node:path";
import { appendAttestation, verifyChain, readChain } from "./attest.mjs";
import { validateChore, validateCandidate } from "./chore.mjs";
import { runGate } from "./gate.mjs";
import { capturePatch } from "./patch.mjs";
import { createWorktree, changedFiles, commitAll, discard, keepBranch } from "./worktree.mjs";
import { createRunRecord } from "./runrecord.mjs";
import { run as defaultRun } from "./util.mjs";

/*
 * Decision rule:
 *   red gate        -> reject; the reviewer is not asked and cannot overrule it
 *   green gate      -> the reviewer must also approve
 *   anything throws -> reject and discard
 * Rejected work is discarded: its worktree and branch are removed. Accepted work stays on its
 * branch for a human to review. The base branch is never touched.
 *
 * Every stage is a checkpointed step, so a killed run can be started again with the same runId:
 * finished steps are read back from the run record, and the interrupted one reruns from its start.
 */

const DETAIL_LIMIT = 600;
const REASON_LINE_LIMIT = 300;
const STDERR_TAIL_LIMIT = 300;

export async function runChore({
  chore,
  repo,
  config,
  deps,
  runId,
  attestFile,
  runDir,
  now = () => new Date().toISOString(),
  run = defaultRun,
}) {
  const problems = validateChore(chore);
  if (problems.length) throw new Error(`invalid chore: ${problems.join("; ")}`);

  const dir = runDir ?? path.join(path.dirname(attestFile), runId);
  const rec = createRunRecord({ dir, runId, chore: chore.name, now });
  try {
    const record = await runSteps({ chore, repo, config, deps, runId, attestFile, now, run, rec, dir });
    rec.finish("done", { decision: record.decision, reason: record.reason, ...pickDecided(record) });
    return { ...record, resumed: rec.resumed, runDir: dir };
  } catch (error) {
    try {
      rec.finish("aborted", { error: String(error?.message ?? error) });
    } catch {
      // The original error matters more than failing to record it.
    }
    throw error;
  }
}

async function runSteps({ chore, repo, config, deps, runId, attestFile, now, run, rec, dir }) {
  const { agents, builder, sonar, env } = deps;

  const chain = verifyChain(attestFile);
  if (!chain.ok) {
    const error = new Error(`attestation chain is broken: ${chain.error}`);
    error.code = "chain_broken";
    throw error;
  }

  const findEntry = () => readChain(attestFile).find((entry) => entry.runId === runId);
  // Set when an interrupted earlier try already attested its decision. That decision is final.
  const settled = rec.resumed ? findEntry() : undefined;

  const detected = await rec.step("detect", async () => {
    const found = await chore.detect({ repo, env, now, run });
    const invalid = found.flatMap((c) => validateCandidate(c).map((p) => `${c?.id ?? "?"}: ${p}`));
    if (invalid.length) throw new Error(`chore ${chore.name} produced invalid candidates: ${invalid.join("; ")}`);
    return found;
  });

  const record = {
    runId,
    chore: chore.name,
    detected: detected.length,
    candidate: null,
    decision: null,
    reason: null,
    gate: null,
    commit: null,
    patch: null,
    branch: null,
    skipped: [],
    builder: null,
    review: null,
  };
  let wt = null;

  const triage = await rec.step("triage", async () => {
    const result = await agents.triage({ chore: chore.name, candidates: detected });
    return { pick: result.pick ?? null, skipped: result.skipped ?? [], ...whoDecided(result) };
  });
  record.skipped = triage.skipped;
  Object.assign(record, decidedFields("triage", triage));
  if (record.triageDecidedBy) rec.log("decided_by", { role: "triage", ...whoDecided(triage) });
  const candidate = triage.pick;

  if (!candidate) {
    const empty = detected.length === 0;
    return conclude({
      decision: empty ? "nothing-to-do" : "all-skipped",
      reason: empty ? "the detector found nothing" : "triage skipped every candidate",
    });
  }

  record.candidate = candidate;
  let verdict;
  try {
    verdict = await judge();
  } catch (error) {
    if (error?.code === "chain_broken") {
      if (wt) await discard(repo, wt, env);
      throw error;
    }
    verdict = reject(`error: ${error?.message ?? error}`);
  }
  return conclude(settled ? { decision: settled.decision, reason: settled.reason } : verdict);

  // A step that threw is not stored as done, so a resume would run it again. Once the decision
  // is attested, that could only contradict it.
  function judgingStep(name, fn) {
    if (settled && !rec.isDone(name)) throw new Error("the decision was already attested");
    return rec.step(name, fn);
  }

  // Runs the work and its checks; returns the decision, or throws when a step does.
  async function judge() {
    wt = await judgingStep("worktree", async () => {
      const leftover = path.join(repo, ".nightshift", "wt", runId);
      if (fs.existsSync(leftover)) {
        await discard(repo, { path: leftover, branch: `nightshift/${runId}` }, env);
      }
      const made = await createWorktree({ repo, runId, env });
      return { path: made.path, branch: made.branch, baseCommit: made.baseCommit };
    });
    record.branch = wt.branch;
    // Stored results must not lead to accepting work that has since been removed.
    if (!settled && !fs.existsSync(wt.path)) throw new Error("the worktree of this run no longer exists");

    await judgingStep("setup", async () => {
      const setup = await run(config.install.cmd, config.install.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      if (setup.code !== 0) throw new Error(`setup failed in worktree: ${setup.stderr.slice(-STDERR_TAIL_LIMIT)}`);
      return { ok: true };
    });

    const built = await judgingStep("build", async () => {
      const result = await builder.build({ prompt: chore.prompt(candidate), cwd: wt.path });
      return { name: builder.name, ok: Boolean(result.ok), attempts: result.attempts ?? [] };
    });
    record.builder = { name: built.name, attempts: built.attempts };
    if (!built.ok) return reject("build-failed");

    if (typeof chore.finalize === "function") {
      const fin = await judgingStep("finalize", async () => {
        const result = await chore.finalize({ wt, env, run, candidate });
        return { ok: result?.ok !== false, detail: result?.detail ?? null };
      });
      if (!fin.ok) return reject(`error: finalize failed: ${fin.detail ?? "no detail"}`);
    }

    // Freeze the change as a commit before judging it, so the attestation can name it.
    const freeze = async () => {
      const status = await run("git", ["status", "--porcelain"], { cwd: wt.path, env });
      if (status.code !== 0) throw new Error(`git status failed: ${status.stderr.trim()} (exit ${status.code}, timedOut ${status.timedOut === true})`);
      // Covers edits left on top of a commit the builder made: the gate would judge them too.
      if (status.stdout.trim()) {
        return { commit: await commitAll(wt, `nightshift(${chore.name}): ${candidate.title}`, env) };
      }

      const head = await run("git", ["rev-parse", "HEAD"], { cwd: wt.path, env });
      if (head.code !== 0) throw new Error(`git rev-parse HEAD failed: ${head.stderr.trim()} (exit ${head.code}, timedOut ${head.timedOut === true})`);
      const headCommit = head.stdout.trim();
      // Everything is already committed, as after an interrupted earlier try.
      return { commit: headCommit !== wt.baseCommit ? headCommit : null };
    };
    // Logged inside the step, so a resume that skips the step does not repeat the event. A step killed after
    // the log and before its state is saved runs again, and then the event appears twice.
    const { commit } = await judgingStep("commit", async () => {
      const frozen = await freeze();
      if (frozen.commit) rec.log("change_committed", { commit: frozen.commit });
      return frozen;
    });
    record.commit = commit;
    if (!commit) return reject("the builder changed nothing");

    const gate = await judgingStep("gate", () => runGate({ wt, config, chore, candidate, env, sonar, run, now }));
    record.gate = gate;
    if (!gate.pass) {
      const failed = gate.stages.filter((s) => s.status !== "passed" && s.status !== "skipped");
      const why = failed.map((s) => `${s.name} [${s.status}] ${firstLine(s.detail)}`);
      return reject(`gate red: ${why.join(" | ")}`);
    }

    const review = await judgingStep("review", async () => {
      const diffResult = await run("git", ["diff", `${wt.baseCommit}..HEAD`], { cwd: wt.path, env });
      return agents.reviewer({
        chore: chore.name,
        candidate,
        files: gate.files,
        diff: diffResult.stdout,
        gate,
      });
    });
    record.review = review;
    Object.assign(record, decidedFields("review", review));
    if (record.reviewDecidedBy) rec.log("decided_by", { role: "review", ...whoDecided(review) });
    if (!review.approve) return reject(`review rejected: ${review.reason}`);
    return { decision: "accept", reason: review.reason };
  }

  // The tail of every run. Failures here propagate: they must not change a decision already made.
  async function conclude({ decision, reason }) {
    record.decision = decision;
    record.reason = reason;

    // Keep the change while the worktree still exists. A run attested without this step cannot gain one.
    if (settled && !rec.isDone("patch")) {
      record.patch = settled.patch ?? null;
    } else if (record.commit) {
      const kept = await rec.step("patch", async () => ({
        patch: await capturePatch({ wt, commit: record.commit, runDir: dir, env, run }),
      }));
      record.patch = kept.patch;
    }

    // Attest while the commit still exists, then dispose of the work.
    try {
      record.attestation = await rec.step("attest", () => {
        const entry = findEntry() ?? appendAttestation(attestFile, { runId, chore: chore.name, ...attestationFields(record, wt) }, now);
        // Only after the entry exists, so the log never claims an append that failed.
        rec.log("decision_recorded", { decision });
        return entry;
      });
    } catch (error) {
      if (error?.code === "chain_broken" && wt) await discard(repo, wt, env);
      throw error;
    }

    if (wt) {
      await rec.step("dispose", async () => {
        if (decision === "accept") await keepBranch(repo, wt, env);
        else await discard(repo, wt, env);
        rec.log(decision === "accept" ? "branch_kept" : "tree_restored", { decision });
        return { disposed: true };
      });
    }

    record.report = await rec.step("report", () => agents.reporter({ record }));
    return record;
  }
}

function reject(reason) {
  return { decision: "reject", reason };
}

// Who made a decision, as an agent reported it: decidedBy, model and fallbackReason when present.
function whoDecided(result) {
  const out = {};
  for (const key of ["decidedBy", "model", "fallbackReason"]) {
    if (typeof result?.[key] === "string" && result[key] !== "") out[key] = result[key];
  }
  return out;
}

const DECIDED_KEYS = ["triageDecidedBy", "triageModel", "fallbackReason", "reviewDecidedBy", "reviewModel", "reviewFallbackReason"];

// The generic record fields for one role. The triage fallback is plain "fallbackReason"; the review's is prefixed.
function decidedFields(role, result) {
  const who = whoDecided(result);
  const out = {};
  if (who.decidedBy) out[`${role}DecidedBy`] = who.decidedBy;
  if (who.model) out[`${role}Model`] = who.model;
  if (who.fallbackReason) out[role === "triage" ? "fallbackReason" : `${role}FallbackReason`] = who.fallbackReason;
  return out;
}

function pickDecided(record) {
  const out = {};
  for (const key of DECIDED_KEYS) if (record[key] !== undefined) out[key] = record[key];
  return out;
}

function attestationFields(record, wt) {
  const fields = baseAttestationFields(record, wt);
  return { ...fields, ...pickDecided(record) };
}

function baseAttestationFields(record, wt) {
  const { candidate, decision, reason, commit, gate, review, builder } = record;
  if (!candidate) return { decision, reason, skipped: record.skipped, gate: null, commit: null, patch: null };
  return {
    candidate: { id: candidate.id, key: candidate.key, family: candidate.family, title: candidate.title },
    baseCommit: wt?.baseCommit ?? null,
    commit,
    patch: record.patch,
    branch: decision === "accept" && wt ? wt.branch : null,
    gate: gate ? summarizeGate(gate) : null,
    decision,
    reason,
    review: review ? { approve: review.approve, reason: review.reason, evidence: review.evidence ?? null } : null,
    builder: builder ? { name: builder.name, attempts: builder.attempts.length } : null,
  };
}

function firstLine(text) {
  return String(text ?? "").split("\n")[0].slice(0, REASON_LINE_LIMIT);
}

// Gate summary for the attestation: stage detail is kept only where a stage did not pass or get skipped.
function summarizeGate(gate) {
  return {
    pass: gate.pass,
    digest: gate.digest,
    stages: gate.stages.map((s) => {
      const base = { name: s.name, status: s.status };
      if (s.status === "passed" || s.status === "skipped") return base;
      return { ...base, detail: String(s.detail ?? "").slice(0, DETAIL_LIMIT) };
    }),
  };
}
