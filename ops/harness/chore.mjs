/**
 * Chore contract. A chore is a plugin that brings its own detector and its own
 * definition of a good change. The loop treats every chore the same way.
 *
 * A chore is an object with:
 *   name                      kebab-case id, used in branch names and the audit log
 *   detect(ctx)               -> Candidate[]        proposals that could be worked on tonight
 *   prompt(candidate)         -> string             instruction handed to the builder
 *   allowedPaths(candidate)   -> string[]           exact files, or directory prefixes ending in "/",
 *                                                   that the change may touch
 *   check(ctx)                -> Check[]            the chore's own verdict on the finished change
 *   finalize(ctx)  (optional) -> {ok, detail?}      mechanical step run after the builder, e.g.
 *                                                   regenerating derived files
 *   baseRef(candidate) (optional) -> string         the commit the work starts from; the repository's HEAD without it
 *   publish(ctx)   (optional) -> {ok, detail}       called once, only for an accepted and attested change. It cannot
 *                                                   change the decision; its detail reaches the morning report
 *
 * Candidate: { id, key, family, title, detail?, priority?, data?, hold? }
 *   key     stable identity of one proposal; a rejected key is not proposed again
 *   family  group of related proposals; repeated rejections lower the family's rank
 *   hold    why nothing may be built for it. It is recorded as skipped with this reason and told to a person
 * Check: { name, ok, detail }
 *
 * ctx for detect:   { repo, env, now, run, note }
 *   note(text)  something a person must be told that is not a candidate; it reaches the morning report
 * ctx for check:    { repo, wt, env, run, candidate, files, now }
 * ctx for finalize: { wt, env, run, candidate }
 * ctx for publish:  { wt, commit, run, candidate }
 */

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const REQUIRED_FUNCTIONS = ["detect", "prompt", "allowedPaths", "check"];
const REQUIRED_CANDIDATE_STRINGS = ["id", "key", "family", "title"];

export function validateChore(chore) {
  if (!chore || typeof chore !== "object") return ["chore must be an object"];
  const problems = [];
  if (typeof chore.name !== "string" || !NAME_PATTERN.test(chore.name)) {
    problems.push("name must be kebab-case");
  }
  for (const fn of REQUIRED_FUNCTIONS) {
    if (typeof chore[fn] !== "function") problems.push(`${fn} must be a function`);
  }
  return problems;
}

export function validateCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return ["candidate must be an object"];
  const problems = [];
  for (const field of REQUIRED_CANDIDATE_STRINGS) {
    if (typeof candidate[field] !== "string" || candidate[field] === "") {
      problems.push(`candidate.${field} must be a non-empty string`);
    }
  }
  if (candidate.hold !== undefined && (typeof candidate.hold !== "string" || candidate.hold === "")) {
    problems.push("candidate.hold must be a non-empty string");
  }
  if (candidate.priority !== undefined && typeof candidate.priority !== "number") {
    problems.push("candidate.priority must be a number");
  }
  return problems;
}

// NFC, forward slashes and lower case, so case and Unicode-form tricks cannot slip past a pattern.
const normalisePath = (p) => String(p).normalize("NFC").replace(/\\/g, "/").toLowerCase();

/**
 * True when `file` equals a pattern exactly, or falls under a pattern ending in "/".
 * Compared case-insensitively after Unicode NFC normalisation and backslash-to-slash.
 */
export function pathMatches(file, patterns) {
  const target = normalisePath(file);
  return patterns.some((raw) => {
    const pattern = normalisePath(raw);
    return pattern.endsWith("/") ? target.startsWith(pattern) : target === pattern;
  });
}
