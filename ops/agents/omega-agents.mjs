import "./win-fsync-shim.mjs";
import fs from "node:fs";
import path from "node:path";
import { defineHarness } from "@future-agi/omega-sdk";
import { sha256 } from "../harness/util.mjs";

const SOCIETY = "nightshift";

/**
 * The three agents are Omega agent processes on one durable harness (rootDir on disk).
 * What makes them more than functions:
 *  - each invocation is a governed process: budgeted, logged, recorded in Omega's process table
 *  - each role owns a stable memory scope in Omega's event log. It outlives the process and the run,
 *    so a lesson the reporter writes tonight is read by triage and the reviewer tomorrow
 *  - the reviewer stores its evidence as an Omega artifact; the attestation cites that artifact id
 * The decision rules below are deterministic. No model is called: none is configured (no API
 * credits), and a 7B local model is not trusted to veto a gate. The top-level notes say so.
 */
export async function startOmega({ rootDir, limits = {} }) {
  const maxFiles = limits.maxFiles ?? 6;
  const maxDiffLines = limits.maxDiffLines ?? 200;
  fs.mkdirSync(rootDir, { recursive: true });
  const harness = await defineHarness({ name: "nightshift", rootDir, sandbox: "local" }).start();

  const scopes = {};
  const memory = (role) => {
    scopes[role] ??= harness.os.contracts.createMemoryScopeRef({ id: `agent:${role}`, scope: "society", societyId: SOCIETY });
    const scope = scopes[role];
    const view = harness.defineMemoryView({ id: `${role}-view`, scope });
    return {
      recall: () => view.entries().map((e) => ({ kind: e.kind, text: e.text, data: e.data ?? {}, at: e.recordedAt })),
      remember: (kind, text, data, tags = []) =>
        harness.os.memory.append({ kind, scope, producer: { id: role, source: "runtime" }, content: { text, data }, tags })
    };
  };

  /** Run `fn` as a governed Omega agent process. */
  async function asProcess(role, duty, fn) {
    const proc = harness.defineAgentProcess({
      name: role,
      duty,
      scopes: [`memory:agent:${role}`],
      societyId: SOCIETY,
      budget: { maxWallMs: 120_000 },
      main: async (ctx) => {
        ctx.log(`${role} started`);
        return fn(ctx, memory(role));
      }
    });
    const result = await proc.start();
    if (result.error) throw result.error;
    return result.value;
  }

  const outcomes = () => memory("triage").recall().filter((m) => m.data?.type === "outcome");

  return {
    harness,
    memory,

    /** Pick what to work on. Reads past outcomes written by the reporter. */
    triage: ({ chore, candidates }) =>
      asProcess("triage", "choose the next candidate, skipping proposals that already failed", async (ctx, mem) => {
        const past = outcomes().filter((o) => o.data.chore === chore);
        const rejectedFor = (key, retryable) => past.filter((o) => o.data.key === key && o.data.decision === "reject" && Boolean(o.data.retryable) === retryable).length;
        const familyRejects = (family) => past.filter((o) => o.data.family === family && o.data.decision === "reject").length;
        const skipped = [];
        const kept = [];
        for (const c of candidates) {
          if (rejectedFor(c.key, false) >= 1) skipped.push({ id: c.id, reason: "this exact proposal was rejected on an earlier run" });
          else if (rejectedFor(c.key, true) >= 3) skipped.push({ id: c.id, reason: "the builder failed on this proposal three times" });
          else kept.push(c);
        }
        kept.sort((a, b) => familyRejects(a.family) - familyRejects(b.family) || (b.priority ?? 0) - (a.priority ?? 0) || a.id.localeCompare(b.id));
        const pick = kept[0] ?? null;
        ctx.log("triage", { candidates: candidates.length, skipped: skipped.length, pick: pick?.id ?? null });
        mem.remember("observe", `triage saw ${candidates.length} candidates, picked ${pick?.id ?? "none"}`, { type: "triage", chore, picked: pick?.id ?? null, skipped: skipped.length });
        return { pick, order: kept, skipped };
      }),

    /** Second opinion on a change that already passed the gate. It can only add a rejection. */
    reviewer: ({ chore, candidate, files, diff, gate }) =>
      asProcess("reviewer", "reject a green-gate change that is too large, repeats a rejected diff, or leaks a secret", async (ctx, mem) => {
        const changed = diff.split(/\r?\n/).filter((l) => /^[+-][^+-]/.test(l));
        const fingerprint = sha256(changed.join("\n")).slice(0, 16);
        const seen = mem.recall().some((m) => m.data?.type === "rejected-diff" && m.data.fingerprint === fingerprint);
        const added = changed.filter((l) => l.startsWith("+"));
        const secretLike = added.find((l) => /(api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'][^"']{8,}/i.test(l));
        let approve = true;
        let reason = `${files.length} file(s), ${changed.length} changed line(s), gate ${gate.digest.slice(0, 12)}`;
        if (files.length > maxFiles) { approve = false; reason = `touches ${files.length} files (limit ${maxFiles})`; }
        else if (changed.length > maxDiffLines) { approve = false; reason = `${changed.length} changed lines (limit ${maxDiffLines})`; }
        else if (secretLike) { approve = false; reason = "an added line looks like a credential"; }
        else if (seen) { approve = false; reason = "an identical diff was rejected before"; }
        const evidence = await ctx.artifacts.put(JSON.stringify({ chore, candidate: candidate.id, fingerprint, files, gateDigest: gate.digest, diff: diff.slice(0, 20_000) }), { kind: "json", label: `review:${candidate.id}` });
        if (!approve) mem.remember("lesson", `rejected diff ${fingerprint}: ${reason}`, { type: "rejected-diff", fingerprint, reason });
        return { approve, reason, fingerprint, evidence: evidence?.id ?? evidence?.artifactId ?? evidence?.sha256 ?? String(evidence?.uri ?? "") };
      }),

    /** Write the run report and the lessons the next run's triage will read. */
    reporter: ({ record }) =>
      asProcess("reporter", "write the report and record what this run taught", async (ctx) => {
        const outcome = record.decision;
        const reason = record.reason ?? "";
        if (record.candidate && (outcome === "accept" || outcome === "reject")) {
          const retryable = /^build-failed|^error:|^the builder changed nothing/.test(reason);
          memory("triage").remember("lesson", `${outcome}: ${record.candidate.id} (${reason})`, {
            type: "outcome", chore: record.chore, key: record.candidate.key, family: record.candidate.family, decision: outcome, reason, retryable, runId: record.runId
          }, ["outcome"]);
        }
        memory("reporter").remember("observe", `run ${record.runId}: ${outcome}`, { type: "run", runId: record.runId, decision: outcome });
        const dir = path.join(path.dirname(rootDir), record.runId);
        fs.mkdirSync(dir, { recursive: true });
        const lines = [
          `# Run ${record.runId} (${record.chore})`,
          "",
          `Decision: **${outcome}**: ${reason}`,
          record.candidate ? `Candidate: ${record.candidate.title}` : "Candidate: none",
          record.commit ? `Commit: \`${record.commit}\`${record.branch && outcome === "accept" ? ` on branch \`${record.branch}\`` : " (discarded)"}` : "Commit: none",
          "",
          "## Gate",
          ...(record.gate ? record.gate.stages.map((s) => `- ${s.status.padEnd(11)} ${s.name}: ${s.detail.split("\n")[0]}`) : ["- not reached"]),
          "",
          "## Builder",
          ...(record.builder ? record.builder.attempts.map((a) => `- attempt ${a.attempt}: exit ${a.code}${a.timedOut ? " (timed out)" : ""}${a.tail ? `\n\n  ${String(a.tail).replace(/\r?\n/g, "\n  ")}\n` : ""}`) : ["- not reached"]),
          "",
          "## Skipped by triage",
          ...(record.skipped?.length ? record.skipped.map((s) => `- ${s.id}: ${s.reason}`) : ["- none"]),
          "",
          `Attestation: seq ${record.attestation?.seq ?? "-"}, hash \`${record.attestation?.hash ?? "-"}\``
        ];
        const file = path.join(dir, "report.md");
        fs.writeFileSync(file, `${lines.join("\n")}\n`);
        ctx.log("report written", { file });
        return file;
      }),

    stop: () => harness.stop()
  };
}
