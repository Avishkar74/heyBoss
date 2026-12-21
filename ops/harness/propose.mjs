// Proposes a candidate as a pull request so CI analyses it and reads the verdict through the given analyser. A pass
// leaves the pull request open for a person (settleProposal closes it if the run later rejects); anything else
// closes it and deletes the branch. Nothing here ever merges. Every failure is "unavailable",
// with a fixed reason. The token is only ever sent in the Authorization header.
import { setTimeout as delay } from "node:timers/promises";
import { ANOTHER_COMMIT_PREFIX, NO_ANALYSIS_PREFIX } from "./sonar.mjs";
import { run as defaultRun } from "./util.mjs";

const API = "https://api.github.com";
const PREFIX = "nightshift/";
const BRANCH = /^nightshift\/[A-Za-z0-9][\w.-]*$/;
// https, ssh URL and scp-like forms. Each part ends at a character it cannot contain, so matching is linear.
const GITHUB_REMOTE = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w-]+)\/([\w.-]+)\/?$/;
const BODY =
  "Opened by the Nightshift harness to obtain a SonarQube Cloud analysis of one candidate change. " +
  "It is closed automatically after the verdict and never merged.";
const TITLE_LIMIT = 80;
// Below the gate's limit for a stage's text, so the pull request's number and address are never cut off.
const DETAIL_LIMIT = 1400;
const REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_NAME = "NIGHTSHIFT_PROPOSE_TOKEN";

const unavailable = (detail) => ({ status: "unavailable", detail, proposal: null });

// The operator's own environment and git credentials, without the token this step holds.
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  delete env[TOKEN_NAME];
  return env;
}

function parseRemote(url) {
  const match = GITHUB_REMOTE.exec(url);
  if (!match) return null;
  const owner = match[1];
  const name = match[2].endsWith(".git") ? match[2].slice(0, -4) : match[2];
  return name === "" || name === "." || name === ".." ? null : { owner, name };
}

const isWaiting = (result) =>
  result?.status === "unavailable" &&
  [NO_ANALYSIS_PREFIX, ANOTHER_COMMIT_PREFIX].some((prefix) => String(result.detail).startsWith(prefix));

const isVerdict = (result) => ["passed", "failed", "unavailable"].includes(result?.status);

export function createProposingSonar({
  sonar,
  repo,
  token,
  remote = "origin",
  baseBranch = "main",
  fetchImpl = globalThis.fetch,
  run = defaultRun,
  wait = (ms) => delay(ms),
  pollMs = 20_000,
  maxWaitMs = 720_000,
  now = Date.now,
}) {
  // Never throws: a command that could not be run at all reads as a failed one.
  async function git(cwd, args) {
    try {
      return await run("git", args, { cwd, env: gitEnv() });
    } catch {
      return { code: -1, stdout: "", stderr: "" };
    }
  }

  const api = (url, method, body) =>
    fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

  async function openPull(target, branch, candidate) {
    const runId = branch.slice(PREFIX.length);
    const title = `nightshift: ${candidate?.title || runId}`.replace(/[^\x20-\x7e]/g, "").slice(0, TITLE_LIMIT);
    const pulls = `${API}/repos/${target.owner}/${target.name}/pulls`;
    try {
      const response = await api(pulls, "POST", {
        title,
        head: branch,
        base: baseBranch,
        body: `${BODY} Run id: ${runId}`,
        draft: false,
      });
      if (!response.ok) return { error: `could not open the pull request: HTTP ${Number(response.status)}` };
      const { number, html_url: address } = await response.json();
      if (!Number.isInteger(number) || number <= 0) return { error: "could not open the pull request: unexpected response" };
      const own = `https://github.com/${target.owner}/${target.name}/pull/${number}`;
      const url = typeof address === "string" && /^https:\/\/github\.com\/\S+$/.test(address) ? address : own;
      return { number, url, api: `${pulls}/${number}` };
    } catch {
      return { error: "could not open the pull request: no usable response" };
    }
  }

  async function closePull(pull) {
    try {
      const response = await api(pull.api, "PATCH", { state: "closed" });
      return response.ok === true;
    } catch {
      return false;
    }
  }

  async function pollVerdict(wt) {
    const start = now();
    for (;;) {
      const result = await sonar.analyze({ wt });
      if (!isWaiting(result)) {
        return isVerdict(result) ? result : unavailable("the analysis reader returned no verdict");
      }
      if (now() - start >= maxWaitMs) {
        return unavailable(`no analysis appeared within ${Math.round(maxWaitMs / 60_000)} minutes`);
      }
      await wait(pollMs);
    }
  }

  const extend = (result, suffix) => {
    const text = String(result.detail ?? "").split(token).join("[redacted]");
    return { ...result, detail: `${text.slice(0, Math.max(0, DETAIL_LIMIT - suffix.length))}${suffix}` };
  };

  // A branch that is already gone counts as deleted.
  async function deleteBranch(wt) {
    const out = await git(repo ?? wt.path, ["push", remote, "--delete", wt.branch]);
    return out.code === 0 || /remote ref does not exist/i.test(String(out.stderr ?? ""));
  }

  // One comment, never on a pull request that was closed. A failure is reported, never thrown.
  async function commentPull(target, number, sha) {
    const text =
      `The static-analysis stage passed on this commit (${sha}). ` +
      "A person reviews and merges this pull request. The run never merges anything.";
    try {
      const response = await api(`${API}/repos/${target.owner}/${target.name}/issues/${number}/comments`, "POST", { body: text });
      return response.ok === true;
    } catch {
      return false;
    }
  }

  // Everything after the push. A pass leaves the pull request open for a person; anything else closes the pull
  // request and deletes the branch, in that order.
  async function judgePushed(wt, target, candidate, sha) {
    let pull;
    let result;
    let closed = false;
    let deleted = false;
    let kept = false;
    let commented = true;
    try {
      pull = await openPull(target, wt.branch, candidate);
      result = pull.error ? unavailable(pull.error) : await pollVerdict(wt);
      if (pull.number && result.status === "passed") {
        kept = true;
        commented = await commentPull(target, pull.number, sha);
      }
    } catch {
      result = unavailable("could not read the analysis of the proposed change");
    } finally {
      if (!kept) {
        if (pull?.number) closed = await closePull(pull);
        deleted = await deleteBranch(wt);
      }
    }
    if (kept) {
      const note = `left open for review, branch kept${commented ? "" : ", comment not posted"}`;
      return {
        ...extend(result, ` | proposal: pull request #${pull.number} ${pull.url}, ${note}`),
        proposal: { number: pull.number, url: pull.url, closed: false, branchDeleted: false },
      };
    }
    const branchNote = deleted ? "branch deleted" : "branch not deleted";
    if (!pull?.number) return { ...extend(result, ` | ${branchNote}`), proposal: null };
    const pullNote = closed ? "closed" : `left open: ${pull.number}`;
    const proposal = { number: pull.number, url: pull.url, closed, branchDeleted: deleted };
    return {
      ...extend(result, ` | proposal: pull request #${pull.number} ${pull.url}, ${pullNote}, ${branchNote}`),
      proposal,
    };
  }

  async function propose(wt, candidate) {
    if (!BRANCH.test(wt?.branch ?? "")) return unavailable("refusing to propose a branch outside nightshift/");
    const head = await git(wt.path, ["rev-parse", "HEAD"]);
    if (head.code !== 0 || !head.stdout.trim()) return unavailable("could not read the commit under judgement");
    const url = await git(repo ?? wt.path, ["remote", "get-url", remote]);
    const target = url.code === 0 ? parseRemote(url.stdout.trim()) : null;
    if (!target) return unavailable("remote is not a GitHub repository");

    const ref = `refs/heads/${wt.branch}`;
    const pushed = await git(wt.path, ["push", "--no-follow-tags", remote, `${ref}:${ref}`]);
    if (pushed.code !== 0) {
      // A push that timed out may have arrived. A refused one created nothing, and the branch there is not ours.
      if (pushed.timedOut) await git(repo ?? wt.path, ["push", remote, "--delete", wt.branch]);
      return unavailable("could not push the branch");
    }
    return judgePushed(wt, target, candidate, head.stdout.trim());
  }

  return {
    // Closes a pull request the analysis kept open, then deletes its branch. Idempotent; never throws.
    async settleProposal({ proposal, wt } = {}) {
      if (!proposal || !BRANCH.test(wt?.branch ?? "")) return proposal ?? null;
      let { closed, branchDeleted } = proposal;
      try {
        if (!closed) {
          const url = await git(repo ?? wt.path, ["remote", "get-url", remote]);
          const target = url.code === 0 ? parseRemote(url.stdout.trim()) : null;
          if (target && Number.isInteger(proposal.number) && proposal.number > 0) {
            closed = await closePull({ api: `${API}/repos/${target.owner}/${target.name}/pulls/${proposal.number}` });
          }
        }
        if (!branchDeleted) branchDeleted = await deleteBranch(wt);
      } catch {
        // What was not confirmed stays false.
      }
      return { number: proposal.number, url: proposal.url, closed: closed === true, branchDeleted: branchDeleted === true };
    },

    async analyze({ wt, candidate } = {}) {
      try {
        if (!token) return await sonar.analyze({ wt });
        return await propose(wt, candidate);
      } catch {
        return unavailable("could not propose the change for analysis");
      }
    },
  };
}
