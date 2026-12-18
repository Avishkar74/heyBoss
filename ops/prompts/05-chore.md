Create the file ops/harness/chore.mjs. Touch no other file.
Node 24 ES module, no imports needed.
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/harness/chore.mjs

The chore contract. Start the file with a block comment documenting it (keep it short and exact):
A chore is a plugin with: name (kebab-case), detect(ctx) -> Candidate[], prompt(candidate) -> string, allowedPaths(candidate) -> string[] (exact files, or directory prefixes ending in "/"), check(ctx) -> [{name, ok, detail}], and an OPTIONAL finalize(ctx) -> {ok, detail?} (a mechanical step after the builder, e.g. regenerating derived files).
Candidate: { id, key, family, title, detail?, priority?, data? }. key = stable identity of one proposal; family = group of related proposals.
ctx for detect: { repo, env, now, run }. ctx for check: { repo, wt, env, run, candidate, files, now }. ctx for finalize: { wt, env, run, candidate }.
IMPORTANT: this file and everything else under ops/harness and ops/agents must never mention any specific chore. Do not use the words: dependency, semver, package.json, lockfile, outdated, doc, docs, readme, markdown, drift, changelog.

Exports:
- validateChore(chore): array of problem strings, [] when valid. Problems: not an object ("chore must be an object"); name not matching /^[a-z][a-z0-9-]*$/ ("name must be kebab-case"); each of detect, prompt, allowedPaths, check not a function ("<fn> must be a function").
- validateCandidate(candidate): array of problems. Not an object; id, key, family, title must each be a non-empty string ("candidate.<field> must be a non-empty string"); priority, when present, must be a number ("candidate.priority must be a number").
- pathMatches(file, patterns): true when file (backslashes normalised to "/") equals a pattern exactly, or a pattern ends with "/" and file starts with it. Patterns also have backslashes normalised.
