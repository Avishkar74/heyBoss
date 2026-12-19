// Proves that the builder can change a file before a long session relies on it: one tiny task in a
// throwaway repository, checked on disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactText } from "./redact.mjs";
import { gitPath, run } from "./util.mjs";

export const PROBE_PROMPT = "Create a file named probe.txt containing exactly the word ok. Change nothing else.";
const SEED_FILE = "seed.txt";
const SEED_TEXT = "seed\n";
const ACCEPTED = new Set(["ok", "ok\n", "ok\r\n"]);

async function git(cwd, args) {
  // The builder has had write access to the repository, so nothing configured in it may start a program.
  const safe = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${path.join(cwd, ".git", "no-hooks")}`];
  const result = await run(gitPath(), [...safe, ...args], { cwd });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// One committed file in an empty directory.
export async function makeProbeRepo(dir) {
  await git(dir, ["init", "-q"]);
  // The operator's own ignore rules must not hide a file from the check.
  await git(dir, ["config", "core.excludesFile", path.join(dir, ".git", "no-excludes")]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, SEED_FILE), SEED_TEXT);
  await git(dir, ["add", SEED_FILE]);
  const identity = ["-c", "user.name=nightshift", "-c", "user.email=nightshift@localhost", "-c", "commit.gpgsign=false"];
  await git(dir, [...identity, "commit", "-q", "-m", "seed"]);
}

const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// What is wrong with the repository after the build, or null.
async function problemWith(dir, head) {
  const text = read(path.join(dir, "probe.txt"));
  if (text === null) return "the builder reported success but did not create probe.txt";
  if (!ACCEPTED.has(text)) return "probe.txt does not contain exactly the word ok";
  const status = await git(dir, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
  const unchanged = status === "?? probe.txt" && (await git(dir, ["rev-parse", "HEAD"])) === head;
  return unchanged && read(path.join(dir, SEED_FILE)) === SEED_TEXT ? null : "the builder changed more than probe.txt";
}

/**
 * Runs the probe task. `makeRepo(dir)` fills the empty directory with a committed repository; the
 * directory is created and removed here. Never rejects: resolves with { ok, reason, usage }.
 */
export async function probeBuilder({ builder, makeRepo = makeProbeRepo }) {
  let dir;
  let usage = null;
  const failed = (reason) => ({ ok: false, reason: redactText(reason), usage });
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-probe-"));
    await makeRepo(dir);
    const head = await git(dir, ["rev-parse", "HEAD"]);
    const result = await builder.build({ prompt: PROBE_PROMPT, cwd: dir });
    usage = result.usage ?? null;
    if (!result.ok) return failed(result.error ?? "the builder reported a failure with no error line");
    const problem = await problemWith(dir, head);
    return problem ? failed(problem) : { ok: true, reason: "probe.txt was created and nothing else changed", usage };
  } catch (error) {
    return failed(String(error?.message ?? error));
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A leftover temp directory does not change what the probe found.
      }
    }
  }
}

// The one line the operator reads.
export function preflightLine({ ok, reason, usage }) {
  if (!ok) {
    const quoted = String(reason).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
    return `builder preflight failed with "${quoted}", so nothing was started; run \`tirion doctor\` and try again.`;
  }
  if (!usage) return "builder preflight: ok - model and token counts were not reported";
  return `builder preflight: ok - ${usage.model}, ${usage.input} input and ${usage.output} output tokens`;
}
