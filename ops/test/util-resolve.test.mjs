import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveCommand } from "../harness/util.mjs";

const WIN_EXEC = "C:\\Program Files\\nodejs\\node.exe";
const POSIX_EXEC = "/opt/hostedtoolcache/node/24.24.0/x64/bin/node";
const winCli = (cmd) => `C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\${cmd}-cli.js`;

for (const cmd of ["npm", "npx"]) {
  test(`win32 with the cli script present rewrites ${cmd} to node plus script`, () => {
    const seen = [];
    const exists = (p) => {
      seen.push(p);
      return true;
    };
    const args = ["run", "build"];
    const result = resolveCommand(cmd, args, { platform: "win32", execPath: WIN_EXEC, exists });
    assert.deepEqual(result, { cmd: WIN_EXEC, args: [winCli(cmd), "run", "build"] });
    assert.deepEqual(seen, [winCli(cmd)]);
    assert.deepEqual(args, ["run", "build"]);
  });

  test(`win32 with the cli script missing leaves ${cmd} unchanged`, () => {
    const args = ["ci"];
    const result = resolveCommand(cmd, args, { platform: "win32", execPath: WIN_EXEC, exists: () => false });
    assert.deepEqual(result, { cmd, args: ["ci"] });
    assert.deepEqual(args, ["ci"]);
  });

  for (const platform of ["linux", "darwin"]) {
    test(`${platform} never rewrites ${cmd}, even when exists says true`, () => {
      const args = ["test"];
      const result = resolveCommand(cmd, args, { platform, execPath: POSIX_EXEC, exists: () => true });
      assert.deepEqual(result, { cmd, args: ["test"] });
      assert.deepEqual(args, ["test"]);
    });
  }
}

for (const platform of ["win32", "linux", "darwin"]) {
  test(`${platform} leaves other commands untouched`, () => {
    for (const cmd of ["node", "git", "npm.cmd", "pnpm", "yarn"]) {
      const args = ["--version"];
      const execPath = platform === "win32" ? WIN_EXEC : POSIX_EXEC;
      const result = resolveCommand(cmd, args, { platform, execPath, exists: () => true });
      assert.deepEqual(result, { cmd, args: ["--version"] });
      assert.deepEqual(args, ["--version"]);
    }
  });
}

test("defaults resolve without throwing", () => {
  const result = resolveCommand("git", ["status"]);
  assert.deepEqual(result, { cmd: "git", args: ["status"] });
});
