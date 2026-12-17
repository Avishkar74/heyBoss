import fs from "node:fs";
import path from "node:path";

const REGISTRY = "https://registry.npmjs.org/";
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EXACT_STABLE = /^\d+\.\d+\.\d+$/;
const SECTIONS = ["dependencies", "devDependencies"];
const PRIORITY = { patch: 3, minor: 2, major: 1 };

const ageInDays = (published, now) => (now - Date.parse(published)) / MS_PER_DAY;

/** Numeric comparison of two "x.y.z" strings: negative, zero or positive. */
export function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function bumpType(from, to) {
  const [fromMajor, fromMinor] = from.split(".").map(Number);
  const [toMajor, toMinor] = to.split(".").map(Number);
  if (fromMajor !== toMajor) return "major";
  return fromMinor === toMinor ? "patch" : "minor";
}

/** Highest stable version above `current` that has been public for at least `minAgeDays`, or null. */
export function pickTarget({ current, times, now, minAgeDays }) {
  let best = null;
  for (const [version, published] of Object.entries(times)) {
    if (!EXACT_STABLE.test(version)) continue;
    if (compareVersions(version, best ?? current) <= 0) continue;
    // An unparseable date gives NaN, which fails this comparison and is skipped.
    if (ageInDays(published, now) >= minAgeDays) best = version;
  }
  return best;
}

async function fetchRegistryTimes(name, { run, env }) {
  const result = await run("npm", ["view", name, "time", "--json", "--registry", REGISTRY], { env, timeoutMs: 60000 });
  if (result.code !== 0) {
    throw new Error(`registry lookup failed for ${name}: ${result.stderr.trim().slice(0, 200)}`);
  }
  const times = JSON.parse(result.stdout);
  delete times.created;
  delete times.modified;
  return times;
}

function readWorktreeJson(wt, file) {
  return JSON.parse(fs.readFileSync(path.join(wt.path, file), "utf8"));
}

async function readBaseJson({ wt, env, run }, file) {
  const result = await run("git", ["show", `${wt.baseCommit}:${file}`], { cwd: wt.path, env });
  if (result.code !== 0) throw new Error(`cannot read ${file} at the base commit`);
  return JSON.parse(result.stdout);
}

async function readLockPackages(ctx) {
  // Without a readable base lockfile every entry counts as new, which is the strict reading.
  const base = await readBaseJson(ctx, "package-lock.json").catch(() => ({}));
  const current = readWorktreeJson(ctx.wt, "package-lock.json");
  return { before: base.packages ?? {}, after: current.packages ?? {} };
}

async function checkManifest(ctx) {
  const { name, to } = ctx.candidate.data;
  const expected = await readBaseJson(ctx, "package.json");
  const after = readWorktreeJson(ctx.wt, "package.json");
  const holders = SECTIONS.filter((section) => expected[section]?.[name] !== undefined);
  if (holders.length === 0) return { ok: false, detail: `${name} is not declared at the base commit` };

  // `expected` was parsed from git output just above, so it is already a private copy.
  for (const section of holders) expected[section][name] = to;
  const onTarget = holders.every((section) => after[section]?.[name] === to);
  const ok = onTarget && JSON.stringify(after) === JSON.stringify(expected);
  return { ok, detail: ok ? `only ${name} changed, to ${to}` : `package.json is not the base manifest with ${name} set to ${to}` };
}

async function checkLockfileTarget({ wt, candidate }) {
  const { name, to } = candidate.data;
  const entry = readWorktreeJson(wt, "package-lock.json").packages?.[`node_modules/${name}`];
  const hasIntegrity = typeof entry?.integrity === "string";
  return {
    ok: entry?.version === to && hasIntegrity,
    detail: `lockfile has ${name}@${entry?.version ?? "missing"} ${hasIntegrity ? "with" : "without"} integrity`,
  };
}

async function checkRegistry(ctx) {
  const { before, after } = await readLockPackages(ctx);
  const changed = Object.keys(after).filter((key) => key !== "" && JSON.stringify(after[key]) !== JSON.stringify(before[key]));
  const foreign = changed.filter((key) => after[key].resolved && !String(after[key].resolved).startsWith(REGISTRY));
  return {
    ok: foreign.length === 0,
    detail: foreign.length
      ? `resolved outside ${REGISTRY}: ${foreign.join(", ")}`
      : `${changed.length} changed lockfile entries, none resolved outside ${REGISTRY}`,
  };
}

async function checkInstallScripts(ctx) {
  const { before, after } = await readLockPackages(ctx);
  const added = Object.keys(after).filter((key) => after[key].hasInstallScript && !before[key]?.hasInstallScript);
  return {
    ok: added.length === 0,
    detail: added.length ? `new install scripts: ${added.join(", ")}` : "no new install scripts",
  };
}

async function checkMovedForward({ candidate }) {
  const { from, to } = candidate.data;
  return { ok: compareVersions(to, from) > 0, detail: `${from} -> ${to}` };
}

/** Run one check in isolation: an exception fails that check and leaves the others to report. */
async function verdict(name, evaluate, ctx) {
  try {
    return { name, ...(await evaluate(ctx)) };
  } catch (error) {
    return { name, ok: false, detail: error.message };
  }
}

export function createDependencyChore({ minAgeDays = 7, fetchTimes } = {}) {
  const lookupTimes = async (name, ctx) => (fetchTimes ? fetchTimes(name) : fetchRegistryTimes(name, ctx));

  // Asks the registry again: the candidate's word is not evidence of when a version was published.
  async function checkReleaseAge({ env, run, candidate, now }) {
    const { name, to } = candidate.data;
    const times = await lookupTimes(name, { env, run });
    const age = ageInDays(times[to], Date.parse(now()));
    if (!Number.isFinite(age)) return { ok: false, detail: `no publish date found for ${name}@${to}` };
    return { ok: age >= minAgeDays, detail: `${name}@${to} is ${age.toFixed(1)} days old (minimum ${minAgeDays})` };
  }

  const checks = {
    "manifest-only-target-changed": checkManifest,
    "lockfile-resolves-target": checkLockfileTarget,
    "only-public-registry": checkRegistry,
    "no-new-install-scripts": checkInstallScripts,
    "release-age": checkReleaseAge,
    "moved-forward": checkMovedForward,
  };

  return {
    name: "dependency-watch",
    description: `Bump one exactly pinned dependency to its newest stable release that is at least ${minAgeDays} days old.`,

    async detect({ repo, env, now, run }) {
      const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
      const declared = { ...manifest.dependencies, ...manifest.devDependencies };
      const candidates = [];
      for (const [name, current] of Object.entries(declared)) {
        if (!EXACT_STABLE.test(current)) continue;
        const times = await lookupTimes(name, { env, run });
        const target = pickTarget({ current, times, now: Date.parse(now()), minAgeDays });
        if (target === null) continue;
        const type = bumpType(current, target);
        candidates.push({
          id: `${name}@${current}->${target}`,
          key: `${name}@${target}`,
          family: name,
          title: `Bump ${name} ${current} -> ${target} (${type})`,
          priority: PRIORITY[type],
          data: { name, from: current, to: target, type },
        });
      }
      return candidates;
    },

    prompt({ data: { name, to } }) {
      return `Edit package.json only: set the "${name}" dependency to exactly "${to}" (no range prefix). Run no commands. Change nothing else.`;
    },

    // The builder's shell has no network when unattended, so it cannot update the lockfile.
    // It is regenerated here instead, without running any package script.
    async finalize({ wt, env, run }) {
      const args = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
      const result = await run("npm", args, { cwd: wt.path, env, timeoutMs: 180000 });
      if (result.code === 0) return { ok: true };
      const lines = (result.stderr || result.stdout).trim().split(/\r?\n/);
      return { ok: false, detail: lines.slice(-3).join(" ") };
    },

    allowedPaths: () => ["package.json", "package-lock.json"],

    check(ctx) {
      return Promise.all(Object.entries(checks).map(([name, evaluate]) => verdict(name, evaluate, ctx)));
    },
  };
}
