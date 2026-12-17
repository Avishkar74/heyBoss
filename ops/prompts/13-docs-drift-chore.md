Create the file ops/chores/docs-drift/index.mjs. Touch no other file.
Node 24 ES module. Imports: fs, path, { sha256 } from "../../harness/util.mjs".
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/chores/docs-drift/index.mjs
Implements the chore contract described at the top of ops/harness/chore.mjs (read that comment first).

Purpose: bring one markdown file under docs/ back in line with the code it describes.
Exports:
- exportedNames(source): Set of names a CommonJS source exports, from `module.exports = { a, b: c }` (take the key before ":" when it is a word) and from `exports.x =` assignments.
- scanDoc(root, docFile): reads root/docFile, root/package.json and every .js file under root/src (skip node_modules and dot-directories). Returns an array of { type, ref, detail } sorted by type+ref, for:
   * "script": each `npm run <name>` in the text where package.json scripts has no <name>; detail "`npm run x` is not a script in package.json".
   * "path": each backticked path starting "src/" or "test/" (no spaces) that does not exist under root; detail "`p` does not exist".
   * "function": each heading line (## to ####) of the form "### `name(" whose name is not exported by any source file; detail "`name()` is documented but no source file exports it".
   * "undocumented": ONLY when the file has at least one such function heading: each exported name that does not appear as a whole word anywhere in the text; detail "`name()` is exported but not documented".
- createDocsDriftChore({ docsDir = "docs" } = {}) -> chore { name: "docs-drift", description, detect, prompt, allowedPaths, check } (no finalize).
  detect({ repo }): for every .md under repo/docsDir with non-empty scanDoc, a candidate: file relative path with "/" separators; fingerprint = first 12 hex of sha256 of items as `${type}:${ref}` joined by "|"; id = key = `${file}#${fingerprint}`; family = file; title `Fix ${n} drifted reference(s) in ${file}` (singular when 1); priority = number of items; data { file, items }.
  prompt(c): `Edit only ${file}. Fix these stale references by correcting or removing them (add a short entry for an undocumented export). Do not touch any code.` followed by a newline and each item's detail as "- detail" lines.
  allowedPaths(c): [c.data.file].
  check({ wt, env, run, candidate }): [ { name: "no-drift-left", ok: scanDoc(wt.path, file) is empty, detail "all N references fixed" or "still stale: type:ref, ..." }, { name: "not-gutted", ok: the file's non-empty line count is >= ceil(0.6 * the base version's count) (base via `git show <wt.baseCommit>:<file>` with run(), cwd wt.path), detail "before -> after non-empty lines" }, { name: "title-kept", ok: the base file's first line starting "# " is still present in the new file (ok when there was none), detail the heading or "no title" } ].
