#!/usr/bin/env node
// Checks that the builder works without starting a session. Exit code 0 when it does, 3 otherwise.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builderOptions, openSession } from "./cli.mjs";
import { preflightLine, probeBuilder } from "./harness/builder-probe.mjs";
import { createTirionBuilder } from "./harness/builder.mjs";
import { redactText } from "./harness/redact.mjs";

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let code = 3;
try {
  const builder = createTirionBuilder(builderOptions(openSession({ home }).config()));
  const result = await probeBuilder({ builder });
  if (result.ok) {
    console.log(preflightLine(result));
    code = 0;
  } else {
    console.error(preflightLine(result));
  }
} catch (error) {
  console.error(preflightLine({ ok: false, reason: redactText(error?.message ?? error) }));
}
process.exit(code);
