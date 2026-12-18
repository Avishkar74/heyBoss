// Which party triages and reviews: the Claude advisor by default, the rules alone on request or when the
// advisor's provider guard would refuse. No test starts Omega or calls the model: the pure option builder
// gets fake advisors, and the CLI cases stop at a run record that belongs to another chore, which is
// checked before Omega would start. OMEGA_LAUNCH points at a missing file all the same.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../harness/util.mjs";
import { omegaOptions, MODE_ADVISOR, MODE_RULES_FLAG, MODE_RULES_API_KEY } from "../cli.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-cli-advisor-"));
  temps.push(dir);
  return dir;
}

function fakeAdvisor(ok = true) {
  const made = [];
  const makeAdvisor = (options) => {
    const advisor = { options, check: () => (ok ? { ok: true } : { ok: false, error: "refused" }), ask: () => assert.fail("the model was called") };
    made.push(advisor);
    return advisor;
  };
  return { made, makeAdvisor };
}

const noAdvisor = () => assert.fail("no advisor should be created in rules-only mode");

describe("omegaOptions", () => {
  test("by default the advisor decides, with the rules as fallback", () => {
    const { made, makeAdvisor } = fakeAdvisor();
    const env = { NIGHTSHIFT_RULES_ONLY: "0" };
    const { options, description } = omegaOptions({ flags: {}, env, makeAdvisor });
    assert.equal(made.length, 1);
    assert.equal(options.advisor, made[0]);
    assert.equal(made[0].options.env, env);
    assert.equal(options.useJudgement, true);
    assert.equal(description, MODE_ADVISOR);
  });

  test("--rules-only passes no advisor", () => {
    const { options, description } = omegaOptions({ flags: { "rules-only": true }, env: {}, makeAdvisor: noAdvisor });
    assert.equal(Object.hasOwn(options, "advisor"), false);
    assert.equal(options.useJudgement, false);
    assert.equal(description, MODE_RULES_FLAG);
  });

  test("NIGHTSHIFT_RULES_ONLY=1 passes no advisor", () => {
    const { options, description } = omegaOptions({ flags: {}, env: { NIGHTSHIFT_RULES_ONLY: "1" }, makeAdvisor: noAdvisor });
    assert.equal(Object.hasOwn(options, "advisor"), false);
    assert.equal(options.useJudgement, false);
    assert.equal(description, MODE_RULES_FLAG);
  });

  test("a refusing provider guard means rules only", () => {
    const { makeAdvisor } = fakeAdvisor(false);
    const { options, description } = omegaOptions({ flags: {}, env: {}, makeAdvisor });
    assert.equal(Object.hasOwn(options, "advisor"), false);
    assert.equal(options.useJudgement, false);
    assert.equal(description, MODE_RULES_API_KEY);
  });

  test("the real advisor's guard refuses a set ANTHROPIC_API_KEY without calling the model", () => {
    const refused = omegaOptions({ flags: {}, env: { ANTHROPIC_API_KEY: "sk-test" } });
    assert.equal(refused.description, MODE_RULES_API_KEY);
    assert.equal(Object.hasOwn(refused.options, "advisor"), false);

    const blank = omegaOptions({ flags: {}, env: { ANTHROPIC_API_KEY: "  " } });
    assert.equal(blank.description, MODE_ADVISOR);
    assert.equal(typeof blank.options.advisor.ask, "function");
  });

  test("the three lines read as specified", () => {
    assert.equal(MODE_ADVISOR, "triage and review: Claude advisor (omega claude-code backend), rules as fallback");
    assert.equal(MODE_RULES_FLAG, "triage and review: rules only (--rules-only)");
    assert.equal(
      MODE_RULES_API_KEY,
      "triage and review: rules only (ANTHROPIC_API_KEY is set, so the model call would use a metered key, not the Claude plan)",
    );
  });
});

// A repository whose run id "taken" belongs to another chore: the CLI prints the mode line, then refuses
// the run before Omega would start.
function takenRepo() {
  const repo = tempDir();
  const dir = path.join(repo, "runs", "taken");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({ runId: "taken", chore: "dependency-watch", status: "running", createdAt: new Date().toISOString(), resumes: 0, steps: {} }),
  );
  return repo;
}

async function cli(args, extraEnv = {}) {
  const repo = takenRepo();
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", OMEGA_LAUNCH: path.join(repo, "missing-omega.cjs") };
  delete env.ANTHROPIC_API_KEY;
  delete env.NIGHTSHIFT_RULES_ONLY;
  Object.assign(env, extraEnv);
  const result = await run(process.execPath, [CLI, ...args, "--repo", repo], { cwd: repo, env });
  return { ...result, repo };
}

describe("ops/cli.mjs mode line", { concurrency: 4 }, () => {
  test("default run prints the advisor line", async () => {
    const r = await cli(["run", "docs-drift", "--run-id", "taken"]);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^triage and review: Claude advisor \(omega claude-code backend\), rules as fallback$/m);
    assert.match(r.stderr, /taken already belongs to dependency-watch/);
  });

  test("--rules-only is a boolean flag on run, resume and schedule", async () => {
    const cases = [
      ["run", "docs-drift", "--rules-only", "--run-id", "taken"],
      // A run id without a record: resume stops before printing anything or starting a run.
      ["resume", "no-record", "--rules-only"],
      ["schedule", "docs-drift", "--rules-only", "--hours", "1", "--every", "1h", "--session", "taken"],
    ];
    await Promise.all(cases.map(async (args) => {
      const r = await cli(args);
      assert.doesNotMatch(r.stderr, /needs a value|unknown option/, args.join(" "));
      if (args[0] === "schedule") {
        // A schedule checks its session record before it starts, so no line is printed for a taken id.
        assert.match(r.stderr, /taken already belongs to dependency-watch, not schedule/);
      } else if (args[0] === "resume") {
        assert.equal(r.code, 1);
        assert.match(r.stderr, /no run record for no-record/);
      } else {
        assert.match(r.stdout, /^triage and review: rules only \(--rules-only\)$/m, args.join(" "));
      }
    }));
  });

  test("NIGHTSHIFT_RULES_ONLY=1 prints the rules-only line", async () => {
    const r = await cli(["run", "docs-drift", "--run-id", "taken"], { NIGHTSHIFT_RULES_ONLY: "1" });
    assert.match(r.stdout, /^triage and review: rules only \(--rules-only\)$/m);
  });

  test("a set ANTHROPIC_API_KEY prints the metered-key line", async () => {
    const r = await cli(["run", "docs-drift", "--run-id", "taken"], { ANTHROPIC_API_KEY: "sk-test" });
    assert.match(
      r.stdout,
      /^triage and review: rules only \(ANTHROPIC_API_KEY is set, so the model call would use a metered key, not the Claude plan\)$/m,
    );
    assert.doesNotMatch(r.stdout + r.stderr, /sk-test/);
  });

  test("--rules-only is refused where no run starts", async () => {
    const r = await cli(["report", "--rules-only"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /unknown option for report: --rules-only/);
  });
});
