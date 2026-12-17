import fs from "node:fs";
import path from "node:path";

const DAY = 86_400_000;
const STABLE = /^\d+\.\d+\.\d+$/;
const REGISTRY = "https://registry.npmjs.org/";

const parse = (v) => v.split(".").map(Number);
export function compareVersions(a, b) {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
export const bumpType = (from, to) => {
  const [f, t] = [parse(from), parse(to)];
  return f[0] !== t[0] ? "major" : f[1] !== t[1] ? "minor" : "patch";
};

/** Newest stable version above `current` that has been published for at least `minAgeDays`. */
export function pickTarget({ current, times, now, minAgeDays }) {
  const eligible = Object.entries(times)
    .filter(([v]) => STABLE.test(v) && compareVersions(v, current) > 0)
    .filter(([, published]) => now - Date.parse(published) >= minAgeDays * DAY)
    .map(([v]) => v)
    .sort(compareVersions);
  return eligible.at(-1) ?? null;
}

/** Real registry lookup. Run with the stripped environment; only the public registry is contacted. */
async function registryTimes(name, { run, env }) {
  const r = await run("npm", ["view", name, "time", "--json", "--registry", REGISTRY], { env, timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`registry lookup failed for ${name}: ${r.stderr.trim().slice(0, 200)}`);
  const times = JSON.parse(r.stdout);
  delete times.created;
  delete times.modified;
  return times;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const exactVersion = (range) => (STABLE.test(range) ? range : null);

export function createDependencyChore({ minAgeDays = 7, fetchTimes } = {}) {
  const times = (name, ctx) => (fetchTimes ? fetchTimes(name) : registryTimes(name, ctx));

  return {
    name: "dependency-watch",
    description: "Bump one outdated, pinned dependency to the newest release that is at least a week old.",

    async detect({ repo, env, now, run }) {
      const manifest = readJson(path.join(repo, "package.json"));
      const declared = { ...manifest.dependencies, ...manifest.devDependencies };
      const out = [];
      for (const [name, range] of Object.entries(declared)) {
        const current = exactVersion(range);
        if (!current) continue; // only exact pins are rewritten; ranges move on their own
        const target = pickTarget({ current, times: await times(name, { run, env }), now: Date.parse(now()), minAgeDays });
        if (!target) continue;
        const type = bumpType(current, target);
        out.push({
          id: `${name}@${current}->${target}`,
          key: `${name}@${target}`,
          family: name,
          title: `Bump ${name} ${current} -> ${target} (${type})`,
          priority: { patch: 3, minor: 2, major: 1 }[type],
          data: { name, from: current, to: target, type }
        });
      }
      return out;
    },

    prompt(c) {
      const { name, to } = c.data;
      return `Edit package.json only: set the "${name}" dependency to exactly "${to}" (no range prefix). Run no commands. Change nothing else.`;
    },

    /** Tirion's shell has no network when unattended, so the lockfile is regenerated here, without running any package script. */
    async finalize({ wt, env, run }) {
      const r = await run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: wt.path, env, timeoutMs: 180_000 });
      return r.code === 0 ? { ok: true } : { ok: false, detail: (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") };
    },

    allowedPaths: () => ["package.json", "package-lock.json"],

    async check({ wt, env, run, candidate, now }) {
      const { name, from, to } = candidate.data;
      const results = [];
      const add = (n, ok, detail) => results.push({ name: n, ok, detail });
      const show = async (file) => {
        const r = await run("git", ["show", `${wt.baseCommit}:${file}`], { cwd: wt.path, env });
        return r.code === 0 ? JSON.parse(r.stdout) : null;
      };

      const before = await show("package.json");
      const after = readJson(path.join(wt.path, "package.json"));
      const section = ["dependencies", "devDependencies"].find((s) => before?.[s]?.[name] !== undefined);
      const expected = structuredClone(before);
      if (section) expected[section][name] = to;
      add("manifest-only-target-changed", JSON.stringify(after) === JSON.stringify(expected) && after[section]?.[name] === to,
        section ? `${name}: ${before[section][name]} -> ${after[section]?.[name]}` : `${name} not found in the manifest at the base commit`);

      const lockBefore = await show("package-lock.json");
      const lockAfter = readJson(path.join(wt.path, "package-lock.json"));
      const entry = lockAfter.packages?.[`node_modules/${name}`];
      add("lockfile-resolves-target", entry?.version === to && typeof entry?.integrity === "string",
        `lockfile has ${name}@${entry?.version ?? "missing"}${entry?.integrity ? " with integrity" : " without integrity"}`);

      const moved = Object.entries(lockAfter.packages ?? {}).filter(([k, v]) => k !== "" && JSON.stringify(v) !== JSON.stringify(lockBefore?.packages?.[k]));
      const badHost = moved.filter(([, v]) => v.resolved && !v.resolved.startsWith(REGISTRY));
      add("only-public-registry", badHost.length === 0, badHost.length ? `non-registry sources: ${badHost.map(([k]) => k).join(", ")}` : `${moved.length} lockfile entries changed, all from ${REGISTRY}`);

      const scripts = (lock) => new Set(Object.entries(lock?.packages ?? {}).filter(([, v]) => v.hasInstallScript).map(([k]) => k));
      const had = scripts(lockBefore);
      const gained = [...scripts(lockAfter)].filter((k) => !had.has(k));
      add("no-new-install-scripts", gained.length === 0, gained.length ? `new install scripts: ${gained.join(", ")}` : "no package gained an install script");

      // Re-checked here from the registry, not taken from the candidate the detector produced.
      try {
        const published = (await times(name, { run, env }))[to];
        const age = (Date.parse(now()) - Date.parse(published)) / DAY;
        add("release-age", Number.isFinite(age) && age >= minAgeDays, `${to} was published ${Number.isFinite(age) ? age.toFixed(1) : "unknown"} days ago (minimum ${minAgeDays})`);
      } catch (error) {
        add("release-age", false, `could not verify release age: ${error.message}`);
      }

      add("moved-forward", compareVersions(to, from) > 0, `${from} -> ${to}`);
      return results;
    }
  };
}
