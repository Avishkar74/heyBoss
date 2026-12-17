import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The core (harness/) and the agents must not know what any chore does. If one of these words
// appears there, a chore has leaked into the loop and the next chore will cost a rewrite.
const FORBIDDEN = /dependenc|semver|package\.json|lockfile|outdated|\bdocs?\b|readme|markdown|drift|changelog/i;
const here = path.dirname(fileURLToPath(import.meta.url));

function sources(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => path.join(dir, f));
}

for (const dir of ["../harness", "../agents"]) {
  for (const file of sources(path.join(here, dir))) {
    test(`${dir}/${path.basename(file)} names no chore`, () => {
      const hits = fs.readFileSync(file, "utf8").split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => FORBIDDEN.test(l));
      assert.deepEqual(hits, [], `chore vocabulary in core: ${JSON.stringify(hits)}`);
    });
  }
}

test("chores live under chores/ and the core never imports them", () => {
  for (const file of [...sources(path.join(here, "../harness")), ...sources(path.join(here, "../agents"))]) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /from ["'][^"']*chores\//, path.basename(file));
  }
});
