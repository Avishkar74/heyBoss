// Three agents (triage, reviewer, reporter) running as governed Omega processes on one durable harness.
//
// Rules decide by default and are always the fallback: every decision starts as a deterministic rule
// evaluated over Omega's memory. With an advisor (see model-advisor.mjs), Claude is consulted through
// Omega's claude-code backend and its judgement is recorded in memory and in the result; only when
// useJudgement is set does that judgement change the outcome, and even then it can only reorder what the
// rules kept (triage) or add a rejection after the rules found nothing (reviewer). Any advisor failure
// leaves exactly the rules' result. Every result names who decided: decidedBy "rules", "model" or
// "model+rules". What Omega adds is a budget and a log per invocation, stored review evidence, and
// memory that lives in rootDir and so outlives processes and runs.
import "./win-fsync-shim.mjs";
import fs from "node:fs";
import path from "node:path";
import { defineHarness } from "@future-agi/omega-sdk";
import { sha256 } from "../harness/util.mjs";
import { redactText } from "../harness/redact.mjs";
import { parseJudgement } from "./model-advisor.mjs";

const SOCIETY_ID = "nightshift";
const MAX_WALL_MS = 120000;
const MAX_BUILD_FAILURES = 3;
const DEFAULT_INFRA_RETRY_LIMIT = 3;
const GATE_RED_PREFIX = "gate red: ";
// One "<stage> [unavailable] <detail>" segment. The stage part cannot hold a bracket, so this cannot backtrack badly.
const UNAVAILABLE_SEGMENT = /^[^[\]]+ \[unavailable\](?= |$)/;
const MAX_EVIDENCE_DIFF_CHARS = 20000;

const CHANGED_LINE = /^[+-][^+-]/;
const CREDENTIAL = /(api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'][^"']{8,}/i;
// Failures of the builder itself, as opposed to a verdict on what it proposed.
const RETRYABLE = /^build-failed|^error:|^the builder changed nothing/;
const MAX_JUDGED_DIFF_CHARS = 6000;
const MAX_MODEL_REASON_CHARS = 300;

const TRIAGE_SYSTEM = [
  "You advise a maintenance triage agent.",
  "Choose the single candidate that is best to work on first, by this criterion:",
  "security fixes first, then patch, then minor, majors last;",
  "documentation: broken or wrong references before cosmetic edits;",
  "flaky tests: highest failure rate first.",
  'Answer ONLY a JSON object {"pick": "<exact id>", "reason": "<one sentence>"}.',
].join(" ");

const REVIEW_SYSTEM = [
  "You advise a code review agent. The automated quality gate already passed.",
  "Say whether the diff weakens a test, the quality gate or a check, suppresses a finding,",
  "deletes coverage, includes a change unrelated to the stated candidate, or leaks a secret.",
  'Answer ONLY a JSON object {"concern": true|false, "reason": "<one sentence>"}.',
].join(" ");

// True when a recorded rejection says only that stages could not be evaluated: every segment of a red gate is
// "unavailable". That is a fault of the infrastructure, not a verdict on the proposal. Anything else, including
// text that cannot be parsed, is false. It never changes the gate result, only what triage may attempt again.
export function isAnalysisOutage(reason) {
  if (typeof reason !== "string" || !reason.startsWith(GATE_RED_PREFIX)) return false;
  return reason.slice(GATE_RED_PREFIX.length).split(" | ").every((segment) => UNAVAILABLE_SEGMENT.test(segment));
}

export async function startOmega({ rootDir, limits = {}, triageLimits = {}, advisor = null, useJudgement = false }) {
  const configured = triageLimits.infraRetryLimit;
  const infraRetryLimit = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_INFRA_RETRY_LIMIT;
  const maxFiles = limits.maxFiles ?? 6;
  const maxDiffLines = limits.maxDiffLines ?? 200;
  // A process that waits on the advisor needs room for the advisor's own timeout.
  const maxWallMs = advisor ? MAX_WALL_MS + (Number(advisor.timeoutMs) || 180000) : MAX_WALL_MS;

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
      budget: { maxWallMs },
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
      const outcomes = mem
        .recall()
        .map((entry) => entry.data)
        .filter((d) => d.type === "outcome" && d.chore === chore);
      const rejected = outcomes.filter((d) => d.decision === "reject");
      const accepted = new Set(outcomes.filter((d) => d.decision === "accept").map((d) => d.key));
      const { kept, skipped } = partition(candidates, { rejected, accepted }, infraRetryLimit);
      let order = rank(kept, rejected);
      const rulesPick = order[0]?.id ?? null;

      const decision = { decidedBy: "rules" };
      let judgement;
      let turn;
      if (advisor && kept.length > 1) {
        const answer = await advisor.ask({ system: TRIAGE_SYSTEM, user: triagePrompt(chore, kept) });
        turn = turnOf(answer);
        const parsed = answer.ok ? parseAnswer(answer.text) : null;
        const modelPick = typeof parsed?.pick === "string" ? parsed.pick : null;
        const valid = modelPick !== null && kept.some((c) => c.id === modelPick);
        judgement = {
          model: answer.ok ? answer.providerId : null,
          rulesPick,
          modelPick,
          valid,
          agree: valid && modelPick === rulesPick,
          reason: oneLine(parsed?.reason),
        };
        if (useJudgement && valid) {
          // Only a candidate the rules kept can move; the rest of the rules' order stays as it was.
          order = [order.find((c) => c.id === modelPick), ...order.filter((c) => c.id !== modelPick)];
          decision.decidedBy = "model";
          decision.model = judgement.model;
        } else if (!valid) {
          decision.fallbackReason = fallbackFor(answer, parsed, "pick is not one of the kept candidates");
        }
        mem.remember("observe", `triage model judgement: ${modelPick ?? "none"} (rules ${rulesPick})`, {
          type: "model-judgement",
          role: "triage",
          chore,
          model: judgement.model,
          rulesPick,
          modelPick,
          valid,
          agree: judgement.agree,
          ms: answer.ms ?? null,
          decidedBy: decision.decidedBy,
          ...(decision.fallbackReason ? { fallbackReason: decision.fallbackReason } : {}),
        });
      }
      const pick = order[0] ?? null;
      const picked = pick?.id ?? null;

      const summary = `triage saw ${candidates.length} candidate(s), skipped ${skipped.length}, picked ${picked ?? "none"} (decided by ${decision.decidedBy})`;
      ctx.log(summary);
      mem.remember("observe", summary, { type: "triage", chore, picked, skipped: skipped.length, decidedBy: decision.decidedBy });
      return { pick, order, skipped, ...decision, ...(judgement ? { judgement } : {}), ...(turn ? { turn } : {}) };
    });
  }

  // Asks the advisor about a change the rules found nothing against. Null when there is no advisor.
  async function reviewJudgement({ chore, candidate, files, diff, mem }) {
    if (!advisor) return null;
    const answer = await advisor.ask({ system: REVIEW_SYSTEM, user: reviewPrompt(candidate, files, diff) });
    const parsed = answer.ok ? parseAnswer(answer.text) : null;
    const valid = typeof parsed?.concern === "boolean";
    const judgement = {
      model: answer.ok ? answer.providerId : null,
      concern: valid ? parsed.concern : null,
      valid,
      reason: oneLine(parsed?.reason),
    };
    const fallbackReason = valid ? null : fallbackFor(answer, parsed, "concern is not true or false");
    let decidedBy = "rules";
    if (valid && useJudgement) decidedBy = judgement.concern ? "model" : "model+rules";
    mem.remember("observe", `reviewer model judgement: concern ${judgement.concern ?? "unknown"}`, {
      type: "model-judgement",
      role: "reviewer",
      chore,
      candidate: candidate.id,
      model: judgement.model,
      concern: judgement.concern,
      valid,
      ms: answer.ms ?? null,
      decidedBy,
      ...(fallbackReason ? { fallbackReason } : {}),
    });
    return { judgement, decidedBy, fallbackReason, turn: turnOf(answer) };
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
      const ruleRejection = objection();
      // The model is consulted only when the rules found nothing, so it can add a rejection but never lift one.
      const consulted = ruleRejection === null ? await reviewJudgement({ chore, candidate, files, diff, mem }) : null;
      const decision = { decidedBy: consulted?.decidedBy ?? "rules" };
      if (decision.decidedBy !== "rules") decision.model = consulted.judgement.model;
      if (consulted?.fallbackReason) decision.fallbackReason = consulted.fallbackReason;

      let rejection = ruleRejection;
      if (rejection === null && decision.decidedBy === "model") {
        rejection = `model concern (${consulted.judgement.model}): ${consulted.judgement.reason ?? "no reason given"}`;
      }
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
        decidedBy: decision.decidedBy,
        ...(consulted ? { judgement: consulted.judgement } : {}),
      });
      const ref = await ctx.artifacts.put(body, { kind: "json", label: `review:${candidate.id}` });
      const evidence = ref?.id ?? ref?.artifactId ?? ref?.sha256 ?? String(ref?.uri ?? "");

      if (!approve) {
        mem.remember("lesson", `rejected diff ${fingerprint}: ${reason}`, { type: "rejected-diff", fingerprint, reason });
      }
      const asked = consulted ? { judgement: consulted.judgement, ...(consulted.turn ? { turn: consulted.turn } : {}) } : {};
      return { approve, reason, fingerprint, evidence, ...decision, ...asked };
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

function triagePrompt(chore, kept) {
  const lines = kept.map((c) =>
    [
      `- id: ${c.id}`,
      `  title: ${c.title ?? ""}`,
      `  family: ${c.family ?? ""}`,
      `  detail: ${c.detail ?? ""}`,
      `  priority: ${c.priority ?? 0}`,
    ].join("\n"),
  );
  return `Chore: ${chore}\nCandidates:\n${lines.join("\n")}`;
}

function reviewPrompt(candidate, files, diff) {
  const names = (Array.isArray(files) ? files : []).map((f) => (typeof f === "string" ? f : (f?.path ?? JSON.stringify(f))));
  const text = String(diff ?? "");
  const shown = text.length > MAX_JUDGED_DIFF_CHARS ? `${text.slice(0, MAX_JUDGED_DIFF_CHARS)}\n[diff truncated]` : text;
  return [
    `Candidate: ${candidate.id}: ${candidate.title ?? ""}`,
    `Files: ${names.join(", ") || "(none listed)"}`,
    "Diff:",
    shown,
  ].join("\n");
}

// What a call to the advisor spent, for the run budget; nothing when the call was never made.
function turnOf(answer) {
  if (answer.refused) return undefined;
  return { usage: answer.usage ?? null, limitHit: answer.limitHit === true };
}

function parseAnswer(text) {
  return parseJudgement(text);
}

function oneLine(value) {
  if (typeof value !== "string") return null;
  return value.split(/\r?\n/).join(" ").trim().slice(0, MAX_MODEL_REASON_CHARS) || null;
}

// Why the rules decided after the model was asked.
function fallbackFor(answer, parsed, invalidText) {
  if (!answer.ok) return `model unavailable: ${answer.error}`;
  if (!parsed) return "model answer was not a JSON object";
  return `model answer invalid: ${invalidText}`;
}

// Splits candidates into those still worth trying and those that earlier outcomes rule out. An accepted change waits
// for a person, and the detector goes on finding the same work until it is merged, so it is not built again.
function partition(candidates, { rejected, accepted }, infraRetryLimit) {
  const kept = [];
  const skipped = [];
  for (const candidate of candidates) {
    if (accepted.has(candidate.key)) {
      skipped.push({ id: candidate.id, reason: "already accepted in an earlier run, awaiting review" });
      continue;
    }
    const sameKey = rejected.filter((d) => d.key === candidate.key);
    // Read from the reason text, so entries stored before this rule (retryable false) are classified too.
    const outages = sameKey.filter((d) => isAnalysisOutage(d.reason)).length;
    const buildFailures = sameKey.filter((d) => d.retryable && !isAnalysisOutage(d.reason)).length;
    if (sameKey.length > buildFailures + outages) {
      skipped.push({ id: candidate.id, reason: "this exact proposal was rejected on an earlier run" });
    } else if (buildFailures >= MAX_BUILD_FAILURES) {
      skipped.push({ id: candidate.id, reason: "the builder failed on this proposal three times" });
    } else if (outages >= infraRetryLimit) {
      skipped.push({ id: candidate.id, reason: `the analysis was unavailable ${outages} times; limit reached` });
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
