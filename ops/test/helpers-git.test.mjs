// A git step that fails while a throwaway repository is built, or while a worktree is opened in it, must
// say why.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { baseRefError, createWorktree } from "../harness/worktree.mjs";
import { makeRepo } from "./helpers.mjs";

const ok = { code: 0, timedOut: false, stdout: "", stderr: "" };

test("makeRepo throws with the step, exit code, timedOut and stderr of a failed git step", async () => {
  for (const step of ["init", "add", "commit"]) {
    const exec = async (cmd, args) => (args.includes(step) ? { ...ok, code: 128, stderr: `fatal: ${step} broke\n` } : ok);
    await assert.rejects(
      makeRepo({}, { exec }),
      (error) =>
        error.message.startsWith("git ") &&
        error.message.includes(step) &&
        error.message.includes(`exit 128, timedOut false, stderr: fatal: ${step} broke`),
      step,
    );
  }
  const killed = async () => ({ ...ok, code: -2, timedOut: true });
  await assert.rejects(makeRepo({}, { exec: killed }), /git init .*exit -2, timedOut true/);
});

test("a base ref failure tells a timeout from a ref that is not a commit", async (t) => {
  const repo = await makeRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  await assert.rejects(
    createWorktree({ repo, runId: "m1", baseRef: "no-such-ref" }),
    (error) =>
      error.code === "invalid_base_ref" &&
      /^baseRef does not name a commit: no-such-ref \(exit \d+, timedOut false, stderr: /.test(error.message),
  );

  const slow = baseRefError("HEAD", { code: -2, timedOut: true, stderr: "x".repeat(400) });
  assert.equal(slow.code, "invalid_base_ref");
  assert.match(slow.message, /git timed out \(exit -2, timedOut true, stderr: x{300}\)$/);
  assert.doesNotMatch(slow.message, /does not name a commit/);
});
