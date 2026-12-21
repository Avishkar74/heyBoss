// Static checks over ops/dashboard/page.css for narrow screens. No browser is started: the layout at 390px is not exercised.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const css = fs.readFileSync(path.join(fileURLToPath(new URL("../dashboard/", import.meta.url)), "page.css"), "utf8");
const rule = (selector) => {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `rule ${selector}`);
  return css.slice(start, css.indexOf("}", start));
};

test("the diff sits in a fixed-height box that scrolls both ways, with a pre that is never squeezed", () => {
  const scroll = rule(".diff-scroll");
  assert.match(scroll, /\bheight: 320px/);
  assert.match(scroll, /overflow: auto/);
  assert.match(scroll, /max-width: 100%/);
  assert.match(scroll, /min-width: 0/);
  const pre = rule(".diff pre");
  assert.match(pre, /width: max-content/);
  assert.match(pre, /min-width: 60ch/);
  assert.match(pre, /white-space: pre;/);
  assert.match(rule(".diff-head"), /position: sticky/);
  assert.match(rule(".diff-head"), /overflow-wrap: anywhere/);
});

test("the diff box has a scroll shadow that works in both themes and a swipe hint at narrow widths", () => {
  const scroll = rule(".diff-scroll");
  assert.match(scroll, /background-attachment:[^;]*\blocal\b/);
  assert.match(scroll, /background-attachment:[^;]*\bscroll\b/);
  assert.match(scroll, /var\(--surface\)/);
  assert.doesNotMatch(scroll, /#[0-9a-fA-F]{3,8}\b/);
  assert.match(css, /@media \(max-width: 700px\) \{[^@]*swipe sideways to read/);
  assert.match(css, /\.diff h3::after \{ content: " · swipe sideways to read"/);
});

test("the change-card size text never wraps and has no max-width", () => {
  const size = rule(".row-size");
  assert.match(size, /white-space: nowrap/);
  assert.doesNotMatch(size, /max-width/);
});

test("grid children and long tokens cannot widen the page", () => {
  assert.match(css, /\.layout > \* \{ min-width: 0; \}/);
  assert.match(css, /\.mono, \.hash \{ overflow-wrap: anywhere; \}/);
  assert.match(rule(".raw"), /overflow: auto/);
  assert.match(rule(".raw"), /overflow-wrap: anywhere/);
});
