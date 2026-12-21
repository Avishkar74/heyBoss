// The propose item of the demo path, read-only: a night with no proposal says how one is made and that this page
// cannot start a run; a night with a recorded proposal shows its pull request card and link, with no such line.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { appendAttestation } from "../harness/attest.mjs";
import { collect } from "../dashboard/collect.mjs";
import { reportDetail, reportList } from "../dashboard/reports.mjs";

const PAGE = path.join(fileURLToPath(new URL("../../", import.meta.url)), "ops", "web", "page");
const sandbox = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(path.join(PAGE, "app.js"), "utf8"), sandbox);
const page = sandbox.module.exports;

class FakeNode {
  constructor(tag) { this.tag = tag; this.className = ""; this.dataset = {}; this.attrs = {}; this.children = []; this.own = ""; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.own = String(value); this.children = []; }
  get textContent() { return this.own + this.children.map((child) => child.textContent).join(""); }
}
const doc = { createElement: (tag) => new FakeNode(tag) };
const walk = (node, visit) => { visit(node); node.children.forEach((child) => walk(child, visit)); };
const nodesWith = (root, className) => { const out = []; walk(root, (n) => { if (n.className.split(" ").includes(className)) out.push(n); }); return out; };

const temps = [];
after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
function night(proposal) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-propose-"));
  temps.push(dir);
  const file = path.join(dir, "attestations.jsonl");
  appendAttestation(file, {
    runId: "p-c1", chore: "docs-drift", candidate: { id: "c1", title: "Fix a doc" }, baseCommit: "a".repeat(40),
    decision: "accept", reason: "the gate passed on every condition and the change was kept",
    gate: { pass: true, digest: "d".repeat(64), stages: [{ name: "scope", status: "passed" }, { name: "tests", status: "passed" }] },
    builder: { name: "b", attempts: 1 }, ...(proposal === undefined ? {} : { proposal }),
  }, () => "2026-12-19T10:00:00.000Z");
  return collect({ runsDir: dir, attestationsFile: file });
}
const draw = (detail) => {
  const root = new FakeNode("div");
  page.renderReportDetail(doc, root, page.detailView(detail));
  return root;
};
const prRegion = (root) => nodesWith(root, "region").find((n) => n.dataset.region === "pull-request");

test("A: a recorded proposal reaches the page as a pull request card with its link, and no how-to line", () => {
  const m = night({ number: 41, url: "https://github.com/o/r/pull/41", closed: false });
  const detail = reportDetail(m, m.nights[0].id);
  assert.deepEqual({ number: detail.pullRequest.number, state: detail.pullRequest.state, text: detail.pullRequest.text, url: detail.pullRequest.url }, { number: 41, state: "open", text: "Pull request #41 open", url: "https://github.com/o/r/pull/41" });
  assert.equal(reportList(m).nights[0].pullRequest.text, "Pull request #41 open");
  const region = prRegion(draw(detail));
  assert.deepEqual(nodesWith(region, "pill").map((n) => n.own), ["Pull request #41 open"]);
  const open = nodesWith(region, "button").find((n) => n.tag === "a" && n.own === "Open pull request");
  assert.equal(open.attrs.href, "https://github.com/o/r/pull/41");
  assert.equal(open.attrs.rel, "noopener");
  assert.equal(nodesWith(region, "pr-how").length, 0);
  // A closed one says closed.
  const closed = night({ number: 7, url: "https://github.com/o/r/pull/7", closed: true });
  assert.equal(reportDetail(closed, closed.nights[0].id).pullRequest.text, "Pull request #7 closed");
});

test("B: with no proposal the card says how one is made and that this page cannot start a run", () => {
  const m = night(undefined);
  const detail = reportDetail(m, m.nights[0].id);
  assert.equal(detail.pullRequest, null);
  const region = prRegion(draw(detail));
  assert.equal(nodesWith(region, "pill").length, 0);
  assert.equal(nodesWith(region, "pr-none").length, 1);
  const [how] = nodesWith(region, "pr-how");
  assert.match(how.own, /--propose/);
  assert.match(how.own, /NIGHTSHIFT_PROPOSE_TOKEN/);
  assert.match(how.own, /node ops\/cli\.mjs run <chore> --propose/);
  assert.match(how.own, /cannot start a run/);
  // Read-only: no button, link or form in the card.
  const controls = [];
  walk(region, (n) => { if (["button", "a", "form", "input"].includes(n.tag)) controls.push(n.tag); });
  assert.deepEqual(controls, []);
  // And the page script has no request that starts a run.
  const js = fs.readFileSync(path.join(PAGE, "app.js"), "utf8");
  assert.doesNotMatch(js, /\/api\/run|method:\s*"POST"[^}]*run/i);
});
