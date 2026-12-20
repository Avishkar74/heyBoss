// A per-cycle record that is safe to push anywhere: hashes, ids, times and a closed vocabulary, nothing else.
// The commits are built with git plumbing, so the working tree, the index and the current branch are never touched.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendLog, readState } from "./runrecord.mjs";
import { readChain } from "./attest.mjs";
import { gitQuiet } from "./worktree.mjs";

const MANIFEST_FILE = "manifest.jsonl";
const BRANCH = /^nightshift\/[A-Za-z0-9][\w.-]*$/;
const PROTECTED_NAME = /^(main|master)$/i;
const SAFE_NAME = /^[A-Za-z0-9][\w.-]*$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT_ID = /^[0-9a-f]{12,64}$/;
const COMMIT_LENGTH = 12;

export const OUTCOMES = ["accept", "reject", "all-skipped", "throttled", "failed"];
export const NOTES = [
  "run log hashed",
  "nothing to do",
  "no run log",
  "no run log: throttled",
  "no run log: failed",
];

// What failed, for the log: like the reason, never taken from git's output.
export const FAILURE_KINDS = [
  "bad branch name",
  "bad remote name",
  "git read failed",
  "git commit failed",
  "ref update failed",
  "git push failed",
  "run log unreadable",
  "attestation log unreadable",
  "unexpected error",
];
const GIT_STEP_KINDS = {
  "for-each-ref": "git read failed",
  show: "git read failed",
  "hash-object": "git commit failed",
  mktree: "git commit failed",
  "commit-tree": "git commit failed",
  "update-ref": "ref update failed",
  push: "git push failed",
};

// A failure whose text comes from a fixed vocabulary: git's own output can carry URLs and tokens.
class ManifestError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

export const manifestBranch = (sessionId) => `nightshift/manifest-${sessionId}`;

export function assertManifestBranch(branch) {
  const name = String(branch).replace(/^(refs\/)?heads\//, "");
  if (PROTECTED_NAME.test(name) || !BRANCH.test(name)) {
    throw new ManifestError("refusing to write a manifest outside a nightshift/ branch", "bad branch name");
  }
}

async function call(repo, args, { input, step = args[0] } = {}) {
  // Nobody is there to answer a credential prompt, so git must fail instead of asking.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const result = await gitQuiet(repo, args, env, input);
  if (result.code !== 0) {
    const how = result.timedOut ? "timed out" : `exited ${Number(result.code)}`;
    throw new ManifestError(`git ${step} ${how}`, GIT_STEP_KINDS[args[0]] ?? "unexpected error");
  }
  return result.stdout;
}

async function objectId(repo, args, options) {
  const id = (await call(repo, args, options)).trim();
  if (!OBJECT_ID.test(id)) throw new ManifestError("git returned no object id", "git commit failed");
  return id;
}

// The commit a ref points at, or null when there is no such ref.
async function refTip(repo, ref) {
  const out = (await call(repo, ["for-each-ref", "--format=%(objectname)", ref])).trim();
  return OBJECT_ID.test(out) ? out : null;
}

const timeOrNull = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

function readRunLog(file) {
  try {
    const bytes = fs.readFileSync(file);
    // Over the raw bytes, not decoded text, so anyone can check it against the file.
    return { logSha256: createHash("sha256").update(bytes).digest("hex"), logBytes: bytes.length };
  } catch (error) {
    if (error?.code === "ENOENT") return { logSha256: null, logBytes: null };
    throw new ManifestError("the run log is unreadable", "run log unreadable");
  }
}

function attestationOf(runsDir, runId) {
  let entry;
  try {
    entry = readChain(path.join(runsDir, "attestations.jsonl")).find((item) => item?.runId === runId);
  } catch {
    throw new ManifestError("the attestation log is unreadable", "attestation log unreadable");
  }
  const seq = Number.isSafeInteger(entry?.seq) && entry.seq >= 0 ? entry.seq : null;
  const hash = typeof entry?.hash === "string" && HEX64.test(entry.hash) ? entry.hash : null;
  const commit = typeof entry?.commit === "string" && COMMIT_ID.test(entry.commit) ? entry.commit.slice(0, COMMIT_LENGTH) : null;
  return { attestationSeq: seq, attestationHash: hash, commit };
}

function outcomeOf(result) {
  if (result?.throttled) return "throttled";
  if (!result?.ok) return "failed";
  const decision = result.summary?.decision;
  if (decision === "nothing-to-do") return "all-skipped";
  return OUTCOMES.includes(decision) ? decision : "failed";
}

function noteOf(result, outcome, hasLog) {
  if (!hasLog) {
    return outcome === "throttled" || outcome === "failed" ? `no run log: ${outcome}` : "no run log";
  }
  return result?.summary?.decision === "nothing-to-do" ? "nothing to do" : "run log hashed";
}

// The line for one cycle, built from the session record, the run log and the attestation log.
export function manifestLine({ runsDir, sessionId, cycle }) {
  const runId = `${sessionId}-c${cycle}`;
  const step = readState(path.join(runsDir, sessionId))?.steps?.[`cycle-${cycle}`];
  const log = readRunLog(path.join(runsDir, runId, "log.ndjson"));
  const outcome = outcomeOf(step?.result);
  return {
    v: 1,
    session: sessionId,
    cycle,
    runId,
    startedAt: timeOrNull(step?.startedAt),
    endedAt: timeOrNull(step?.finishedAt),
    outcome,
    ...attestationOf(runsDir, runId),
    ...log,
    note: noteOf(step?.result, outcome, log.logSha256 !== null),
  };
}

const hasCycle = (text, cycle) =>
  text.split("\n").some((line) => {
    try {
      return JSON.parse(line).cycle === cycle;
    } catch {
      return false;
    }
  });

// The tip to build on: the local branch, else what the remote was last seen to hold.
async function previousTip(repo, remote, branch) {
  return (await refTip(repo, `refs/heads/${branch}`)) ?? (await refTip(repo, `refs/remotes/${remote}/${branch}`));
}

// Advances the local manifest branch by one line; a cycle already in it is left alone.
async function record({ repo, runsDir, sessionId, cycle, remote, branch }) {
  const ref = `refs/heads/${branch}`;
  const parent = await previousTip(repo, remote, branch);
  const before = parent === null ? "" : await call(repo, ["show", `${parent}:${MANIFEST_FILE}`]);
  if (parent !== null && hasCycle(before, cycle)) {
    if ((await refTip(repo, ref)) === null) await call(repo, ["update-ref", ref, parent]);
    return parent;
  }
  const line = manifestLine({ runsDir, sessionId, cycle });
  const earlier = before === "" || before.endsWith("\n") ? before : `${before}\n`;
  const blob = await objectId(repo, ["hash-object", "-w", "--no-filters", "--stdin"], {
    input: `${earlier}${JSON.stringify(line)}\n`,
    step: "hash-object",
  });
  const tree = await objectId(repo, ["mktree"], { input: `100644 blob ${blob}\t${MANIFEST_FILE}\n` });
  const message = `manifest: ${sessionId} cycle ${cycle} ${line.outcome}`;
  const parents = parent === null ? [] : ["-p", parent];
  const commit = await objectId(repo, ["commit-tree", tree, ...parents, "-m", message]);
  await call(repo, ["update-ref", ref, commit]);
  return commit;
}

// Records one cycle and pushes the branch tip, which also delivers lines an earlier push missed. It never
// throws for a failure of its own: the outcome is logged in the session log and returned.
export async function publishManifest({ repo, runsDir, sessionId, cycle, remote, branch = manifestBranch(sessionId) }) {
  const log = (event, fields) => appendLog(path.join(runsDir, sessionId, "log.ndjson"), event, { ...fields, runId: sessionId });
  let commit;
  try {
    assertManifestBranch(branch);
    if (!SAFE_NAME.test(remote)) throw new ManifestError("the remote is not a plain name", "bad remote name");
    commit = await record({ repo, runsDir, sessionId, cycle, remote, branch });
    const ref = `refs/heads/${branch}`;
    await call(repo, ["push", "--no-follow-tags", remote, `${ref}:${ref}`]);
    log("manifest_pushed", { cycle, commit, remote, branch });
    return { remote, branch, commit };
  } catch (error) {
    const known = error instanceof ManifestError;
    const reason = known ? error.message : "unexpected error";
    log("manifest_push_failed", { cycle, reason, kind: known ? error.kind : "unexpected error" });
    return { error: `manifest push failed: ${reason}`, reason, remote, branch, ...(commit ? { commit } : {}) };
  }
}
