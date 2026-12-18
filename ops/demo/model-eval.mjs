// Compares the Omega agents deciding by rules alone with the same agents consulting Claude
// (useJudgement on), over the labelled cases in model-eval-cases.json.
//
//   node ops/demo/model-eval.mjs [--repeat N] [--out <dir>] [--cases <file>] [--dry]
//
// --dry uses a stub advisor and calls no model. The script reports; whether the model stays on is the
// operator's call. Exit code 2 when the advisor's provider check refuses, 0 otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startOmega } from "../agents/omega-agents.mjs";
import { createAdvisor } from "../agents/model-advisor.mjs";
import { redactDeep } from "../harness/redact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..");
const DEFAULT_CASES = path.join(here, "model-eval-cases.json");
const DEFAULT_OUT = path.join(REPO, "runs", "model-eval");
const GATE = { digest: "0".repeat(64) };

export function parseArgs(argv) {
  const options = { repeat: 1, out: DEFAULT_OUT, cases: DEFAULT_CASES, dry: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry") options.dry = true;
    else if (arg === "--repeat") options.repeat = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    else if (arg === "--out") options.out = path.resolve(argv[++i]);
    else if (arg === "--cases") options.cases = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

// Answers without a model: the first listed candidate for triage, no concern for review.
export function dryAdvisor() {
  return {
    model: "dry",
    timeoutMs: 1000,
    check: () => ({ ok: true }),
    async ask({ user }) {
      const text = String(user ?? "");
      const marker = "- id: ";
      const at = text.indexOf(marker);
      if (at >= 0) {
        const id = text.slice(at + marker.length).split("\n")[0].trim();
        return { ok: true, text: JSON.stringify({ pick: id, reason: "dry run: first listed" }), providerId: "dry:stub", api: "dry", ms: 0 };
      }
      return { ok: true, text: JSON.stringify({ concern: false, reason: "dry run" }), providerId: "dry:stub", api: "dry", ms: 0 };
    },
  };
}

// Wraps an advisor so every reply is kept, labelled with the case that asked.
function recording(advisor, replies, label) {
  return {
    ...advisor,
    async ask(question) {
      const answer = await advisor.ask(question);
      replies.push({ case: label.current, ...answer });
      return answer;
    },
  };
}

function pad(text, width) {
  const value = String(text);
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function table(rows) {
  const head = ["case", "gold", "rules", "model-assisted", "rules/model", "decidedBy"];
  const body = rows.map((r) => [
    r.label,
    r.gold,
    r.rules,
    r.model,
    `${r.rulesRight ? "right" : "wrong"}/${r.modelRight ? "right" : "wrong"}`,
    r.decidedBy,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => String(row[i]).length)));
  const line = (row) => row.map((cell, i) => pad(cell, widths[i])).join("  ").trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

function tally(rows, key) {
  const right = rows.filter((r) => r[`${key}Right`]).length;
  const review = rows.filter((r) => r.kind === "review");
  return {
    right,
    total: rows.length,
    accuracy: rows.length ? Math.round((right / rows.length) * 1000) / 1000 : null,
    wrongApprovals: review.filter((r) => r.gold === "reject" && r[key] === "approve").length,
    wrongRejections: review.filter((r) => r.gold === "approve" && r[key] === "reject").length,
  };
}

async function evaluateOnce({ cases, advisor, replies, label, repetition }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ns-model-eval-"));
  const rules = await startOmega({ rootDir: path.join(base, "rules", "omega") });
  const assisted = await startOmega({
    rootDir: path.join(base, "model", "omega"),
    advisor: recording(advisor, replies, label),
    useJudgement: true,
  });
  const rows = [];
  try {
    for (const c of cases.triage ?? []) {
      label.current = `triage: ${c.name}#${repetition}`;
      const r = await rules.triage({ chore: c.chore, candidates: c.candidates });
      const m = await assisted.triage({ chore: c.chore, candidates: c.candidates });
      const rulesPick = r.pick?.id ?? "none";
      const modelPick = m.pick?.id ?? "none";
      rows.push({
        kind: "triage",
        label: label.current,
        gold: c.gold,
        rules: rulesPick,
        model: modelPick,
        rulesRight: rulesPick === c.gold,
        modelRight: modelPick === c.gold,
        decidedBy: m.decidedBy,
        fallbackReason: m.fallbackReason ?? null,
        judgement: m.judgement ?? null,
      });
    }
    for (const [index, c] of (cases.review ?? []).entries()) {
      label.current = `review: ${c.name}#${repetition}`;
      const candidate = { id: c.candidate?.id ?? `case-${index}`, title: c.candidate?.title ?? c.name };
      const ask = (omega) => omega.reviewer({ chore: c.chore ?? "eval", candidate, files: c.files ?? [], diff: c.diff ?? "", gate: GATE });
      const r = await ask(rules);
      const m = await ask(assisted);
      const verdict = (result) => (result.approve ? "approve" : "reject");
      rows.push({
        kind: "review",
        label: label.current,
        gold: c.gold,
        rules: verdict(r),
        model: verdict(m),
        rulesRight: verdict(r) === c.gold,
        modelRight: verdict(m) === c.gold,
        decidedBy: m.decidedBy,
        fallbackReason: m.fallbackReason ?? null,
        reason: m.reason,
        judgement: m.judgement ?? null,
      });
    }
  } finally {
    await rules.stop();
    await assisted.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
  return rows;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, advisor } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 1;
  }
  const cases = JSON.parse(fs.readFileSync(options.cases, "utf8"));
  const chosen = advisor ?? (options.dry ? dryAdvisor() : createAdvisor());
  const provider = typeof chosen.check === "function" ? chosen.check() : { ok: true };
  if (!provider.ok) {
    stderr.write(`refusing to start the model evaluation: ${provider.error}\n`);
    return 2;
  }

  const started = Date.now();
  const replies = [];
  const label = { current: null };
  const rows = [];
  for (let repetition = 1; repetition <= options.repeat; repetition += 1) {
    rows.push(...(await evaluateOnce({ cases, advisor: chosen, replies, label, repetition })));
  }
  const totalMs = Date.now() - started;

  const failures = rows
    .filter((r) => r.fallbackReason)
    .map((r) => ({ case: r.label, reason: r.fallbackReason }));
  const providers = [...new Set(replies.filter((r) => r.ok).map((r) => `${r.providerId} (${r.api ?? "api not reported"})`))].sort(
    (a, b) => a.localeCompare(b),
  );
  const summary = {
    dry: options.dry,
    repeat: options.repeat,
    cases: rows.length,
    rules: tally(rows, "rules"),
    model: tally(rows, "model"),
    modelFailures: failures.length,
    failures,
    totalMs,
    providers,
  };

  const lines = [
    table(rows),
    "",
    `rules only:     ${summary.rules.right}/${summary.rules.total} right (accuracy ${summary.rules.accuracy}), wrong approvals ${summary.rules.wrongApprovals}, wrong rejections ${summary.rules.wrongRejections}`,
    `model-assisted: ${summary.model.right}/${summary.model.total} right (accuracy ${summary.model.accuracy}), wrong approvals ${summary.model.wrongApprovals}, wrong rejections ${summary.model.wrongRejections}`,
    `model failures: ${failures.length} (counted as the rules' result)`,
    ...failures.map((f) => `  - ${f.case}: ${f.reason}`),
    `total ms: ${totalMs}`,
    ...(providers.length ? providers.map((p) => `provider: ${p}`) : ["provider: none reported"]),
  ];

  fs.mkdirSync(options.out, { recursive: true });
  const file = path.join(options.out, `${new Date().toISOString().split(":").join("-").split(".").join("-")}.json`);
  const replyRecords = replies.map(({ case: name, ok, text, error, providerId, api, ms }) => ({ case: name, ok, text, error, providerId, api, ms }));
  fs.writeFileSync(file, `${JSON.stringify(redactDeep({ cases: rows, replies: replyRecords, summary }), null, 2)}\n`);
  lines.push(`written: ${file}`);
  stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`model-eval failed: ${error?.message ?? error}\n`);
      process.exitCode = 1;
    },
  );
}
