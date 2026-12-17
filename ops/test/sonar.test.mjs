import test from "node:test";
import assert from "node:assert/strict";
import { createSonar, createMissingSonar } from "../harness/sonar.mjs";

const wt = { path: "/w/run1" };
const runWith = (out, code = 0) => async () => ({ code, stdout: out, stderr: "", timedOut: false });

test("without a URL and token the verdict is unavailable, never passed", async () => {
  const r = await createSonar({ baseEnv: {} }).analyze({ wt });
  assert.equal(r.status, "unavailable");
});

test("a passed quality gate is passed", async () => {
  const s = createSonar({ url: "http://localhost:9000", token: "t", run: runWith("... QUALITY GATE STATUS: PASSED ...") });
  assert.equal((await s.analyze({ wt })).status, "passed");
});

test("a failed quality gate is failed", async () => {
  const s = createSonar({ url: "http://localhost:9000", token: "t", run: runWith("QUALITY GATE STATUS: FAILED", 1) });
  assert.equal((await s.analyze({ wt })).status, "failed");
});

test("no verdict in the output is unavailable even on exit 0", async () => {
  const s = createSonar({ url: "http://localhost:9000", token: "t", run: runWith("scanner finished", 0) });
  assert.equal((await s.analyze({ wt })).status, "unavailable");
});

test("the token reaches the scanner container only, and localhost is rewritten for docker", async () => {
  let seen;
  const s = createSonar({ url: "http://localhost:9000", token: "sekrit", run: async (cmd, args, opts) => { seen = { cmd, args, opts }; return { code: 0, stdout: "QUALITY GATE STATUS: PASSED", stderr: "" }; } });
  await s.analyze({ wt });
  assert.equal(seen.cmd, "docker");
  assert.ok(!seen.args.join(" ").includes("sekrit"), "token must not appear in the command line");
  assert.ok(seen.args.includes("SONAR_HOST_URL=http://host.docker.internal:9000"));
  assert.equal(seen.opts.env.SONAR_TOKEN, "sekrit");
});

test("the placeholder analyser is always unavailable", async () => {
  assert.equal((await createMissingSonar("x").analyze()).status, "unavailable");
});
