// The developer's own work on the day before today, from the local git repository and nothing else.
// Every value here is what git says; nothing is inferred. A commit is theirs when its author address is this
// repository's user.email, so the agent's commits and other people's are left out. Merge commits are left out too:
// their subjects are written by a tool. Only the local copy is read, nothing is fetched.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const TIMEOUT_MS = 10_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_LISTED_FILES = 5;
const MAX_LISTED_BRANCHES = 5;
const MAX_BRANCHES = 30;
// A long day keeps its first rows open and the rest one tap away.
const OPEN_COMMITS = 6;
const FOLD_FROM = 9;
const COMMITS_PER_CALL = 200;
const BRANCHES_AT_ONCE = 6;
// How much of the diffs is read out: enough for a day of ordinary commits.
export const MAX_DIFF = 12_000;
export const MAX_DIFFS = 160_000;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---- git ---------------------------------------------------------------------------------------

function gitEnv() {
  const env = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  // Set by a surrounding git command, these would point at another repository.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  return env;
}

function gitIn(repo, exec) {
  return (...args) =>
    new Promise((resolve, reject) => {
      const options = { cwd: repo, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: "utf8", windowsHide: true, env: gitEnv() };
      exec("git", ["-c", "core.quotepath=off", "-c", "i18n.logOutputEncoding=UTF-8", ...args], options, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { said: String(stderr ?? "") }));
        else resolve(String(stdout));
      });
    });
}

// Fixed sentences only: what git prints can hold paths of this machine.
function reasonFor(error, repo) {
  if (!fs.existsSync(repo)) return "the folder does not exist";
  if (error?.code === "ENOENT") return "git is not installed or not on the path";
  if (error?.killed) return "git took too long to answer";
  if (/not a git repository/i.test(error?.said ?? "")) return "it is not a git repository";
  if (/dubious ownership/i.test(error?.said ?? "")) return "git does not trust this folder, because another user owns it";
  return "git could not read its history";
}

const optional = (promise) => promise.then((text) => text.trim(), () => "");

// ---- time --------------------------------------------------------------------------------------

// The calendar day and the clock time of a moment in one time zone.
function calendarOf(timeZone) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  return (ms) => {
    const part = Object.fromEntries(format.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]));
    return { day: `${part.year}-${part.month}-${part.day}`, time: `${part.hour}:${part.minute}` };
  };
}

function dayBefore(day) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function dayLabel(day) {
  const date = new Date(`${day}T00:00:00.000Z`);
  return `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

function elapsed(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${plural(hours, "hour")}${minutes % 60 > 0 ? ` ${plural(minutes % 60, "minute")}` : ""}`;
  const days = Math.floor(hours / 24);
  return `${plural(days, "day")}${hours % 24 > 0 ? ` ${plural(hours % 24, "hour")}` : ""}`;
}

// ---- the facts -----------------------------------------------------------------------------------

async function ownCommits(git, hasHead) {
  const email = (await optional(git("config", "user.email"))).toLowerCase();
  if (email === "") return null;
  const out = await git(
    "log", "--branches", "--remotes", ...(hasHead ? ["HEAD"] : []), "--no-merges", "--regexp-ignore-case", "--fixed-strings", `--author=${email}`,
    "-z", "--format=%H%x1f%h%x1f%at%x1f%ae%x1f%s",
  );
  const seen = new Set();
  const commits = [];
  for (const record of out.split("\0")) {
    const [full, sha, at, author, ...subject] = record.split("\x1f");
    if (author?.toLowerCase() !== email) continue;
    const commit = { full, sha, at: Number(at) * 1000, subject: subject.join("\x1f") };
    // A rebased or cherry-picked copy keeps its author time and subject: one piece of work, shown once.
    const key = `${at} ${commit.subject}`;
    if (seen.has(key)) continue;
    seen.add(key);
    commits.push(commit);
  }
  // git lists the newest first; reversed first, so commits of the same second stay in the order they were made.
  return commits.reverse().sort((a, b) => a.at - b.at);
}

async function filesOf(git, commits) {
  const files = new Map();
  for (let i = 0; i < commits.length; i += COMMITS_PER_CALL) {
    const ids = commits.slice(i, i + COMMITS_PER_CALL).map((commit) => commit.full);
    const out = await git("-c", "log.showRoot=true", "log", "--no-walk=unsorted", "-M", "--name-only", "-z", "--format=%x01%H", ...ids, "--");
    for (const record of out.split("\x01").slice(1)) {
      const [id, ...names] = record.split("\0").map((name) => name.replace(/^\n+/, "").trimEnd());
      files.set(id, names.filter((name) => name !== ""));
    }
  }
  return files;
}

async function defaultBranchOf(git, refs) {
  const remote = (await optional(git("symbolic-ref", "-q", "refs/remotes/origin/HEAD"))).replace(/^refs\/remotes\/origin\//, "");
  const configured = await optional(git("config", "init.defaultBranch"));
  for (const name of [remote, "main", "master", configured]) {
    const bases = name === "" ? [] : [`refs/heads/${name}`, `refs/remotes/origin/${name}`].filter((ref) => refs.includes(ref));
    if (bases.length > 0) return { name, bases };
  }
  return null;
}

// The local branches with commits that are not on the default branch, the most recently used first.
async function unmergedBranches(git, base) {
  const out = await git("for-each-ref", "--sort=-committerdate", "--format=%(refname)", ...base.bases.map((ref) => `--no-merged=${ref}`), "refs/heads");
  const names = out.split("\n").map((line) => line.trim().replace(/^refs\/heads\//, "")).filter((name) => name !== "" && name !== base.name);
  const branches = [];
  const listed = names.slice(0, MAX_BRANCHES);
  for (let i = 0; i < listed.length; i += BRANCHES_AT_ONCE) {
    branches.push(...(await Promise.all(listed.slice(i, i + BRANCHES_AT_ONCE).map(async (name) => {
      const ids = (await git("rev-list", `refs/heads/${name}`, "--not", ...base.bases, "--")).split("\n").filter(Boolean);
      return { name, count: ids.length, ids: new Set(ids) };
    }))));
  }
  return { branches, total: names.length };
}

/**
 * Yesterday's work in `repo`, in `timeZone`: { status: "ok", ... } or { status: "failed", reason }. Never throws.
 */
export async function readWork({ repo, now = Date.now(), timeZone, exec = execFile }) {
  const git = gitIn(repo, exec);
  try {
    const calendar = calendarOf(timeZone);
    const today = calendar(now).day;
    const yesterday = dayBefore(today);
    const root = (await git("rev-parse", "--show-toplevel")).trim();
    const refs = (await git("for-each-ref", "--format=%(refname)")).split("\n").map((ref) => ref.trim()).filter(Boolean);
    const hasHead = (await optional(git("rev-parse", "-q", "--verify", "HEAD"))) !== "";
    const own = refs.length === 0 && !hasHead ? [] : await ownCommits(git, hasHead);
    if (own === null) return { status: "failed", reason: "git has no user.email here, so your commits cannot be told from other people's" };

    const dated = own.map((commit) => ({ ...commit, ...calendar(commit.at) }));
    const picked = dated.filter((commit) => commit.day === yesterday);
    const [files, base, head] = await Promise.all([filesOf(git, picked), defaultBranchOf(git, refs), optional(git("symbolic-ref", "-q", "--short", "HEAD"))]);
    const { branches, total } = base === null ? { branches: [], total: 0 } : await unmergedBranches(git, base);
    const commits = picked.map(({ full, sha, time, subject }) => ({
      full, sha, time, subject,
      files: files.get(full) ?? [],
      branches: branches.filter((branch) => branch.ids.has(full)).map((branch) => branch.name),
    }));
    const last = dated.at(-1);
    return {
      status: "ok",
      repo: path.basename(root),
      day: dayLabel(yesterday),
      today: dayLabel(today),
      todayCount: dated.filter((commit) => commit.day === today).length,
      commits,
      files: [...new Set(commits.flatMap((commit) => commit.files))],
      defaultBranch: base?.name ?? null,
      head,
      branches: branches.map(({ name, count }) => ({ name, count })),
      branchTotal: total,
      last: last === undefined ? null : { sha: last.sha, day: dayLabel(last.day), time: last.time, ago: elapsed(now - last.at) },
    };
  } catch (error) {
    return { status: "failed", reason: reasonFor(error, repo) };
  }
}

/**
 * The diffs of the commits as git prints them, { sha, text, cut }, oldest first. A long one is cut and says so. When
 * they do not all fit, the latest commits keep theirs, because they show where the day ended.
 */
export async function readDiffs({ repo, commits, exec = execFile }) {
  const git = gitIn(repo, exec);
  const out = [];
  let room = MAX_DIFFS;
  for (const { full, sha } of [...commits].reverse()) {
    if (room <= 0) break;
    const whole = await git("show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "-M", full, "--").catch(() => "");
    if (whole.trim() === "") continue;
    const text = whole.slice(0, Math.min(MAX_DIFF, room));
    room -= text.length;
    out.unshift({ sha, text, cut: text.length < whole.length });
  }
  return out;
}

// ---- the section -----------------------------------------------------------------------------------

function leadOf(work) {
  if (work.commits.length > 0) return `${plural(work.commits.length, "commit")} on ${work.day}, in ${work.repo}.`;
  if (work.last === null) return `No commits on ${work.day}. ${work.repo} has no commit of yours yet.`;
  if (work.todayCount > 0) return `No commits on ${work.day}. ${plural(work.todayCount, "commit")} so far today, ${work.today}.`;
  return `No commits on ${work.day}, in ${work.repo}.`;
}

/** The lines of the Yesterday section, each a fact from git with its source. */
export function yesterdayLines(work) {
  const lines = [{ text: leadOf(work), summary: true, source: { kind: "source", label: "Local repository", ref: "git" } }];
  const repo = (text) => lines.push({ text, source: { kind: "repo", label: "Local repository", ref: work.repo } });
  const folded = work.commits.length >= FOLD_FROM;
  work.commits.forEach(({ sha, time, subject }, index) => {
    lines.push({ text: `${time} ${subject}`, source: { kind: "commit", label: work.repo, ref: sha }, ...(folded && index >= OPEN_COMMITS ? { more: true } : {}) });
  });
  if (work.commits.length > 0) {
    const listed = work.files.length > 0 && work.files.length <= MAX_LISTED_FILES ? `: ${work.files.join(", ")}` : "";
    repo(`${plural(work.files.length, "file")} touched by these commits${listed}.`);
  }
  if (work.last === null) return lines;
  if (work.defaultBranch === null) repo("Branches are not compared: no default branch was found.");
  else if (work.branchTotal === 0) repo(`No local branch has commits that are not on ${work.defaultBranch}.`);
  for (const { name, count } of work.branches.slice(0, MAX_LISTED_BRANCHES)) repo(`${name} has ${plural(count, "commit")} not on ${work.defaultBranch}.`);
  const hidden = work.branchTotal - MAX_LISTED_BRANCHES;
  if (hidden > 0) repo(`${plural(hidden, "more branch", "more branches")} with commits not on ${work.defaultBranch}.`);
  lines.push({ text: `Last commit ${work.last.ago} ago, on ${work.last.day} at ${work.last.time}.`, source: { kind: "commit", label: work.repo, ref: work.last.sha } });
  return lines;
}
