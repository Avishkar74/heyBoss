import fs from "node:fs";
import path from "node:path";
import { SEVERITIES, affects, fetchOsvAdvisories, worstSeverity } from "./advisories.mjs";

const REGISTRY = "https://registry.npmjs.org/";
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EXACT_STABLE = /^\d+\.\d+\.\d+$/;
const SECTIONS = ["dependencies", "devDependencies"];
const PRIORITY = { patch: 3, minor: 2, major: 1 };
const MAX_AGE_IN_ORDER = 9999;

// The order candidates are worked on, highest number first: severity (critical, high, moderate, low, unknown, then
// not vulnerable), then patch before minor before major, then the release that has been public longest.
function priorityOf({ severity, type, age }) {
  const bySeverity = severity === undefined ? 0 : SEVERITIES.length - SEVERITIES.indexOf(severity);
  return bySeverity * 100_000 + PRIORITY[type] * 10_000 + Math.min(Math.floor(age), MAX_AGE_IN_ORDER);
}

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

const idsOf = (advisories) => advisories.map((advisory) => advisory.id);

/**
 * What to do about the advisories of an installed version: { fix, unfixed, waiting }.
 *   unfixed  advisories that no published release above `current` escapes
 *   waiting  { advisories, version } where a fix is published but not public long enough yet
 *   fix      { version, type, advisories } for the most severe advisories that can be fixed now, or null
 * The newest release of the smallest bump wins. A breaking major is offered only when no patch or minor fixes the
 * same advisories, not even one that is still too young: waiting a few days is better than a breaking change.
 */
export function planFix({ current, times, advisories, now, minAgeDays }) {
  const releases = Object.keys(times)
    .filter((version) => EXACT_STABLE.test(version) && compareVersions(version, current) > 0)
    .sort((a, b) => compareVersions(b, a));
  const clearing = (group) => releases.filter((version) => group.every((advisory) => !affects(advisory, version)));
  const oldEnough = (version) => ageInDays(times[version], now) >= minAgeDays;

  const unfixed = advisories.filter((advisory) => clearing([advisory]).length === 0);
  const waiting = [];
  for (const severity of SEVERITIES) {
    const group = advisories.filter((advisory) => advisory.severity === severity && !unfixed.includes(advisory));
    if (group.length === 0) continue;
    const fixes = clearing(group);
    const types = fixes.some((version) => bumpType(current, version) !== "major") ? ["patch", "minor"] : ["major"];
    for (const type of types) {
      const version = fixes.find((candidate) => bumpType(current, candidate) === type && oldEnough(candidate));
      if (version === undefined) continue;
      const cleared = advisories.filter((advisory) => !affects(advisory, version));
      return { fix: { version, type, severity, advisories: cleared }, unfixed, waiting };
    }
    if (fixes.length > 0) waiting.push({ advisories: group, version: fixes.at(-1) });
  }
  return { fix: null, unfixed, waiting };
}

const severityPhrase = (severity) => (severity === "unknown" ? "vulnerability of unknown severity" : `${severity} vulnerability`);

function fixCandidate({ name, current, times, now, fix }) {
  const { version, type, severity, advisories } = fix;
  const how = type === "major" ? "fix requires a major, breaking" : type;
  const ids = idsOf(advisories);
  return {
    id: `${name}@${current}->${version}`,
    key: `${name}@${version}`,
    family: name,
    title: `Fix ${severityPhrase(severity)} in ${name} ${current} -> ${version} (${how})`,
    detail: `severity ${severity}; ${how}; fixes ${ids.join(", ")}`,
    priority: priorityOf({ severity, type, age: ageInDays(times[version], now) }),
    data: { name, from: current, to: version, type, severity, advisories: ids, breaking: type === "major" },
  };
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

export function createDependencyChore({ minAgeDays = 7, fetchTimes, fetchAdvisories = fetchOsvAdvisories } = {}) {
  const lookupTimes = async (name, ctx) => (fetchTimes ? fetchTimes(name) : fetchRegistryTimes(name, ctx));

  // Asks the registry again: the candidate's word is not evidence of when a version was published.
  async function checkReleaseAge({ env, run, candidate, now }) {
    const { name, to } = candidate.data;
    const times = await lookupTimes(name, { env, run });
    const age = ageInDays(times[to], Date.parse(now()));
    if (!Number.isFinite(age)) return { ok: false, detail: `no publish date found for ${name}@${to}` };
    return { ok: age >= minAgeDays, detail: `${name}@${to} is ${age.toFixed(1)} days old (minimum ${minAgeDays})` };
  }

  // Asks OSV about the target itself. A fix must fix what it claims, and no bump may bring in a known vulnerability.
  // Without an answer a fix is not proven, so it fails; a plain bump passes and says that nothing is known.
  async function checkAdvisories({ candidate }) {
    const { name, from, to, advisories: claimed = [] } = candidate.data;
    let onTarget;
    let before;
    try {
      onTarget = idsOf(await fetchAdvisories(name, to));
      before = onTarget.length === 0 ? [] : idsOf(await fetchAdvisories(name, from));
    } catch (error) {
      return { ok: claimed.length === 0, detail: `no advisory answer for ${name} ${from} -> ${to}: ${error.message}` };
    }
    const unfixed = claimed.filter((id) => onTarget.includes(id));
    if (unfixed.length > 0) return { ok: false, detail: `${name}@${to} is still affected by ${unfixed.join(", ")}` };
    if (onTarget.length === 0) return { ok: true, detail: `OSV lists no advisory for ${name}@${to}` };
    const added = onTarget.filter((id) => !before.includes(id));
    return {
      ok: added.length === 0,
      detail: added.length ? `${name}@${to} brings in ${added.join(", ")}` : `${name}@${to} is still affected by ${onTarget.join(", ")}, as before`,
    };
  }

  const checks = {
    "manifest-only-target-changed": checkManifest,
    "lockfile-resolves-target": checkLockfileTarget,
    "only-public-registry": checkRegistry,
    "no-new-install-scripts": checkInstallScripts,
    "release-age": checkReleaseAge,
    "moved-forward": checkMovedForward,
    advisories: checkAdvisories,
  };

  return {
    name: "dependency-watch",
    description: `Fix one vulnerable or bump one outdated, exactly pinned dependency, to a stable release that is at least ${minAgeDays} days old.`,

    // One candidate per package at most. What gives no candidate and must not go unsaid is handed to `note`: a
    // vulnerability with no fix, a fix that is still too young, and packages OSV gave no answer for.
    async detect({ repo, env, now, run, note = () => {} }) {
      const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
      const declared = { ...manifest.dependencies, ...manifest.devDependencies };
      const at = Date.parse(now());
      const candidates = [];
      const unanswered = [];
      for (const [name, current] of Object.entries(declared)) {
        if (!EXACT_STABLE.test(current)) {
          unanswered.push(`${name} (not pinned to an exact version)`);
          continue;
        }
        const times = await lookupTimes(name, { env, run });
        let advisories = [];
        try {
          advisories = await fetchAdvisories(name, current);
        } catch (error) {
          unanswered.push(`${name}@${current} (${error.message})`);
        }
        const { fix, unfixed, waiting } = planFix({ current, times, advisories, now: at, minAgeDays });
        if (unfixed.length > 0) {
          const what = unfixed.length === 1 ? "a known vulnerability" : `${unfixed.length} known vulnerabilities`;
          note(`${name}@${current} has ${what} with no fix available, severity ${worstSeverity(unfixed)}: ${idsOf(unfixed).join(", ")}`);
        }
        for (const { version, advisories: group } of waiting) {
          note(`${name}@${current} is vulnerable, severity ${worstSeverity(group)}: the fix ${version} has not been public for ${minAgeDays} days yet: ${idsOf(group).join(", ")}`);
        }
        if (fix) {
          candidates.push(fixCandidate({ name, current, times, now: at, fix }));
          continue;
        }
        const target = pickTarget({ current, times, now: at, minAgeDays });
        if (target === null) continue;
        const type = bumpType(current, target);
        candidates.push({
          id: `${name}@${current}->${target}`,
          key: `${name}@${target}`,
          family: name,
          title: `Bump ${name} ${current} -> ${target} (${type})`,
          priority: priorityOf({ type, age: ageInDays(times[target], at) }),
          data: { name, from: current, to: target, type },
        });
      }
      if (unanswered.length > 0) note(`no advisory answer, so not known to be free of vulnerabilities: ${unanswered.join(", ")}`);
      return candidates.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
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
