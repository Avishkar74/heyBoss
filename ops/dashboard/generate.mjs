// Writes the Nightshift dashboard from the committed attestation log and run files.
//
//   node ops/dashboard/generate.mjs [--night <id>] [--out dashboard]
//
// index.html shows the latest night (or --night); night-<id>.html is written for every night. To read it, open
// dashboard/index.html in a browser straight from disk: no server, install or network is needed.
// On Windows, from the repository root: start dashboard\index.html
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collect } from "./collect.mjs";
import { renderNight, verdictSentence } from "./render.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = ["page.css", "page.js", "chain.js"];

export function generate({ root = path.resolve(here, "..", ".."), runsDir, attestationsFile, out = "dashboard", night } = {}) {
  const runs = runsDir ?? path.join(root, "runs");
  const model = collect({ runsDir: runs, attestationsFile });
  if (model.nights.length === 0) throw new Error("the attestation log has no entries, so there is no night to show");
  const chosen = night === undefined ? model.nights.at(-1) : model.nights.find((n) => n.id === night);
  if (!chosen) throw new Error(`unknown night "${night}"; known: ${model.nights.map((n) => n.id).join(", ")}`);

  const outDir = path.resolve(root, out);
  fs.mkdirSync(outDir, { recursive: true });
  // Another drive has no relative path; only then is a file: URL used.
  const href = (file) => {
    const relative = path.relative(outDir, file);
    return path.isAbsolute(relative) ? pathToFileURL(file).href : relative.split(path.sep).map(encodeURIComponent).join("/");
  };
  const written = [];
  const write = (name, content) => {
    const file = path.join(outDir, name);
    fs.writeFileSync(file, content);
    written.push(file);
  };
  write("index.html", renderNight(model, chosen, { href }));
  for (const each of model.nights) write(`night-${each.id}.html`, renderNight(model, each, { href }));
  for (const asset of ASSETS) write(asset, fs.readFileSync(path.join(here, asset)));
  return { written, night: chosen.id, verdict: verdictSentence(chosen) };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!["--night", "--out"].includes(name) || value === undefined) {
      throw new Error("usage: node ops/dashboard/generate.mjs [--night <id>] [--out <dir>]");
    }
    options[name.slice(2)] = value;
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = generate(parseArgs(process.argv.slice(2)));
    for (const file of result.written) console.log(file);
    console.log(`night ${result.night}: ${result.verdict}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
