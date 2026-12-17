/**
 * The chore contract. A chore is a plugin: it supplies a detector and its own definition of a good
 * change. The loop knows nothing else about it.
 *
 *   name                          short id, used in branch names and the audit log
 *   detect(ctx)                   -> Candidate[]            what could be improved tonight
 *   prompt(candidate)             -> string                 the instruction handed to the builder
 *   allowedPaths(candidate)       -> string[]               files (or "dir/" prefixes) the change may touch
 *   check(ctx)                    -> Check[]                the chore's own verdict on the finished change
 *   finalize(ctx)  (optional)     -> {ok, detail?}          mechanical step after the builder, e.g. regenerating derived files
 *
 * Candidate: { id, key, family, title, detail?, priority?, data? }
 *   key     stable identity of one proposal; a rejected key is not proposed again
 *   family  group of related proposals; repeated rejections lower the family's rank
 * Check: { name, ok, detail }
 *
 * ctx for detect:  { repo, env, now, run }
 * ctx for check:   { repo, wt (the finished worktree), env, run, candidate, files, now }
 */
export function validateChore(chore) {
  const problems = [];
  if (!chore || typeof chore !== "object") return ["chore must be an object"];
  if (typeof chore.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(chore.name)) problems.push("name must be kebab-case");
  for (const fn of ["detect", "prompt", "allowedPaths", "check"]) {
    if (typeof chore[fn] !== "function") problems.push(`${fn} must be a function`);
  }
  return problems;
}

export function validateCandidate(candidate) {
  const problems = [];
  if (!candidate || typeof candidate !== "object") return ["candidate must be an object"];
  for (const field of ["id", "key", "family", "title"]) {
    if (typeof candidate[field] !== "string" || candidate[field] === "") problems.push(`candidate.${field} must be a non-empty string`);
  }
  if (candidate.priority !== undefined && typeof candidate.priority !== "number") problems.push("candidate.priority must be a number");
  return problems;
}

/** True when `file` is covered by one of `patterns` (exact path, or a prefix ending in "/"). */
export function pathMatches(file, patterns) {
  const f = file.replace(/\\/g, "/");
  return patterns.some((p) => {
    const q = p.replace(/\\/g, "/");
    return q.endsWith("/") ? f.startsWith(q) : f === q;
  });
}
