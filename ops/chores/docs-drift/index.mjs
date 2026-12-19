import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../../harness/util.mjs";
import { pathMatches } from "../../harness/chore.mjs";

const MIN_KEPT_SHARE = 0.6;

/** Documents this chore never proposes to rewrite: exact files, or directory prefixes ending in "/". */
export const FROZEN_DOCS = Object.freeze(["docs/dashboard-spec.md"]);

const toLines = (text) => text.split(/\r?\n/);
const countFilled = (text) => toLines(text).filter((line) => line.trim() !== "").length;
const label = (item) => `${item.type}:${item.ref}`;
const captures = (text, pattern) => Array.from(text.matchAll(pattern), (match) => match[1]);

/** Absolute paths of all files below `dir` with the given extension; none when `dir` is missing. */
function listFiles(dir, extension) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full, extension);
    return entry.name.endsWith(extension) ? [full] : [];
  });
}

/** Names a CommonJS source exports, from `module.exports = { a, b: c }` and `exports.x =`. */
export function exportedNames(source) {
  const objectBody = /module\.exports\s*=\s*\{([^}]*)\}/.exec(source)?.[1] ?? "";
  const keys = objectBody.split(",").map((part) => part.split(":")[0].trim());
  const assigned = captures(source, /\bexports\.(\w+)\s*=(?!=)/g);
  return new Set([...keys.filter((key) => /^\w+$/.test(key)), ...assigned]);
}

function exportsUnder(dir) {
  const names = new Set();
  for (const file of listFiles(dir, ".js")) {
    for (const name of exportedNames(fs.readFileSync(file, "utf8"))) names.add(name);
  }
  return names;
}

/** References in one markdown file that no longer match the code, sorted by type and ref. */
export function scanDoc(root, docFile) {
  const text = fs.readFileSync(path.join(root, docFile), "utf8");
  const scripts = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {};
  const exported = exportsUnder(path.join(root, "src"));
  const items = [];

  for (const ref of captures(text, /\bnpm run ([\w:-]+(?:\.[\w:-]+)*)/g)) {
    if (!Object.hasOwn(scripts, ref)) {
      items.push({ type: "script", ref, detail: `\`npm run ${ref}\` is not a script in package.json` });
    }
  }

  for (const ref of captures(text, /`((?:src|test)\/[^`\s]*)`/g)) {
    if (!fs.existsSync(path.join(root, ref))) {
      items.push({ type: "path", ref, detail: `\`${ref}\` does not exist` });
    }
  }

  const headings = captures(text, /^#{2,4}[ \t]+`(\w+)\(/gm);
  for (const ref of headings) {
    if (!exported.has(ref)) {
      items.push({ type: "function", ref, detail: `\`${ref}()\` is documented but no source file exports it` });
    }
  }

  // Only a file that documents functions is expected to cover all of them.
  if (headings.length > 0) {
    const words = new Set(text.match(/\w+/g));
    for (const ref of exported) {
      if (!words.has(ref)) items.push({ type: "undocumented", ref, detail: `\`${ref}()\` is exported but not documented` });
    }
  }

  return items.sort((a, b) => (a.type + a.ref).localeCompare(b.type + b.ref, "en"));
}

function toCandidate(file, items) {
  const fingerprint = sha256(items.map(label).join("|")).slice(0, 12);
  const id = `${file}#${fingerprint}`;
  return {
    id,
    key: id,
    family: file,
    title: `Fix ${items.length} drifted ${items.length === 1 ? "reference" : "references"} in ${file}`,
    priority: items.length,
    data: { file, items },
  };
}

function checkDrift(root, { file, items }) {
  const name = "no-drift-left";
  try {
    const stale = scanDoc(root, file);
    if (stale.length === 0) return { name, ok: true, detail: `all ${items.length} references fixed` };
    return { name, ok: false, detail: `still stale: ${stale.map(label).join(", ")}` };
  } catch (error) {
    return { name, ok: false, detail: error.message };
  }
}

export function createDocsDriftChore({ docsDir = "docs", frozen = FROZEN_DOCS } = {}) {
  return {
    name: "docs-drift",
    description: "Bring one markdown file back in line with the code it describes.",

    async detect({ repo }) {
      return listFiles(path.join(repo, docsDir), ".md").flatMap((full) => {
        const file = path.relative(repo, full).replaceAll("\\", "/");
        if (pathMatches(file, frozen)) return [];
        const items = scanDoc(repo, file);
        return items.length > 0 ? [toCandidate(file, items)] : [];
      });
    },

    prompt({ data: { file, items } }) {
      const instruction =
        `Edit only ${file}. Fix these stale references by correcting or removing them ` +
        "(add a short entry for an undocumented export). Do not touch any code.";
      return [instruction, ...items.map((item) => `- ${item.detail}`)].join("\n");
    },

    allowedPaths: (candidate) => [candidate.data.file],

    async check({ wt, env, run, candidate }) {
      const { file } = candidate.data;
      const drift = checkDrift(wt.path, candidate.data);

      const base = await run("git", ["show", `${wt.baseCommit}:${file}`], { cwd: wt.path, env });
      if (base.code !== 0) {
        // Without the base version there is nothing to compare against, so neither check can pass.
        const detail = `cannot read ${file} at the base commit`;
        return [drift, { name: "not-gutted", ok: false, detail }, { name: "title-kept", ok: false, detail }];
      }

      // A deleted file counts as an empty one.
      const full = path.join(wt.path, file);
      const current = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
      const before = countFilled(base.stdout);
      const after = countFilled(current);
      const title = toLines(base.stdout).find((line) => line.startsWith("# "));

      return [
        drift,
        {
          name: "not-gutted",
          ok: after >= Math.ceil(MIN_KEPT_SHARE * before),
          detail: `${before} -> ${after} non-empty lines`,
        },
        {
          name: "title-kept",
          ok: title === undefined || toLines(current).includes(title),
          detail: title ?? "no title",
        },
      ];
    },
  };
}
