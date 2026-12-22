import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sha256 } from "../../harness/util.mjs";

const TEST_FILE = /\.test\.m?js$/;
const SEPARATOR = " > ";
const ASSERTION = /\bassert\b|\bexpect\b/g;
const WEAKENING_MARKERS = [".skip", ".todo", ".only", "{ skip", "{ todo", "{ only", "xit(", "xtest(", "describe.skip"];
const COMMENTED_ASSERTION = /^\s*\/\/.*\bassert/;

const toLines = (text) => text.split(/\r?\n/);
const count = (text, needle) => text.split(needle).length - 1;
const unescapeTap = (text) => text.replace(/\\(.)/g, "$1");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// UTF-16 code unit order, the same order as the default sort on strings.
function compareNames(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const RESULT_HEAD = /^(not ok|ok) \d+/;
const WHITESPACE = /\s/;
const WORD_CHAR = /\w/;
// The characters a regex "." does not match.
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/**
 * One TAP result line (already trimmed) as { ok, description, directive }, or null when it is not one.
 * Grammar: (ok|not ok) <number>[ - <description>][ # <directive word> ...]. The description runs up to
 * the first unescaped "#", a backslash escapes the next character, and trailing whitespace is not part
 * of it. Scans each character once, so it is linear in the line length.
 */
function parseResultLine(body) {
  const head = RESULT_HEAD.exec(body);
  if (!head) return null;
  let i = head[0].length;
  let description;
  if (body.startsWith(" - ", i)) {
    const start = i + 3;
    let end = start;
    i = start;
    while (i < body.length && body[i] !== "#") {
      if (body[i] === "\\") {
        if (i + 1 >= body.length || LINE_TERMINATOR.test(body[i + 1])) return null;
        i += 2;
        end = i;
      } else {
        if (!WHITESPACE.test(body[i])) end = i + 1;
        i += 1;
      }
    }
    description = body.slice(start, end);
    i = end;
  }
  while (i < body.length && WHITESPACE.test(body[i])) i += 1;
  let directive = "";
  if (i < body.length) {
    if (body[i] !== "#") return null;
    i += 1;
    while (i < body.length && WHITESPACE.test(body[i])) i += 1;
    const wordStart = i;
    while (i < body.length && WORD_CHAR.test(body[i])) i += 1;
    if (i === wordStart) return null;
    directive = body.slice(wordStart, i);
    for (; i < body.length; i += 1) if (LINE_TERMINATOR.test(body[i])) return null;
  }
  return { ok: head[1] === "ok", description, directive };
}

/** Relative, forward-slashed paths of all test files below `dir`; none when `dir` is missing. */
function listTestFiles(root, dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listTestFiles(root, full);
    return TEST_FILE.test(entry.name) ? [path.relative(root, full).replaceAll("\\", "/")] : [];
  });
}

/**
 * Leaf test results of `node --test --test-reporter=tap` output, as [{ name, ok }].
 * A name is the path of enclosing subtests joined by " > ". SKIP and TODO results are left out:
 * they say nothing about whether a test passes. A parent that has subtests is not a test of its own.
 */
export function parseTap(text) {
  const stack = [];
  const results = [];
  let yamlIndent = null;

  for (const line of toLines(String(text ?? ""))) {
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (yamlIndent !== null) {
      if (body === "..." && indent <= yamlIndent) yamlIndent = null;
      continue;
    }
    const level = Math.floor(indent / 4);
    if (body === "---") {
      yamlIndent = indent;
      continue;
    }
    const subtest = /^# Subtest: (.*)$/.exec(body);
    if (subtest) {
      stack.length = level;
      stack[level] = unescapeTap(subtest[1]);
      continue;
    }
    const point = parseResultLine(body);
    if (!point) continue;
    const directive = point.directive.toUpperCase();
    const own = point.description !== undefined ? unescapeTap(point.description) : stack[level] ?? "";
    const name = [...stack.slice(0, level), own].join(SEPARATOR);
    stack.length = level;
    if (directive === "SKIP" || directive === "TODO") continue;
    results.push({ name, ok: point.ok });
  }

  const names = results.map((r) => r.name);
  return results.filter((r) => !names.some((other) => other.startsWith(r.name + SEPARATOR)));
}

/** Runs one test file once; parsed results, or null when it could not run or printed no results. */
async function runOnce(run, repo, env, file) {
  try {
    const result = await run(process.execPath, ["--test", "--test-reporter=tap", file], { cwd: repo, env });
    if (result.code === -1 || result.timedOut) return null;
    const tests = parseTap(result.stdout);
    return tests.length > 0 ? { code: result.code, tests } : null;
  } catch {
    return null;
  }
}

/** Tests that both passed and failed across the runs, sorted by name. */
export function flakyTests(runs) {
  const outcomes = new Map();
  for (const { tests } of runs) {
    for (const { name, ok } of tests) {
      const tally = outcomes.get(name) ?? { name, passes: 0, fails: 0 };
      if (ok) tally.passes += 1;
      else tally.fails += 1;
      outcomes.set(name, tally);
    }
  }
  return [...outcomes.values()]
    .filter((t) => t.passes > 0 && t.fails > 0)
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function toCandidate(file, tests, repeats) {
  const fingerprint = sha256(tests.map((t) => t.name).sort(compareNames).join("\n")).slice(0, 12);
  const id = `${file}#${fingerprint}`;
  return {
    id,
    key: id,
    family: file,
    title: `Make ${plural(tests.length, "flaky test")} in ${file} deterministic`,
    priority: tests.length,
    data: { file, tests, repeats },
  };
}

/** Never throws: a thrown error becomes a failed check carrying its message. */
async function guarded(name, fn) {
  try {
    return { name, ...(await fn()) };
  } catch (error) {
    return { name, ok: false, detail: error?.message ?? String(error) };
  }
}

/** Test names of the base version, run once from a temporary copy next to the file. */
async function baseNames({ wt, env, run }, file, baseText) {
  const full = path.join(wt.path, file);
  const copy = path.join(path.dirname(full), `.flaky-hunter-base-${crypto.randomUUID()}-${path.basename(file)}`);
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, baseText);
  try {
    const parsed = await runOnce(run, wt.path, env, path.relative(wt.path, copy));
    return parsed ? new Set(parsed.tests.map((t) => t.name)) : null;
  } finally {
    fs.rmSync(copy, { force: true });
  }
}

/** What makes `after` a weaker test than `before`, or null. The pull request babysitter uses the same guard. */
export function weakening(before, after) {
  const assertsBefore = (before.match(ASSERTION) ?? []).length;
  const assertsAfter = (after.match(ASSERTION) ?? []).length;
  if (assertsAfter < assertsBefore) return `assertions dropped: ${assertsBefore} -> ${assertsAfter}`;
  const added = WEAKENING_MARKERS.filter((marker) => count(after, marker) > count(before, marker));
  if (added.length > 0) return `introduced ${added.map((m) => JSON.stringify(m)).join(", ")}`;
  const commented = (text) => toLines(text).filter((line) => COMMENTED_ASSERTION.test(line)).length;
  if (commented(after) > commented(before)) return `assertions commented out: ${commented(before)} -> ${commented(after)}`;
  return null;
}

export function createFlakyHunterChore({ testGlob = "test", repeats = 5, fixRepeats = 10 } = {}) {
  return {
    name: "flaky-hunter",
    description: "Make one test file that sometimes passes and sometimes fails deterministic, by fixing the test.",

    async detect({ repo, env, run }) {
      const candidates = [];
      for (const file of listTestFiles(repo, path.join(repo, testGlob))) {
        const runs = [];
        for (let i = 0; i < repeats; i += 1) {
          const parsed = await runOnce(run, repo, env, file);
          if (parsed) runs.push(parsed);
        }
        const tests = flakyTests(runs);
        if (tests.length > 0) candidates.push(toCandidate(file, tests, repeats));
      }
      return candidates;
    },

    prompt({ data: { file, tests, repeats: runs } }) {
      return [
        `Edit only ${file}. These tests passed some times and failed other times on the same code ` +
          `(${runs} runs each); make them deterministic by fixing the test, not the product code:`,
        ...tests.map((t) => `- ${t.name}: ${t.passes} passed, ${t.fails} failed`),
        "",
        "Rules:",
        "- Find the cause inside the test: shared mutable state, timing or sleep assumptions, order dependence, " +
          "the real clock or randomness, temp-file collisions, unawaited promises.",
        "- Remove it by making the test hermetic: inject or fake the clock, await properly, isolate state.",
        "- Do NOT skip, todo, only, comment out or delete any test, and do not remove or loosen any assertion.",
        "- Keep every test name exactly as it is.",
        "- Do not edit product code or any other file.",
        "- Do not add retries or sleeps as the fix.",
      ].join("\n");
    },

    allowedPaths: (candidate) => [candidate.data.file],

    // A flaky-test fix has to edit a test, and tests are protected paths. The chore declares this
    // single exact file as an exemption; the gate decides whether to honour it. The checks below
    // compensate: same test names, no weakened assertions, stable over many runs, nothing else touched.
    unprotect: (candidate) => [candidate.data.file],

    async check({ wt, env, run, candidate, files }) {
      const { file } = candidate.data;
      const full = path.join(wt.path, file);
      const readCurrent = () => {
        if (!fs.existsSync(full)) throw new Error(`${file} no longer exists`);
        return fs.readFileSync(full, "utf8");
      };
      const readBase = async () => {
        const base = await run("git", ["show", `${wt.baseCommit}:${file}`], { cwd: wt.path, env });
        if (base.code !== 0) throw new Error(`cannot read ${file} at the base commit`);
        return base.stdout;
      };

      const sameTests = await guarded("same-tests", async () => {
        const before = await baseNames({ wt, env, run }, file, await readBase());
        if (!before) return { ok: false, detail: `cannot list the tests of ${file} at the base commit` };
        readCurrent();
        const parsed = await runOnce(run, wt.path, env, file);
        if (!parsed) return { ok: false, detail: `cannot list the tests of the changed ${file}` };
        const after = new Set(parsed.tests.map((t) => t.name));
        const missing = [...before].filter((name) => !after.has(name)).sort(compareNames);
        if (missing.length > 0) return { ok: false, detail: `missing or renamed: ${missing.join(", ")}` };
        return { ok: true, detail: `all ${plural(before.size, "test")} kept` };
      });

      const noWeakening = await guarded("no-weakening", async () => {
        const problem = weakening(await readBase(), readCurrent());
        return problem ? { ok: false, detail: problem } : { ok: true, detail: "no assertion removed or test disabled" };
      });

      const stable = await guarded("stable", async () => {
        readCurrent();
        let passes = 0;
        for (let i = 0; i < fixRepeats; i += 1) {
          const parsed = await runOnce(run, wt.path, env, file);
          if (parsed && parsed.code === 0 && parsed.tests.every((t) => t.ok)) passes += 1;
        }
        return { ok: passes === fixRepeats, detail: `${passes}/${fixRepeats} runs clean` };
      });

      const onlyTheTest = await guarded("only-the-test", async () => {
        const changed = (files ?? []).map((f) => f.path);
        if (changed.length === 0) return { ok: false, detail: "no changed files" };
        const others = changed.filter((p) => p.replaceAll("\\", "/") !== file);
        if (others.length > 0) return { ok: false, detail: `other files changed: ${others.join(", ")}` };
        return { ok: true, detail: file };
      });

      return [sameTests, noWeakening, stable, onlyTheTest];
    },
  };
}
