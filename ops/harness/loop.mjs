import { appendAttestation, verifyChain } from "./attest.mjs";
import { validateChore, validateCandidate } from "./chore.mjs";
import { runGate } from "./gate.mjs";
import { createWorktree, changedFiles, commitAll, discard, keepBranch } from "./worktree.mjs";
import { run as defaultRun } from "./util.mjs";

/*
 * Decision rule:
 *   red gate        -> reject; the reviewer is not asked and cannot overrule it
 *   green gate      -> the reviewer must also approve
 *   anything throws -> reject and discard
 * Rejected work is discarded: its worktree and branch are removed. Accepted work stays on its
 * branch for a human to review. The base branch is never touched.
 */

const DETAIL_LIMIT = 600;
const REASON_LINE_LIMIT = 300;
const STDERR_TAIL_LIMIT = 300;

export async function runChore({ chore, repo, config, deps, runId, attestFile, now = () => new Date().toISOString(), run = defaultRun }) {
  const problems = validateChore(chore);
  if (problems.length) throw new Error(`invalid chore: ${problems.join("; ")}`);

  const { agents, builder, sonar, env } = deps;
  const attest = (fields) => appendAttestation(attestFile, { runId, chore: chore.name, ...fields }, now);

  const chain = verifyChain(attestFile);
  if (!chain.ok) {
    const error = new Error(`attestation chain is broken: ${chain.error}`);
    error.code = "chain_broken";
    throw error;
  }

  const detected = await chore.detect({ repo, env, now, run });
  const invalid = detected.flatMap((c) => validateCandidate(c).map((p) => `${c?.id ?? "?"}: ${p}`));
  if (invalid.length) throw new Error(`chore ${chore.name} produced invalid candidates: ${invalid.join("; ")}`);

  const record = {
    runId,
    chore: chore.name,
    detected: detected.length,
    candidate: null,
    decision: null,
    reason: null,
    gate: null,
    commit: null,
    branch: null,
    skipped: [],
    builder: null,
    review: null,
  };

  const triage = await agents.triage({ chore: chore.name, candidates: detected });
  record.skipped = triage.skipped ?? [];
  if (!triage.pick) {
    record.decision = detected.length === 0 ? "nothing-to-do" : "all-skipped";
    record.reason = detected.length === 0 ? "the detector found nothing" : "triage skipped every candidate";
    record.attestation = attest({
      decision: record.decision,
      reason: record.reason,
      skipped: record.skipped,
      gate: null,
      commit: null,
    });
    record.report = await agents.reporter({ record });
    return record;
  }

  const candidate = triage.pick;
  record.candidate = candidate;
  let wt = null;

  try {
    wt = await createWorktree({ repo, runId, env });
    record.branch = wt.branch;

    const setup = await run(config.install.cmd, config.install.args, {
      cwd: wt.path,
      env,
      timeoutMs: config.stepTimeoutMs,
    });
    if (setup.code !== 0) throw new Error(`setup failed in worktree: ${setup.stderr.slice(-STDERR_TAIL_LIMIT)}`);

    const built = await builder.build({ prompt: chore.prompt(candidate), cwd: wt.path });
    record.builder = { name: builder.name, attempts: built.attempts ?? [] };
    if (!built.ok) return await finish("reject", "build-failed", null);

    if (typeof chore.finalize === "function") {
      const fin = await chore.finalize({ wt, env, run, candidate });
      if (fin && fin.ok === false) {
        return await finish("reject", `error: finalize failed: ${fin.detail ?? "no detail"}`, null);
      }
    }

    // Freeze the change as a commit before judging it, so the attestation can name it.
    const changed = await changedFiles(wt, env);
    if (changed.length === 0) return await finish("reject", "the builder changed nothing", null);
    record.commit = await commitAll(wt, `nightshift(${chore.name}): ${candidate.title}`, env);

    const gate = await runGate({ wt, config, chore, candidate, env, sonar, run, now });
    record.gate = gate;
    if (!gate.pass) {
      const failed = gate.stages.filter((s) => s.status !== "passed" && s.status !== "skipped");
      const why = failed.map((s) => `${s.name} [${s.status}] ${firstLine(s.detail)}`);
      return await finish("reject", `gate red: ${why.join(" | ")}`, null);
    }

    const diffResult = await run("git", ["diff", `${wt.baseCommit}..HEAD`], { cwd: wt.path, env });
    const review = await agents.reviewer({
      chore: chore.name,
      candidate,
      files: gate.files,
      diff: diffResult.stdout,
      gate,
    });
    record.review = review;
    if (!review.approve) return await finish("reject", `review rejected: ${review.reason}`, review);
    return await finish("accept", review.reason, review);
  } catch (error) {
    if (error.code === "chain_broken") {
      if (wt) await discard(repo, wt, env);
      throw error;
    }
    // Disposal already happened inside finish; a later failure (e.g. the reporter) must not undo it.
    if (record.attestation) throw error;
    return await finish("reject", `error: ${error.message}`, null);
  }

  async function finish(decision, reason, review) {
    record.decision = decision;
    record.reason = reason;

    // Attest while the commit still exists, then dispose of the work.
    record.attestation = attest({
      candidate: { id: candidate.id, key: candidate.key, family: candidate.family, title: candidate.title },
      baseCommit: wt?.baseCommit ?? null,
      commit: record.commit,
      branch: decision === "accept" && wt ? wt.branch : null,
      gate: record.gate ? summarizeGate(record.gate) : null,
      decision,
      reason,
      review: review ? { approve: review.approve, reason: review.reason, evidence: review.evidence ?? null } : null,
      builder: record.builder ? { name: record.builder.name, attempts: record.builder.attempts.length } : null,
    });

    if (wt) {
      if (decision === "accept") await keepBranch(repo, wt, env);
      else await discard(repo, wt, env);
    }

    record.report = await agents.reporter({ record });
    return record;
  }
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
