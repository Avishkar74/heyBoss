// Three agents (triage, reviewer, reporter) running as governed Omega processes on one durable harness.
//
// No language model is called anywhere in this file: every decision is a deterministic rule evaluated
// over Omega's memory. The top-level notes say the same. What Omega adds is a budget and a log per
// invocation, stored review evidence, and memory that lives in rootDir and so outlives processes and runs.
import "./win-fsync-shim.mjs";
import fs from "node:fs";
import path from "node:path";
import { defineHarness } from "@future-agi/omega-sdk";
import { sha256 } from "../harness/util.mjs";
import { redactText } from "../harness/redact.mjs";

const SOCIETY_ID = "nightshift";
const MAX_WALL_MS = 120000;
const MAX_BUILD_FAILURES = 3;
const MAX_EVIDENCE_DIFF_CHARS = 20000;

const CHANGED_LINE = /^[+-][^+-]/;
const CREDENTIAL = /(api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'][^"']{8,}/i;
// Failures of the builder itself, as opposed to a verdict on what it proposed.
const RETRYABLE = /^build-failed|^error:|^the builder changed nothing/;

export async function startOmega({ rootDir, limits = {} }) {
  const maxFiles = limits.maxFiles ?? 6;
  const maxDiffLines = limits.maxDiffLines ?? 200;

  fs.mkdirSync(rootDir, { recursive: true });
  const harness = await defineHarness({ name: "nightshift", rootDir, sandbox: "local" }).start();
  const scopeByRole = new Map();

  function scopeFor(role) {
    if (!scopeByRole.has(role)) {
      const ref = { id: `agent:${role}`, scope: "society", societyId: SOCIETY_ID };
      scopeByRole.set(role, harness.os.contracts.createMemoryScopeRef(ref));
    }
    return scopeByRole.get(role);
  }

  function memory(role) {
    const scope = scopeFor(role);
    const view = harness.defineMemoryView({ id: `${role}-view`, scope });
    return {
      recall() {
        return view.entries().map((e) => ({ kind: e.kind, text: e.text, data: e.data ?? {}, at: e.recordedAt }));
      },
      remember(kind, text, data, tags = []) {
        return harness.os.memory.append({
          kind,
          scope,
          producer: { id: role, source: "runtime" },
          content: { text, data },
          tags,
        });
      },
    };
  }

  async function asProcess(role, duty, fn) {
    const agent = harness.defineAgentProcess({
      name: role,
      duty,
      scopes: [`memory:agent:${role}`],
      societyId: SOCIETY_ID,
      budget: { maxWallMs: MAX_WALL_MS },
      main: async (ctx) => {
        ctx.log(`${role} started`);
        return fn(ctx, memory(role));
      },
    });
    const result = await agent.start();
    if (result.error) throw result.error;
    return result.value;
  }

  // Chooses the next candidate from the outcomes the reporter stored on earlier runs.
  function triage({ chore, candidates }) {
    return asProcess("triage", "pick the next candidate and skip proposals that already failed", async (ctx, mem) => {
      const rejected = mem
        .recall()
        .map((entry) => entry.data)
        .filter((d) => d.type === "outcome" && d.chore === chore && d.decision === "reject");
      const { kept, skipped } = partition(candidates, rejected);
      const order = rank(kept, rejected);
      const pick = order[0] ?? null;
      const picked = pick?.id ?? null;

      const summary = `triage saw ${candidates.length} candidate(s), skipped ${skipped.length}, picked ${picked ?? "none"}`;
      ctx.log(summary);
      mem.remember("observe", summary, { type: "triage", chore, picked, skipped: skipped.length });
      return { pick, order, skipped };
    });
  }

  // Second opinion on a change whose gate is already green; it can only add a rejection.
  function reviewer({ chore, candidate, files, diff, gate }) {
    return asProcess("reviewer", "reject changes that are too large, leak a credential or repeat a rejected diff", async (ctx, mem) => {
      const lines = diff.split(/\r?\n/);
      const changed = lines.filter((line) => CHANGED_LINE.test(line));
      const fingerprint = sha256(changed.join("\n")).slice(0, 16);

      const objection = () => {
        if (files.length > maxFiles) return `touches ${files.length} files (limit ${maxFiles})`;
        if (changed.length > maxDiffLines) return `${changed.length} changed lines (limit ${maxDiffLines})`;
        // Scans every added line, including ones CHANGED_LINE misses because their text starts with + or -.
        if (lines.some((line) => line.startsWith("+") && CREDENTIAL.test(line))) return "an added line looks like a credential";
        const seen = mem.recall().some(({ data }) => data.type === "rejected-diff" && data.fingerprint === fingerprint);
        return seen ? "an identical diff was rejected before" : null;
      };
      const rejection = objection();
      const approve = rejection === null;
      const reason =
        rejection ?? `${files.length} file(s), ${changed.length} changed line(s), gate ${gate.digest.slice(0, 12)}`;

      const body = JSON.stringify({
        chore,
        candidate: candidate.id,
        fingerprint,
        files,
        gateDigest: gate.digest,
        diff: diff.slice(0, MAX_EVIDENCE_DIFF_CHARS),
      });
      const ref = await ctx.artifacts.put(body, { kind: "json", label: `review:${candidate.id}` });
      const evidence = ref?.id ?? ref?.artifactId ?? ref?.sha256 ?? String(ref?.uri ?? "");

      if (!approve) {
        mem.remember("lesson", `rejected diff ${fingerprint}: ${reason}`, { type: "rejected-diff", fingerprint, reason });
      }
      return { approve, reason, fingerprint, evidence };
    });
  }

  // Stores the outcome where the next triage will look for it, then writes the run's report file.
  function reporter({ record }) {
    return asProcess("reporter", "write the run report and remember the outcome", async (ctx, mem) => {
      const { runId, chore, candidate, decision } = record;
      const reason = record.reason ?? "";

      if (candidate && (decision === "accept" || decision === "reject")) {
        const { id, key, family } = candidate;
        const retryable = RETRYABLE.test(reason);
        memory("triage").remember(
          "lesson",
          `${decision}: ${id} (${reason})`,
          { type: "outcome", chore, key, family, decision, reason, retryable, runId },
          ["outcome"],
        );
      }
      mem.remember("observe", `run ${runId}: ${decision}`, { type: "run", runId, decision });

      const file = path.join(path.dirname(rootDir), runId, "report.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, redactText(renderReport(record)));
      ctx.log(`report written to ${file}`);
      return file;
    });
  }

  return { harness, memory, triage, reviewer, reporter, stop: () => harness.stop() };
}

// Splits candidates into those still worth trying and those that earlier rejections rule out.
function partition(candidates, rejected) {
  const kept = [];
  const skipped = [];
  for (const candidate of candidates) {
    const sameKey = rejected.filter((d) => d.key === candidate.key);
    const buildFailures = sameKey.filter((d) => d.retryable).length;
    if (sameKey.length > buildFailures) {
      skipped.push({ id: candidate.id, reason: "this exact proposal was rejected on an earlier run" });
    } else if (buildFailures >= MAX_BUILD_FAILURES) {
      skipped.push({ id: candidate.id, reason: "the builder failed on this proposal three times" });
    } else {
      kept.push(candidate);
    }
  }
  return { kept, skipped };
}

function rank(candidates, rejected) {
  const familyRejections = (candidate) => rejected.filter((d) => d.family === candidate.family).length;
  return [...candidates].sort(
    (a, b) =>
      familyRejections(a) - familyRejections(b) ||
      (b.priority ?? 0) - (a.priority ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

function renderReport(record) {
  const { runId, chore, candidate, decision, gate, builder, attestation } = record;
  const skipped = record.skipped ?? [];
  const sections = [
    `# Run ${runId} (${chore})`,
    "",
    `Decision: **${decision}**: ${record.reason ?? ""}`,
    "",
    `Candidate: ${candidate ? candidate.title : "none"}`,
    "",
    commitLine(record),
    "",
    "## Gate",
    "",
    ...(gate ? gate.stages.map(stageLine) : ["- not reached"]),
    "",
    "## Builder",
    "",
    ...(builder ? builder.attempts.map(attemptLines) : ["- not reached"]),
    "",
    "## Skipped by triage",
    "",
    ...(skipped.length > 0 ? skipped.map((s) => `- ${s.id}: ${s.reason}`) : ["- none"]),
    "",
    `Attestation: seq ${attestation?.seq ?? "-"}, hash \`${attestation?.hash ?? "-"}\``,
  ];
  return `${sections.join("\n")}\n`;
}

function commitLine({ commit, branch, decision }) {
  if (!commit) return "Commit: none";
  if (decision !== "accept") return `Commit: \`${commit}\` (discarded)`;
  return `Commit: \`${commit}\`${branch ? ` on branch \`${branch}\`` : ""}`;
}

function stageLine({ name, status, detail }) {
  const [firstLine] = String(detail ?? "").split(/\r?\n/);
  return `- ${status.padEnd(11)} ${name}: ${firstLine}`;
}

function attemptLines({ attempt, code, timedOut, tail }) {
  const head = `- attempt ${attempt}: exit ${code}${timedOut ? " (timed out)" : ""}`;
  if (!tail) return head;
  const indented = String(tail).split(/\r?\n/).map((line) => `  ${line}`);
  return [head, "", ...indented, ""].join("\n");
}
