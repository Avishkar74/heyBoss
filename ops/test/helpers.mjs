import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../harness/util.mjs";
import { strippedEnv } from "../harness/env.mjs";

/** Runs one git step of a test and returns its trimmed stdout; a failed step throws with what git said. */
export async function gitOk(cwd, args, { exec = run } = {}) {
  const { code, timedOut, stdout, stderr } = await exec("git", args, { cwd });
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: exit ${code}, timedOut ${timedOut === true}, stderr: ${stderr.trim()}`);
  }
  return stdout.trim();
}

export async function makeRepo(files = { "a.txt": "one\n" }, { exec = run } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ns-repo-"));
  const g = (...a) => gitOk(repo, a, { exec });
  await g("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  await g("add", "-A");
  await g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return repo;
}

export const node = (code) => ({ cmd: process.execPath, args: ["-e", code] });

export function makeConfig(overrides = {}) {
  return {
    install: node("0"),
    test: node("0"),
    protectedPaths: ["test/", "ops/", ".git/"],
    stepTimeoutMs: 60_000,
    ...overrides
  };
}

/** A chore that exists only in tests: it wants a file `out.txt` to say "done". */
export function fakeChore(overrides = {}) {
  return {
    name: "fake-chore",
    detect: async () => [{ id: "c1", key: "k1", family: "f", title: "make out.txt", priority: 1 }],
    prompt: (c) => `write out.txt for ${c.id}`,
    allowedPaths: () => ["out.txt"],
    check: async ({ wt }) => [{ name: "file-says-done", ok: fs.readFileSync(path.join(wt.path, "out.txt"), "utf8").trim() === "done", detail: "out.txt content" }],
    ...overrides
  };
}

export function fakeBuilder(write = { "out.txt": "done\n" }, ok = true) {
  const calls = [];
  return {
    name: "fake-builder",
    calls,
    async build({ prompt, cwd }) {
      calls.push(prompt);
      for (const [name, text] of Object.entries(write)) {
        fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
        fs.writeFileSync(path.join(cwd, name), text);
      }
      return { ok, attempts: [{ attempt: 1, code: ok ? 0 : 1 }] };
    }
  };
}

export const sonarPassed = { analyze: async () => ({ status: "passed", detail: "fake gate passed", conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "92.5" }] }) };
export const sonarMissing = { analyze: async () => ({ status: "unavailable", detail: "no analyser" }) };

/** Agents that record how they were called; they stand in for the Omega agents in loop tests. */
export function fakeAgents({ approve = true } = {}) {
  const calls = { triage: 0, reviewer: 0, reporter: 0 };
  return {
    calls,
    triage: async ({ candidates }) => { calls.triage += 1; return { pick: candidates[0] ?? null, order: candidates, skipped: [] }; },
    reviewer: async () => { calls.reviewer += 1; return { approve, reason: approve ? "looks fine" : "nope", evidence: "art_1" }; },
    reporter: async () => { calls.reporter += 1; return "report.md"; }
  };
}

export function loopDeps(extra = {}) {
  return { agents: fakeAgents(), builder: fakeBuilder(), sonar: sonarPassed, env: strippedEnv(), ...extra };
}

export const tmpFile = (name = "chain.jsonl") => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ns-att-")), name);
