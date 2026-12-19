// saveSecret: which names and values it accepts, and what it leaves alone.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_SECRET_LENGTH, loadEnvFile, saveSecret } from "../report/envfile.mjs";

const NAME = "NIGHTSHIFT_SLACK_TOKEN";
const VALUE = "fake" + "-value-" + "q".repeat(12);
const isIgnored = async () => true;

function envFileWith(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".env.local");
  fs.writeFileSync(file, text);
  return file;
}

test("saveSecret replaces its own line and keeps every other byte", async (t) => {
  const file = envFileWith(t, `A=1\r\n${NAME}=old\r\nB=2`);
  await saveSecret({ envFile: file, name: NAME, value: VALUE, isIgnored });
  assert.equal(fs.readFileSync(file, "utf8"), `A=1\r\n${NAME}=${VALUE}\r\nB=2`);
  assert.equal(loadEnvFile(file, {})[NAME], VALUE);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [".env.local"]);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("saveSecret refuses every character outside printable ASCII", async (t) => {
  const file = envFileWith(t, "A=1\n");
  for (const value of ["ab\u00e9", "ab\u20ac", "ab\ud800", "ab\u007f"]) {
    const save = saveSecret({ envFile: file, name: NAME, value, isIgnored });
    await assert.rejects(save, { code: "invalid_value" });
  }
  assert.equal(fs.readFileSync(file, "utf8"), "A=1\n");
});

test("saveSecret rejects unsafe values and unknown names without writing", async (t) => {
  const file = envFileWith(t, "A=1\n");
  const bad = ["", `${VALUE}\nB=2`, `B=${VALUE}`, `${VALUE}\u0000`, `${VALUE}\t`, `${VALUE}'`, `${VALUE}"`, `${VALUE}#`, "q".repeat(MAX_SECRET_LENGTH + 1)];
  for (const value of bad) {
    await assert.rejects(saveSecret({ envFile: file, name: NAME, value, isIgnored }), (error) => {
      assert.equal(error.code, "invalid_value");
      assert.ok(!error.message.includes("qqqq"));
      return true;
    });
  }
  await assert.rejects(saveSecret({ envFile: file, name: "PATH", value: VALUE, isIgnored }), { code: "unknown_name" });
  await assert.rejects(saveSecret({ envFile: file, name: NAME, value: VALUE, isIgnored: async () => false }), { code: "not_ignored" });
  await assert.rejects(saveSecret({ envFile: file, name: NAME, value: VALUE }), { code: "not_ignored" });
  assert.equal(fs.readFileSync(file, "utf8"), "A=1\n");
});
