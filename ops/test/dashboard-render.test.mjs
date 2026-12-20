import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { generate } from "../dashboard/generate.mjs";

const chain = createRequire(import.meta.url)("../dashboard/chain.js");
const root = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/dashboard/", import.meta.url));
const synthetic = path.join(fixtures, "synthetic-attestations.jsonl");
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "dash-page-"));

function pages(options = {}) {
  const out = options.out ?? tmpDir();
  const result = generate({ root, ...options, out });
  const html = result.written.filter((f) => f.endsWith(".html")).map((f) => fs.readFileSync(f, "utf8"));
  return { out, result, html, index: html[0] };
}

// Visible markup: the inlined JSON and the verbatim raw records keep the record's own nulls.
const visible = (html) =>
  html
    .replaceAll(/<script type="application\/json"[^>]*>[^<]*<\/script>/g, "")
    .replaceAll(/<pre class="raw">[^<]*<\/pre>/g, "");

test("the latest night's verdict carries the not-computed count and its denominator", () => {
  // A frozen copy of the first nine log entries: the live log grows with every night.
  const attestationsFile = path.join(fixtures, "real-night-attestations.jsonl");
  const { result, index } = pages({ runsDir: tmpDir(), attestationsFile });
  const sentence = "Nothing was kept from 1 attempted change; 1 of 5 gate conditions could not be computed.";
  assert.equal(result.verdict, sentence);
  assert.ok(index.includes(`<h1 data-verdict>${sentence}</h1>`));
  assert.ok(index.includes("5 conditions. 3 passed, 1 not computed, 1 skipped."));
});

test("results use only the four words, ordered by how much is hidden", () => {
  const { index } = pages({ runsDir: fixtures, attestationsFile: synthetic });
  const tables = index.split('<table class="gate">').slice(1).map((t) => t.split("</table>")[0]);
  const results = tables.map((t) => [...t.matchAll(/<td class="result mono">([^<]*)<\/td>/g)].map((m) => m[1]));
  assert.deepEqual(results[1], ["NOT COMPUTED", "SKIPPED", "PASS", "PASS", "PASS"]);
  assert.deepEqual(results[2], ["FAIL", "SKIPPED", "SKIPPED", "PASS", "PASS"]);
  const words = new Set(["NOT COMPUTED", "FAIL", "SKIPPED", "PASS"]);
  assert.ok(results.flat().every((r) => words.has(r)));
});

test("the synthetic night shows the unproven kept change and the patch", () => {
  const { index } = pages({ runsDir: fixtures, attestationsFile: synthetic });
  assert.ok(index.includes("Kept 2 of 3 attempted changes, 1 of them unproven; 1 of 15 gate conditions could not be computed."));
  assert.ok(index.includes("Treat it as unproven on static-analysis."));
  assert.ok(index.includes("change.patch · sha256 "));
  assert.ok(index.includes("+new &lt;line&gt;"));
});

test("no gate cell is empty and unrecorded fields say so", () => {
  for (const html of pages().html) {
    assert.doesNotMatch(html, /<td[^>]*>\s*<\/td>/);
    assert.doesNotMatch(visible(html), /\b(undefined|null|NaN)\b/);
  }
  const { index } = pages();
  for (const text of [
    "Reason written: not recorded",
    "Change applied: not recorded",
    "Working tree restored: not recorded",
    "Diff: not recorded",
    '<td class="mono">not recorded</td>',
    '<td class="evidence">not recorded</td>',
  ]) {
    assert.ok(index.includes(text), text);
  }
});

test("a discarded change is neutral and there is no aggregate badge", () => {
  const { index, out } = pages();
  assert.match(index, /class="row row-discarded"/);
  assert.doesNotMatch(index, /class="[^"]*(row-discarded|card-discarded|glyph-discarded)[^"]*(is-pass|is-fail|verified|broken)/);
  assert.doesNotMatch(index, /class="[^"]*badge/);
  for (const rule of fs.readFileSync(path.join(out, "page.css"), "utf8").split("}")) {
    if (rule.includes("discarded")) assert.doesNotMatch(rule, /--(red|green|amber)/);
  }
});

test("the page needs no network and uses relative paths", (t) => {
  // Inside the repository, so run files have a relative path from the page.
  const inside = fs.mkdtempSync(path.join(root, "dash-test-"));
  t.after(() => fs.rmSync(inside, { recursive: true, force: true }));
  const { out, html } = pages({ out: inside });
  for (const page of html) {
    for (const [, target] of visible(page).matchAll(/(?:href|src)="([^"]*)"/g)) {
      assert.doesNotMatch(target, /^([a-z]+:|\/)/i, target);
    }
    assert.doesNotMatch(page, /type="module"/);
  }
  for (const asset of ["page.css", "page.js", "chain.js"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(out, asset), "utf8"), /https?:\/\/|url\(|@import|fetch\(/);
  }
});

test("a tampered log gives a page whose inlined chain breaks at the right record", () => {
  const lines = fs.readFileSync(path.join(root, "runs", "attestations.jsonl"), "utf8").trim().split(/\r?\n/);
  const entry = JSON.parse(lines[6]);
  entry.reason = `G${entry.reason.slice(1)}`;
  lines[6] = JSON.stringify(entry);
  const file = path.join(tmpDir(), "attestations.jsonl");
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  const { index } = pages({ attestationsFile: file });
  const data = JSON.parse(index.split('id="chain-data">')[1].split("</script>")[0]);
  const result = chain.verifyChain(data.entries);
  assert.equal(result.brokenAt, 6);
  assert.ok(index.includes("Chain broken at record 6"));
  assert.ok(index.includes("This record does not verify. Do not trust it until the break is explained."));
});

test("an unknown night is refused", () => {
  assert.throws(() => pages({ night: "nope" }), /unknown night "nope"/);
});
