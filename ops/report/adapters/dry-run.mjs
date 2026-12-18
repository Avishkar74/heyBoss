// Dry-run sink: never touches the network. Writes the exact payload a notifier would send to
// <outDir>/<reportId>.<notifier>.json and the rendered text to <outDir>/<reportId>.<notifier>.txt.
// Wrapping a notifier keeps its payload; the wrapper itself needs no credentials.
import fs from "node:fs";
import path from "node:path";
import { renderPlainText } from "../morning.mjs";

export function dryRun(notifier, { outDir } = {}) {
  if (typeof outDir !== "string" || outDir === "") throw new TypeError("dryRun needs an outDir");
  const inner = notifier?.name ?? "dry-run";
  const payloadOf = notifier ? (report) => notifier.payload(report) : (report) => ({ text: renderPlainText(report) });
  const textOf = (report) => (typeof notifier?.text === "function" ? notifier.text(report) : renderPlainText(report));
  return {
    name: notifier ? `dry-run.${inner}` : "dry-run",
    outDir,
    check: () => ({ ok: true, missing: [] }),
    payload: payloadOf,
    async send(payload, { reportId, report, now = () => new Date().toISOString() } = {}) {
      if (typeof reportId !== "string" || !/^[\w-]+$/.test(reportId)) throw new Error("dry-run needs a report id");
      fs.mkdirSync(outDir, { recursive: true });
      const base = path.join(outDir, `${reportId}.${inner}`);
      const json = `${base}.json`;
      const txt = `${base}.txt`;
      fs.writeFileSync(json, `${JSON.stringify({ notifier: inner, at: String(now()), payload }, null, 2)}\n`);
      fs.writeFileSync(txt, report === undefined ? "" : textOf(report));
      return { status: 200, files: [json, txt] };
    },
  };
}
