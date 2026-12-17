Create the file ops/chores/dependency-watch/index.mjs. Touch no other file.
Node 24 ES module. Imports: fs, path. No other imports.
Behavioural reference (read it, then write your own implementation, do not copy it): .spec/chores/dependency-watch/index.mjs
This implements the chore contract described at the top of ops/harness/chore.mjs (read that comment first): name, detect, prompt, allowedPaths, check, finalize.

Purpose: bump ONE exactly-pinned dependency in the target package.json to the newest stable release that has been published for at least minAgeDays (default 7).
Exports:
- compareVersions(a, b): numeric compare of "x.y.z" strings (negative/0/positive).
- bumpType(from, to): "major" | "minor" | "patch" by the first differing component.
- pickTarget({ current, times, now, minAgeDays }): times = { version: isoDate }. Keep only strictly stable versions (/^\d+\.\d+\.\d+$/), greater than current, with now - Date.parse(published) >= minAgeDays days. Return the highest or null.
- createDependencyChore({ minAgeDays = 7, fetchTimes } = {}) -> chore { name: "dependency-watch", description, detect, prompt, finalize, allowedPaths, check }. times(name, ctx) uses fetchTimes(name) if given, else `run("npm", ["view", name, "time", "--json", "--registry", "https://registry.npmjs.org/"], { env, timeoutMs: 60000 })` parsing stdout as JSON and deleting its "created" and "modified" keys (throw `registry lookup failed for ${name}: ...` on non-zero exit).
  detect({ repo, env, now, run }): read repo/package.json; for each of dependencies+devDependencies whose version is an EXACT x.y.z pin (ranges are skipped), target = pickTarget({ current, times, now: Date.parse(now()), minAgeDays }); skip when null. Candidate: id `${name}@${current}->${target}`, key `${name}@${target}`, family name, title `Bump ${name} ${current} -> ${target} (${type})`, priority patch 3 / minor 2 / major 1, data { name, from, to, type }.
  prompt(c): `Edit package.json only: set the "${name}" dependency to exactly "${to}" (no range prefix). Run no commands. Change nothing else.` (short, under 250 chars).
  finalize({ wt, env, run }): run("npm", ["install","--package-lock-only","--ignore-scripts","--no-audit","--no-fund"], { cwd: wt.path, env, timeoutMs: 180000 }); ok on exit 0, else { ok:false, detail: last 3 lines of stderr||stdout joined by a space }. Comment why: the builder's shell has no network when unattended, so the lockfile is regenerated here without running any package script.
  allowedPaths: ["package.json", "package-lock.json"].
  check({ wt, env, run, candidate, now }): returns [{name, ok, detail}] with these names, each computed independently:
   * "manifest-only-target-changed": parse package.json at the base commit via run("git", ["show", `${wt.baseCommit}:package.json`], { cwd: wt.path, env }) and the file now in wt.path; expected = deep copy of the base with the target dep set to candidate.data.to in whichever section holds it; ok iff JSON.stringify(after) === JSON.stringify(expected) and that dep equals the target.
   * "lockfile-resolves-target": package-lock.json now has packages["node_modules/<name>"] with version === target and a string integrity.
   * "only-public-registry": every lockfile package entry (key not "") that changed versus the base lockfile and has a `resolved` URL must start with "https://registry.npmjs.org/".
   * "no-new-install-scripts": the set of lockfile packages with hasInstallScript after must not contain any not present before.
   * "release-age": re-fetch times(name) NOW (do not trust the candidate), age in days of the target version at now() must be >= minAgeDays; if the lookup throws, ok false with the message.
   * "moved-forward": compareVersions(to, from) > 0.
