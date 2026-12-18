import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretValues, redactText, redactDeep } from "../harness/redact.mjs";
import { appendLog, writeJsonAtomic } from "../harness/runrecord.mjs";
import { appendAttestation, verifyChain } from "../harness/attest.mjs";
import { startOmega } from "../agents/omega-agents.mjs";
import { runChore } from "../harness/loop.mjs";
import { makeRepo, makeConfig, fakeChore, fakeBuilder, fakeAgents, loopDeps, tmpFile } from "./helpers.mjs";

// Canaries are built at runtime so no secret-shaped literal sits in the source.
const CANARY = "tok-" + "x".repeat(24);
const CANARY_NAME = "NIGHTSHIFT_TEST_TOKEN";
const TELEGRAM = "123456789:" + "A".repeat(35);
const SLACK = "xoxb-" + "1".repeat(20);
const GITHUB = "ghp_" + "a".repeat(36);
const DISCORD = "M".repeat(24) + "." + "G".repeat(6) + "." + "x".repeat(27);

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ns-redact-"));

// Sets one process.env variable for the duration of fn and restores it afterwards.
async function withEnv(name, value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, name);
  const before = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (had) process.env[name] = before;
    else delete process.env[name];
  }
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

test("secretValues takes secret-named and known variables, skips short values and other names", () => {
  const env = {
    [CANARY_NAME]: CANARY,
    SONAR_TOKEN: "sonar-" + "s".repeat(10),
    MY_API_KEY: "k".repeat(12),
    SHORT_SECRET: "abc1234",
    HOME_DIR: "/home/someone/projects",
  };
  const found = secretValues(env);
  assert.deepEqual(found.map((f) => f.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ["MY_API_KEY", CANARY_NAME, "SONAR_TOKEN"]);
  assert.ok(found.every((f, i) => i === 0 || found[i - 1].value.length >= f.value.length), "longest first");
});

test("redactText replaces env-named values and their URL-encoded and JSON-escaped forms", () => {
  const special = 'p@ss w/rd+"q\\' + "y".repeat(10);
  const env = { [CANARY_NAME]: CANARY, DB_PASSWORD: special };
  const text = [
    `raw ${CANARY}`,
    `url https://x.test/?t=${encodeURIComponent(special)}`,
    `json ${JSON.stringify({ v: special })}`,
    `plain ${special}`,
  ].join("\n");
  const out = redactText(text, { env });
  assert.ok(!out.includes(CANARY));
  assert.ok(!out.includes(special));
  assert.ok(!out.includes(encodeURIComponent(special)));
  assert.ok(!out.includes(JSON.stringify(special).slice(1, -1)));
  assert.match(out, new RegExp(`raw \\[redacted:${CANARY_NAME}\\]`));
  assert.equal(out.split("[redacted:DB_PASSWORD]").length - 1, 3);
});

test("redactText replaces extra values and token-shaped strings that are in no variable", () => {
  const extra = "extra-" + "e".repeat(10);
  const text = [
    `telegram ${TELEGRAM}`,
    `url https://api.telegram.org/bot${TELEGRAM}/sendMessage`,
    `slack ${SLACK}`,
    `github ${GITHUB}`,
    `discord ${DISCORD}`,
    `Authorization: Bearer abc123${"Z".repeat(20)}`,
    `Authorization: Bot ${"b1".repeat(12)}`,
    `extra ${extra}`,
  ].join("\n");
  const out = redactText(text, { env: {}, extra: [extra] });
  for (const secret of [TELEGRAM, SLACK, GITHUB, DISCORD, "abc123", "b1b1b1", extra]) {
    assert.ok(!out.includes(secret), `still contains ${secret.slice(0, 6)}...`);
  }
  assert.match(out, /telegram \[redacted:token-shape\]/);
  assert.match(out, /Bearer \[redacted:token-shape\]/);
  assert.match(out, /Bot \[redacted:token-shape\]/);
  assert.match(out, /extra \[redacted\]/);
});

test("redactText leaves short values, non-secret names and ordinary text alone", () => {
  const env = { API_TOKEN: "short", HOME_DIR: "/home/someone/projects", EDITOR: "notepad.exe" };
  const text = "short /home/someone/projects notepad.exe Bot instructions, commit 0123456789abcdef0123456789abcdef01234567";
  assert.equal(redactText(text, { env }), text);
});

test("redactDeep copies nested objects and arrays, replaces secret-named keys and survives a cycle", () => {
  const env = { [CANARY_NAME]: CANARY };
  const input = {
    a: { b: [`x ${CANARY} y`, 3, null, { c: SLACK }] },
    password: "hunter2",
    apiKeys: ["one-value", "two-value"],
    authCount: 4,
    keep: "fine",
  };
  input.self = input;
  input.a.parent = input.a;
  const out = redactDeep(input, { env });
  assert.equal(out.a.b[0], `x [redacted:${CANARY_NAME}] y`);
  assert.equal(out.a.b[1], 3);
  assert.equal(out.a.b[2], null);
  assert.equal(out.a.b[3].c, "[redacted:token-shape]");
  assert.equal(out.password, "[redacted:password]");
  assert.deepEqual(out.apiKeys, ["[redacted:apiKeys]", "[redacted:apiKeys]"]);
  assert.equal(out.authCount, 4);
  assert.equal(out.keep, "fine");
  assert.equal(out.self, "[circular]");
  assert.equal(out.a.parent, "[circular]");
  assert.notEqual(out.a, input.a, "a copy, not the input");
  assert.equal(input.password, "hunter2", "the input is untouched");
  assert.ok(!JSON.stringify(out).includes(CANARY));
});

test("redactDeep never throws", () => {
  const bad = { get boom() { throw new Error("nope"); }, fine: "ok" };
  const out = redactDeep(bad, { env: {} });
  assert.equal(out.boom, "[unredactable]");
  assert.equal(out.fine, "ok");
  assert.equal(redactDeep(undefined), undefined);
  assert.equal(redactDeep(5), 5);
});

test("appendLog writes [redacted:NAME] and never the canary", async () => {
  await withEnv(CANARY_NAME, CANARY, () => {
    const file = path.join(tmpDir(), "log.ndjson");
    appendLog(file, "builder_output", { tail: `token is ${CANARY}`, nested: { list: [CANARY] } });
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!text.includes(CANARY));
    assert.ok(text.includes(`[redacted:${CANARY_NAME}]`));
  });
});

test("writeJsonAtomic writes [redacted:NAME] and never the canary", async () => {
  await withEnv(CANARY_NAME, CANARY, () => {
    const file = path.join(tmpDir(), "state.json");
    writeJsonAtomic(file, { steps: { build: { result: { tail: `echo ${CANARY}` } } } });
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!text.includes(CANARY));
    assert.ok(text.includes(`[redacted:${CANARY_NAME}]`));
    assert.equal(JSON.parse(text).steps.build.result.tail, `echo [redacted:${CANARY_NAME}]`);
  });
});

test("appendAttestation redacts before hashing, so the chain verifies and holds no canary", async () => {
  await withEnv(CANARY_NAME, CANARY, () => {
    const file = tmpFile();
    const clock = () => "2026-01-01T00:00:00.000Z";
    const entry = appendAttestation(file, { runId: "r1", reason: `saw ${CANARY}`, detail: { tail: TELEGRAM } }, clock);
    appendAttestation(file, { runId: "r2", reason: "clean" }, clock);
    assert.equal(entry.reason, `saw [redacted:${CANARY_NAME}]`);
    assert.equal(verifyChain(file).ok, true);
    for (const f of [file, `${file}.head`]) {
      const text = fs.readFileSync(f, "utf8");
      assert.ok(!text.includes(CANARY));
      assert.ok(!text.includes(TELEGRAM));
    }
  });
});

test("the report writer output contains no canary", async () => {
  await withEnv(CANARY_NAME, CANARY, async () => {
    const rootDir = path.join(tmpDir(), "omega");
    const omega = await startOmega({ rootDir });
    try {
      const file = await omega.reporter({
        record: {
          runId: "run-r",
          chore: "x",
          candidate: null,
          decision: "nothing-to-do",
          reason: `the detector saw ${CANARY}`,
          gate: { stages: [{ name: "tests", status: "failed", detail: `leaked ${SLACK}` }] },
          builder: { attempts: [{ attempt: 1, code: 0, tail: `echo ${CANARY}\n${TELEGRAM}` }] },
          skipped: [],
          attestation: { seq: 0, hash: "h" },
        },
      });
      const text = fs.readFileSync(file, "utf8");
      for (const secret of [CANARY, SLACK, TELEGRAM]) assert.ok(!text.includes(secret));
      assert.ok(text.includes(`[redacted:${CANARY_NAME}]`));
      assert.match(text, /Decision: \*\*nothing-to-do\*\*/);
    } finally {
      await omega.stop();
    }
  });
});

test("end to end: a run whose builder echoes the canary leaves it in no file", async () => {
  await withEnv(CANARY_NAME, CANARY, async () => {
    const repo = await makeRepo();
    const attestFile = tmpFile();
    const runsDir = path.dirname(attestFile);
    const base = fakeBuilder();
    const builder = {
      name: "echoing-builder",
      async build(args) {
        await base.build(args);
        return { ok: true, attempts: [{ attempt: 1, code: 0, tail: `using token ${CANARY}` }] };
      },
    };
    const agents = {
      ...fakeAgents(),
      reviewer: async () => ({ approve: false, reason: `diff contains ${CANARY}`, evidence: "art_1" }),
    };
    const r = await runChore({
      chore: fakeChore(),
      repo,
      config: makeConfig(),
      deps: loopDeps({ builder, agents }),
      runId: "run1",
      attestFile,
    });
    assert.equal(r.decision, "reject");

    const files = filesUnder(runsDir);
    assert.ok(files.includes(attestFile));
    for (const file of files) {
      assert.ok(!fs.readFileSync(file, "utf8").includes(CANARY), `canary found in ${path.relative(runsDir, file)}`);
    }
    assert.ok(fs.readFileSync(path.join(runsDir, "run1", "log.ndjson"), "utf8").includes("[redacted:"));
    assert.ok(fs.readFileSync(path.join(runsDir, "run1", "state.json"), "utf8").includes("[redacted:"));
    assert.equal(verifyChain(attestFile).ok, true);
  });
});
