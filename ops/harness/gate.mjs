import { changedFiles } from "./worktree.mjs";
import { pathMatches } from "./chore.mjs";
import { canonical, run as defaultRun, sha256, tail } from "./util.mjs";

const DETAIL_LIMIT = 1500;
const LINK_MODES = new Set(["120000", "160000"]);

const stage = (name, status, detail) => ({
  name,
  status,
  ok: status === "passed",
  detail: String(detail ?? "").slice(0, DETAIL_LIMIT),
});

const skippedStage = (name) => stage(name, "skipped", "an earlier stage failed");

const reasonOf = (error) => String(error?.message ?? error);

const fileList = (entries) => entries.map((f) => f.path).join(", ");

// A path the scope check cannot trust: traversal, a quoted (C-escaped) path, or an absolute path.
const isUnsafePath = (file) => {
  if (typeof file !== "string" || file === "") return true;
  const p = file.normalize("NFC").replace(/\\/g, "/");
  return p.includes("..") || p.includes('"') || p.startsWith("/");
};

// Same normalisation as pathMatches in chore.mjs: NFC, forward slashes, lower case.
const normalisePath = (p) => String(p).normalize("NFC").replace(/\\/g, "/").toLowerCase();

// Removes every trailing "/" by scanning from the end: linear, whatever the input.
const trimTrailingSlashes = (text) => {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
};

const MAX_EXEMPTIONS = 3;
const NEVER_EXEMPT_PREFIXES = [".git/", ".github/", "ops/", "runs/", ".nightshift/"];
const NEVER_EXEMPT_FILES = ["nightshift.config.json", "sonar-project.properties"];
const GLOB_CHARS = /[*?[\]{}!]/;
const REGULAR_MODES = new Set(["100644", "100755"]);

// The never-exemptable file names: the generic ones plus the operator's config.neverExemptPaths.
// Returns null when that config key is missing or not an array: then no exemption is possible (fail closed).
const neverExemptNames = (config) => {
  const extra = config?.neverExemptPaths;
  if (!Array.isArray(extra)) return null;
  const names = extra
    .filter((e) => typeof e === "string" && e !== "")
    .map((e) => trimTrailingSlashes(normalisePath(e)).split("/").pop());
  return new Set([...NEVER_EXEMPT_FILES, ...names]);
};

// An entry that may never be exempted, whatever the chore says. Files are matched by name in any directory.
const isNeverExempt = (entry, names) => {
  const p = normalisePath(entry).replace(/^\.\/+/, "");
  if (p.split("/").includes(".git")) return true;
  if (NEVER_EXEMPT_PREFIXES.some((prefix) => p.startsWith(prefix) || p === prefix.slice(0, -1))) return true;
  const base = trimTrailingSlashes(p).split("/").pop();
  return names.has(base);
};

// An entry that can name one exact file: a non-empty string, no directory prefix, no glob, nothing unsafe.
const isExactEntry = (entry) =>
  typeof entry === "string" && entry !== "" && !entry.endsWith("/") && !entry.endsWith("\\") &&
  !GLOB_CHARS.test(entry) && !isUnsafePath(entry);

// True when `file` is a regular blob tracked at baseCommit under exactly this path (real git, never the faked run).
async function trackedAtBase(wt, file, env) {
  if (typeof wt?.baseCommit !== "string" || wt.baseCommit === "") return false;
  const result = await defaultRun(
    "git",
    ["-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "--literal-pathspecs",
      "ls-tree", "-z", "--full-tree", wt.baseCommit, "--", file],
    { cwd: wt.path, env, timeoutMs: 60_000 },
  );
  if (result?.code !== 0) return false;
  const entries = String(result.stdout ?? "").split("\0").filter(Boolean);
  if (entries.length !== 1) return false;
  // "<mode> SP <type> SP <object> TAB <path>"
  const match = /^(\d{6}) (\w+) [0-9a-f]+\t(.*)$/s.exec(entries[0]);
  return Boolean(match) && REGULAR_MODES.has(match[1]) && match[2] === "blob" && match[3] === file;
}

/**
 * The protectedPaths exemption a chore may declare through unprotect(candidate).
 * Returns { error } to fail scope, otherwise { exempt: Set of exempted file paths, lines, notes }.
 * It only decides which protected hits are forgiven; every other scope check still applies.
 */
async function resolveExemptions({ wt, env, config, chore, candidate, files, allowed, protectedPatterns }) {
  const none = (notes = []) => ({ exempt: new Set(), lines: [], notes });
  if (typeof chore?.unprotect !== "function") return none();
  const neverNames = neverExemptNames(config);
  // Fail closed: without the operator's list, unprotect is not even called and scope is unchanged.
  if (neverNames === null) return none(["exemptions disabled: config.neverExemptPaths missing"]);
  let declared;
  try {
    declared = chore.unprotect(candidate);
  } catch (error) {
    return none([`note: chore unprotect threw, no exemption: ${reasonOf(error)}`]);
  }
  if (!Array.isArray(declared)) return none();

  const forbidden = declared.filter((e) => typeof e === "string" && e !== "" && isNeverExempt(e, neverNames));
  if (forbidden.length > 0) {
    return { error: `chore unprotect names never-exemptable paths: ${forbidden.join(", ")}` };
  }
  if (declared.length > MAX_EXEMPTIONS) {
    return { error: `chore unprotect lists ${declared.length} entries, at most ${MAX_EXEMPTIONS} are allowed` };
  }

  const allowedExact = new Set(allowed.filter(isExactEntry).map(normalisePath));
  const keys = new Set(declared.filter(isExactEntry).map(normalisePath).filter((k) => allowedExact.has(k)));
  if (keys.size === 0) return none();

  const name = String(chore.name ?? "unnamed");
  const exempt = new Set();
  const lines = [];
  for (const key of keys) {
    const hits = files.filter((f) => normalisePath(f.path) === key);
    // One entry forgives at most one changed file; case-colliding paths get nothing.
    if (hits.length !== 1) continue;
    const [f] = hits;
    if (!pathMatches(f.path, protectedPatterns)) continue;
    // Only a modification of a regular file tracked at base: never an added, deleted or renamed file.
    if (f.status !== "M") continue;
    if (f.mode !== undefined && !REGULAR_MODES.has(String(f.mode))) continue;
    if (!(await trackedAtBase(wt, f.path, env))) continue;
    exempt.add(f.path);
    lines.push(`exempted by chore ${name} (test fix, exact file, tracked at base): ${f.path}`);
  }
  if (exempt.size > MAX_EXEMPTIONS) {
    return { error: `more than ${MAX_EXEMPTIONS} exempted paths: ${[...exempt].join(", ")}` };
  }
  return { exempt, lines, notes: [] };
}

// A finite number, or a non-empty string that parses to one.
const isNumericValue = (value) => {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string" || value.trim() === "") return false;
  return Number.isFinite(Number(value));
};

// Maps whatever the analyser returned onto passed / failed / unavailable. Throws nothing it is not asked to.
function normaliseAnalysis(result) {
  if (!result || typeof result !== "object" || typeof result.status !== "string") {
    return { status: "unavailable", detail: "the analyser returned no result with a status" };
  }
  if (result.status === "failed") return { status: "failed", detail: result.detail };
  if (result.status !== "passed") {
    return { status: "unavailable", detail: `analyser status ${result.status}: ${String(result.detail ?? "")}` };
  }
  const { conditions } = result;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return { status: "unavailable", detail: "the analyser passed without any conditions, so nothing was evaluated" };
  }
  const missing = conditions.filter((c) => !c || typeof c !== "object" || !isNumericValue(c.actualValue));
  if (missing.length > 0) {
    const names = missing.map((c) => String(c?.metricKey ?? "unknown metric")).join(", ");
    return { status: "unavailable", detail: `Not computed: no numeric value for ${names}` };
  }
  return { status: "passed", detail: result.detail };
}

// The record of a proposed pull request, or null for anything that is not exactly that shape.
export function normaliseProposal(value) {
  if (!value || typeof value !== "object") return null;
  const { number, url, closed, branchDeleted } = value;
  if (!Number.isInteger(number) || number <= 0) return null;
  if (typeof url !== "string" || !url.startsWith("https://github.com/") || /\s/.test(url)) return null;
  if (typeof closed !== "boolean" || typeof branchDeleted !== "boolean") return null;
  return { number, url, closed, branchDeleted };
}

// Decides from observed results only: the working tree, the configured commands,
// the analyser and the chore's own checks. Nothing here reads an agent's report.
// Every stage body is guarded: an exception becomes a failed stage with its reason, and later stages are skipped.
export async function runGate({
  wt,
  config,
  chore,
  candidate,
  env,
  sonar,
  run = defaultRun,
  now = () => new Date().toISOString(),
}) {
  const stages = [];
  let files = [];
  let proposal = null;
  const allPassedSoFar = () => stages.every((s) => s.status === "passed");

  // 1. scope
  try {
    files = await changedFiles(wt, env);
    const allowed = chore.allowedPaths(candidate);
    if (!Array.isArray(allowed)) throw new Error("the chore's allowedPaths did not return an array");
    const unsafe = files.filter((f) => isUnsafePath(f.path));
    // mode is absent for callers whose changedFiles predates it; then the check is skipped.
    const links = files.filter((f) => f.mode !== undefined && LINK_MODES.has(String(f.mode)));
    const outside = files.filter((f) => !pathMatches(f.path, allowed));
    // Unsafe paths and links are rejected before any exemption is even considered.
    const exemption =
      files.length === 0 || unsafe.length > 0 || links.length > 0
        ? { exempt: new Set(), lines: [], notes: [] }
        : await resolveExemptions({ wt, env, config, chore, candidate, files, allowed, protectedPatterns: config.protectedPaths });
    const exempted = exemption.exempt ? [...exemption.exempt] : [];
    const protectedHits = files.filter(
      (f) => pathMatches(f.path, config.protectedPaths) && !(exemption.exempt?.has(f.path) ?? false),
    );
    const withNotes = (text) => [...(exemption.lines ?? []), text, ...(exemption.notes ?? [])].join("; ");
    const scopeStage = (status, text) => ({
      ...stage("scope", status, withNotes(text)),
      exempted,
      exemptions: [...(exemption.lines ?? [])],
    });

    if (files.length === 0) {
      stages.push(scopeStage("failed", "the builder changed nothing"));
    } else if (unsafe.length > 0) {
      stages.push(scopeStage("failed", `unsafe paths: ${fileList(unsafe)}`));
    } else if (links.length > 0) {
      const described = links.map((f) => `${f.path} (mode ${f.mode})`).join(", ");
      stages.push(scopeStage("failed", `symlinks or gitlinks are not allowed: ${described}`));
    } else if (exemption.error) {
      stages.push(scopeStage("failed", exemption.error));
    } else if (protectedHits.length > 0) {
      stages.push(scopeStage("failed", `protected paths touched: ${fileList(protectedHits)}`));
    } else if (outside.length > 0) {
      stages.push(scopeStage("failed", `outside the allowed paths: ${fileList(outside)}`));
    } else {
      stages.push(scopeStage("passed", files.map((f) => `${f.status} ${f.path}`).join("; ")));
    }
  } catch (error) {
    stages.push(stage("scope", "failed", `scope check threw: ${reasonOf(error)}`));
  }

  // 2. setup
  if (!allPassedSoFar()) {
    stages.push(skippedStage("setup"));
  } else {
    try {
      const setup = await run(config.install.cmd, config.install.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      const setupOk = setup?.code === 0;
      stages.push(
        stage("setup", setupOk ? "passed" : "failed", setupOk ? "installed" : tail(setup?.stderr || setup?.stdout)),
      );
    } catch (error) {
      stages.push(stage("setup", "failed", `setup threw: ${reasonOf(error)}`));
    }
  }

  // 3. the existing test run
  if (!allPassedSoFar()) {
    stages.push(skippedStage("tests"));
  } else {
    try {
      const tests = await run(config.test.cmd, config.test.args, {
        cwd: wt.path,
        env,
        timeoutMs: config.stepTimeoutMs,
      });
      stages.push(
        stage(
          "tests",
          tests?.code === 0 ? "passed" : "failed",
          tail(`${tests?.stdout ?? ""}${tests?.stderr ?? ""}`, 12),
        ),
      );
    } catch (error) {
      stages.push(stage("tests", "failed", `tests threw: ${reasonOf(error)}`));
    }
  }

  // 4. static analysis; an analyser that throws or reports anything unknown or unproven is unavailable
  if (!allPassedSoFar()) {
    stages.push(skippedStage("static-analysis"));
  } else {
    let analysis;
    try {
      const raw = await sonar.analyze({ wt });
      analysis = normaliseAnalysis(raw);
      proposal = normaliseProposal(raw?.proposal);
    } catch (error) {
      analysis = { status: "unavailable", detail: `analyser threw: ${reasonOf(error)}` };
      proposal = null;
    }
    stages.push(stage("static-analysis", analysis.status, analysis.detail));
  }

  // 5. the chore's own checks; only ok === true passes
  if (!allPassedSoFar()) {
    stages.push(skippedStage("chore-checks"));
  } else {
    let checks;
    try {
      checks = await chore.check({ wt, env, run, candidate, files, now });
    } catch (error) {
      checks = [{ name: "chore-check-threw", ok: false, detail: reasonOf(error) }];
    }
    if (!Array.isArray(checks) || checks.length === 0) {
      checks = [{ name: "chore-checks", ok: false, detail: "the chore returned no checks" }];
    }
    for (const check of checks) {
      const name = String(check?.name ?? "unnamed");
      stages.push(stage(`chore:${name}`, check?.ok === true ? "passed" : "failed", check?.detail));
    }
  }

  const pass = stages.length > 0 && allPassedSoFar();
  const digest = sha256(canonical(stages.map(({ name, status, detail }) => ({ name, status, detail }))));
  return { pass, digest, stages, files, proposal };
}
