import { appendAttestation, verifyChain } from "./attest.mjs";
import { validateChore, validateCandidate } from "./chore.mjs";
import { runGate } from "./gate.mjs";
import { createWorktree, changedFiles, commitAll, discard, keepBranch } from "./worktree.mjs";
import { run as defaultRun } from "./util.mjs";

/**
 * The loop: detect, triage, propose, build, verify, decide, attest.
 * It is chore-agnostic: everything specific arrives through the chore object.
 * Decision rule, in full:
 *   red gate            -> reject (the reviewer is not asked and cannot overrule it)
 *   green gate          -> the reviewer must also approve
 *   anything throws     -> reject and discard
 * Rejected work is discarded: worktree and branch are removed. Accepted work stays on its branch
 * for a human to merge; the loop never touches the base branch.
 */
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

  // detect
  const detected = await chore.detect({ repo, env, now, run });
  const invalid = detected.flatMap((c) => validateCandidate(c).map((p) => `${c?.id ?? "?"}: ${p}`));
  if (invalid.length) throw new Error(`chore ${chore.name} produced invalid candidates: ${invalid.join("; ")}`);

  const record = { runId, chore: chore.name, detected: detected.length, candidate: null, decision: null, reason: null, gate: null, commit: null, branch: null, skipped: [], builder: null, review: null };

  // triage (Omega agent)
  const triage = await agents.triage({ chore: chore.name, candidates: detected });
  record.skipped = triage.skipped;
  if (!triage.pick) {
    record.decision = detected.length === 0 ? "nothing-to-do" : "all-skipped";
    record.reason = detected.length === 0 ? "the detector found nothing" : "triage skipped every candidate";
    record.attestation = attest({ decision: record.decision, reason: record.reason, skipped: triage.skipped, gate: null, commit: null });
    record.report = await agents.reporter({ record });
    return record;
  }
  const candidate = triage.pick;
  record.candidate = candidate;

  let wt = null;
  const baseFields = () => ({ candidate: { id: candidate.id, key: candidate.key, family: candidate.family, title: candidate.title }, baseCommit: wt?.baseCommit ?? null });
  try {
    wt = await createWorktree({ repo, runId, env });
    record.branch = wt.branch;

    // propose + build
    const setup = await run(config.install.cmd, config.install.args, { cwd: wt.path, env, timeoutMs: config.stepTimeoutMs });
    if (setup.code !== 0) throw new Error(`setup failed in worktree: ${setup.stderr.slice(-300)}`);
    const built = await builder.build({ prompt: chore.prompt(candidate), cwd: wt.path });
    record.builder = { name: builder.name, attempts: built.attempts };
    if (!built.ok) return await finish("reject", "build-failed", null);

    // optional mechanical step the chore may define (regenerating derived files). It is not a source
    // of the change: whatever it produces is judged by the same gate.
    if (typeof chore.finalize === "function") {
      const fin = await chore.finalize({ wt, env, run, candidate });
      if (fin && fin.ok === false) return await finish("reject", `error: finalize failed: ${fin.detail ?? "no detail"}`, null);
    }

    // freeze the change as a commit before judging it, so the attestation can name it
    const preview = await changedFiles(wt, env);
    if (preview.length === 0) return await finish("reject", "the builder changed nothing", null);
    record.commit = await commitAll(wt, `nightshift(${chore.name}): ${candidate.title}`, env);

    // verify
    const gate = await runGate({ wt, config, chore, candidate, env, sonar, run, now });
    record.gate = gate;
    if (!gate.pass) {
      const failed = gate.stages.filter((s) => s.status !== "passed" && s.status !== "skipped");
      const why = failed.map((s) => `${s.name} [${s.status}] ${s.detail.split("\n")[0].slice(0, 300)}`);
      return await finish("reject", `gate red: ${why.join(" | ")}`, null);
    }

    // review (Omega agent): only consulted on a green gate, and can only add a rejection
    const diff = await commitDiff(wt, run, env);
    const review = await agents.reviewer({ chore: chore.name, candidate, files: gate.files, diff, gate });
    record.review = review;
    if (!review.approve) return await finish("reject", `review rejected: ${review.reason}`, review);
    return await finish("accept", review.reason, review);
  } catch (error) {
    if (error.code === "chain_broken") {
      if (wt) await discard(repo, wt, env);
      throw error;
    }
    return await finish("reject", `error: ${error.message}`, null);
  }

  async function finish(decision, reason, review) {
    record.decision = decision;
    record.reason = reason;
    // attest while the commit still exists, then dispose of the work
    record.attestation = attest({
      ...baseFields(),
      commit: record.commit,
      branch: decision === "accept" ? wt?.branch : null,
      gate: record.gate ? { pass: record.gate.pass, digest: record.gate.digest, stages: record.gate.stages.map((s) => ({ name: s.name, status: s.status, ...(s.status === "passed" || s.status === "skipped" ? {} : { detail: s.detail.slice(0, 600) }) })) } : null,
      decision,
      reason,
      review: review ? { approve: review.approve, reason: review.reason, evidence: review.evidence ?? null } : null,
      builder: record.builder ? { name: record.builder.name, attempts: record.builder.attempts.length } : null
    });
    if (wt) {
      if (decision === "accept") await keepBranch(repo, wt, env);
      else await discard(repo, wt, env);
    }
    record.report = await agents.reporter({ record });
    return record;
  }
}

async function commitDiff(wt, run, env) {
  const r = await run("git", ["diff", `${wt.baseCommit}..HEAD`], { cwd: wt.path, env });
  return r.stdout;
}
