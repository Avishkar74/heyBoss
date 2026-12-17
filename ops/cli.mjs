#!/usr/bin/env node
// Usage: node ops/cli.mjs <chore> [--repo <dir>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chores } from "./chores/index.mjs";
import { runChore } from "./harness/loop.mjs";
import { createTirionBuilder } from "./harness/builder.mjs";
import { createSonarCloud, createMissingSonar } from "./harness/sonar.mjs";
import { strippedEnv } from "./harness/env.mjs";
import { verifyChain } from "./harness/attest.mjs";
import { startOmega } from "./agents/omega-agents.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith("--"));
const repoFlag = args.indexOf("--repo");
const repo = path.resolve(repoFlag >= 0 ? args[repoFlag + 1] : path.join(here, ".."));

if (!name || !chores[name]) {
  console.error(`usage: node ops/cli.mjs <chore>\nchores: ${Object.keys(chores).join(", ")}`);
  process.exit(2);
}

const config = JSON.parse(fs.readFileSync(path.join(here, "nightshift.config.json"), "utf8"));
const runId = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${name}`;
const attestFile = path.join(repo, "runs", "attestations.jsonl");

// Sonar credentials stay in this orchestrator process; every build/test step gets strippedEnv().
const sonar = process.env.SONAR_TOKEN
  ? createSonarCloud({ projectKey: process.env.SONAR_PROJECT_KEY ?? config.sonar?.projectKey, organization: process.env.SONAR_ORGANIZATION ?? config.sonar?.organization, coverage: config.coverage, stepEnv: strippedEnv() })
  : createMissingSonar("SONAR_TOKEN is not set in the orchestrator environment");
const builder = createTirionBuilder({ ...config.tirion });
const omega = await startOmega({ rootDir: path.join(repo, "runs", "omega"), limits: config.reviewer });

let exitCode = 0;
try {
  const record = await runChore({
    chore: chores[name](), repo, config, runId, attestFile,
    deps: { agents: omega, builder, sonar, env: strippedEnv() }
  });
  console.log(`\nrun ${runId}: ${record.decision.toUpperCase()}: ${record.reason}`);
  if (record.candidate) console.log(`candidate: ${record.candidate.title}`);
  if (record.commit) console.log(`commit:    ${record.commit}${record.decision === "accept" ? `  (branch ${record.branch})` : "  (discarded)"}`);
  for (const s of record.gate?.stages ?? []) console.log(`  ${s.status.padEnd(11)} ${s.name}`);
  console.log(`attestation #${record.attestation.seq} ${record.attestation.hash.slice(0, 16)}...  chain: ${JSON.stringify(verifyChain(attestFile))}`);
  console.log(`report: ${record.report}`);
} catch (error) {
  console.error(`run aborted: ${error.message}`);
  exitCode = 1;
} finally {
  await omega.stop();
}
process.exit(exitCode);
