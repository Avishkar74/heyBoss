#!/usr/bin/env node
// Read-only dry check: would triage attempt any candidate of this chore now? It runs the real triage on a
// temporary copy of the Omega memory, by the rules alone (no model call). The only network use is what the
// chore's own detect does. Exit code: 0 a candidate would be attempted, 3 none, 2 usage, 1 failure.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startOmega } from "./agents/omega-agents.mjs";
import { chores } from "./chores/index.mjs";
import { openSession, repoDirFor } from "./cli.mjs";
import { validateCandidate } from "./harness/chore.mjs";
import { strippedEnv } from "./harness/env.mjs";
import { redactText } from "./harness/redact.mjs";
import { run } from "./harness/util.mjs";

const USAGE = `usage: node ops/triage-check.mjs <chore> [--runs <dir>]\nchores: ${Object.keys(chores).join(", ")}`;

/** Prints what triage would do for `chore` (a chore object) and returns the exit code: 0 or 3. */
export async function triageCheck({ chore, repo, runsDir, config, print = console.log }) {
  const found = await chore.detect({ repo, env: strippedEnv(), now: () => new Date().toISOString(), run });
  const invalid = found.flatMap((c) => validateCandidate(c).map((p) => `${c?.id ?? "?"}: ${p}`));
  if (invalid.length) throw new Error(`chore ${chore.name} produced invalid candidates: ${invalid.join("; ")}`);

  const source = path.join(runsDir, "omega");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ns-triage-"));
  try {
    const rootDir = path.join(temp, "omega");
    const hasMemory = fs.existsSync(source);
    // Lock files are left behind: a running session's lock must not stop the copy from opening.
    if (hasMemory) fs.cpSync(source, rootDir, { recursive: true, filter: (from) => !from.endsWith(".lock") });
    const omega = await startOmega({ rootDir, limits: config.reviewer, triageLimits: config.triage });
    let result;
    try {
      result = await omega.triage({ chore: chore.name, candidates: found.filter((c) => !c.hold) });
    } finally {
      await omega.stop();
    }
    const section = (title, lines) => [`${title} (${lines.length}):`, ...lines.map((line) => `  - ${line}`)];
    const report = [
      `memory: ${hasMemory ? source : `none at ${source}`}`,
      ...section("candidates", found.map((c) => c.id)),
      ...section("kept", result.order.map((c) => c.id)),
      ...section("skipped", result.skipped.map((s) => `${s.id}: ${s.reason}`)),
      `PICK: ${result.pick?.id ?? "none"}`,
    ];
    print(redactText(report.join("\n")));
    return result.pick ? 0 : 3;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { runs: { type: "string" } } });
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  const [name, ...extra] = parsed.positionals;
  if (!name || extra.length > 0 || !Object.hasOwn(chores, name)) {
    console.error(USAGE);
    return 2;
  }
  const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // The same repository and shipped config a run would use.
  const session = openSession({ home });
  const repo = repoDirFor({ home, session });
  const runsDir = path.resolve(parsed.values.runs ?? path.join(repo, "runs"));
  return triageCheck({ chore: chores[name](), repo, runsDir, config: session.config() });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`triage check failed: ${redactText(error?.message ?? error)}`);
    process.exitCode = 1;
  }
}
