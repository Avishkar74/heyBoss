import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../../harness/util.mjs";

const walk = (dir, ext, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out;
};

/** Names a CommonJS source file exports, from `module.exports = { a, b }` or `exports.a =`. */
export function exportedNames(source) {
  const names = new Set();
  const block = source.match(/module\.exports\s*=\s*\{([^}]*)\}/);
  if (block) for (const part of block[1].split(",")) { const n = part.split(":")[0].trim(); if (/^\w+$/.test(n)) names.add(n); }
  for (const m of source.matchAll(/\bexports\.(\w+)\s*=/g)) names.add(m[1]);
  return names;
}

/**
 * Compare one markdown file with the code around it. Returns the references that no longer hold:
 *   script     `npm run x` where package.json has no script x
 *   path       a `src/...` or `test/...` path that does not exist
 *   function   an API heading for a function that no source file exports
 *   undocumented  an exported function that appears nowhere in the file
 */
export function scanDoc(root, docFile) {
  const text = fs.readFileSync(path.join(root, docFile), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const exported = new Set();
  for (const file of walk(path.join(root, "src"), ".js")) for (const n of exportedNames(fs.readFileSync(file, "utf8"))) exported.add(n);

  const items = [];
  for (const m of text.matchAll(/npm run ([\w:-]+)/g)) {
    if (!pkg.scripts?.[m[1]]) items.push({ type: "script", ref: m[1], detail: `\`npm run ${m[1]}\` is not a script in package.json` });
  }
  for (const m of text.matchAll(/`((?:src|test)\/[^`\s]+)`/g)) {
    if (!fs.existsSync(path.join(root, m[1]))) items.push({ type: "path", ref: m[1], detail: `\`${m[1]}\` does not exist` });
  }
  const documented = new Set();
  for (const m of text.matchAll(/^#{2,4}\s+`(\w+)\(/gm)) {
    documented.add(m[1]);
    if (!exported.has(m[1])) items.push({ type: "function", ref: m[1], detail: `\`${m[1]}()\` is documented but no source file exports it` });
  }
  if (documented.size > 0) {
    for (const name of exported) if (!new RegExp(`\\b${name}\\b`).test(text)) items.push({ type: "undocumented", ref: name, detail: `\`${name}()\` is exported but not documented` });
  }
  return items.sort((a, b) => (a.type + a.ref).localeCompare(b.type + b.ref));
}

export function createDocsDriftChore({ docsDir = "docs" } = {}) {
  return {
    name: "docs-drift",
    description: "Bring one markdown file back in line with the code it describes.",

    async detect({ repo }) {
      const out = [];
      for (const abs of walk(path.join(repo, docsDir), ".md")) {
        const file = path.relative(repo, abs).replace(/\\/g, "/");
        const items = scanDoc(repo, file);
        if (items.length === 0) continue;
        const fingerprint = sha256(items.map((i) => `${i.type}:${i.ref}`).join("|")).slice(0, 12);
        out.push({
          id: `${file}#${fingerprint}`,
          key: `${file}#${fingerprint}`,
          family: file,
          title: `Fix ${items.length} drifted reference${items.length === 1 ? "" : "s"} in ${file}`,
          priority: items.length,
          data: { file, items }
        });
      }
      return out;
    },

    prompt(c) {
      const list = c.data.items.map((i) => `- ${i.detail}`).join("\n");
      return `Edit only ${c.data.file}. Fix these stale references by correcting or removing them (add a short entry for an undocumented export). Do not touch any code.\n${list}`;
    },

    allowedPaths: (c) => [c.data.file],

    async check({ wt, env, run, candidate }) {
      const { file, items } = candidate.data;
      const results = [];
      const remaining = scanDoc(wt.path, file);
      results.push({ name: "no-drift-left", ok: remaining.length === 0, detail: remaining.length ? `still stale: ${remaining.map((i) => `${i.type}:${i.ref}`).join(", ")}` : `all ${items.length} references fixed` });

      const base = await run("git", ["show", `${wt.baseCommit}:${file}`], { cwd: wt.path, env });
      const before = base.stdout.split(/\r?\n/).filter(Boolean).length;
      const after = fs.readFileSync(path.join(wt.path, file), "utf8").split(/\r?\n/).filter(Boolean).length;
      results.push({ name: "not-gutted", ok: after >= Math.ceil(before * 0.6), detail: `${before} -> ${after} non-empty lines` });

      const heading = base.stdout.split(/\r?\n/).find((l) => l.startsWith("# "));
      results.push({ name: "title-kept", ok: !heading || fs.readFileSync(path.join(wt.path, file), "utf8").includes(heading), detail: heading ?? "no title" });
      return results;
    }
  };
}
