// Yesterday's work: the facts from real git repositories, the section, and the model's reading of it.
// No test reaches the network: every fetch is a fake, and the key is built here.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { run } from "../harness/util.mjs";
import { checkReading, factsText, readCommits } from "../assistant/reading.mjs";
import { NO_ANSWER, respond, workFacts } from "../assistant/respond.mjs";
import { buildBriefing } from "../report/briefing.mjs";
import { buildMorningReport, FALLBACK_NOTE_START } from "../report/morning.mjs";
import { MAX_DIFF, readDiffs, readWork, yesterdayLines } from "../report/yesterday.mjs";
import { createWebServer } from "../web/server.mjs";

const KEY = ["fake", "gemini", "k".repeat(24)].join("-");
const ENV = { NIGHTSHIFT_GEMINI_API_KEY: KEY, NIGHTSHIFT_GEMINI_MODEL: "test-model" };
const ZONE = "Asia/Kolkata";
const NOW = Date.parse("2026-12-22T09:30:00+05:30");
const TOKEN = "yesterday-test-token-1234";

const closers = [];
after(async () => {
  for (const close of closers.reverse()) await close();
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-yesterday-"));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};

async function repoWith(steps = []) {
  const repo = path.join(tmp(), "shop");
  fs.mkdirSync(repo);
  const git = async (args, env) => {
    const { code, stdout, stderr } = await run("git", args, { cwd: repo, ...(env ? { env: { ...process.env, ...env } } : {}) });
    assert.equal(code, 0, `git ${args.join(" ")}: ${stderr}`);
    return stdout.trim();
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.name", "Dev"]);
  await git(["config", "user.email", "dev@example.invalid"]);
  await git(["config", "commit.gpgsign", "false"]);
  const commit = async ({ at, subject, files = {}, by = "dev@example.invalid" }) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      fs.writeFileSync(path.join(repo, name), text);
    }
    await git(["add", "-A"]);
    await git(["commit", "-q", "--allow-empty", "-m", subject], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at, GIT_AUTHOR_EMAIL: by });
  };
  for (const step of steps) await commit(step);
  return { repo, git, commit };
}

const read = (repo, options = {}) => readWork({ repo, now: NOW, timeZone: ZONE, ...options });
const textsOf = (work) => yesterdayLines(work).map((line) => line.text);
const OLD = { at: "2026-12-18T10:00:00+05:30", subject: "Start the shop", files: { "README.md": "shop\n" } };
const CART = { at: "2026-12-21T00:00:00+05:30", subject: "Add the cart total: \"net\" & gross, 100%", files: { "src/cart.mjs": "export const total = () => 0; // TODO: add tax\n" } };
const TESTS = { at: "2026-12-21T23:59:59+05:30", subject: "Test the cart total", files: { "test/cart.test.mjs": "// cart\n" } };
const EARLY = { at: "2026-12-20T23:59:59+05:30", subject: "The day before" };
const LATE = { at: "2026-12-22T00:00:00+05:30", subject: "After midnight" };

test("commits yesterday: his subjects word for word, in order, with times, files and the time since the last one", async () => {
  const { repo } = await repoWith([OLD, EARLY, CART, TESTS, { ...TESTS, at: "2026-12-21T12:00:00+05:30", subject: "Agent change", by: "nightshift@localhost" }, LATE]);
  const work = await read(repo);
  assert.equal(work.status, "ok");
  // Midnight to midnight in his zone, and only his own commits.
  assert.deepEqual(work.commits.map((c) => [c.time, c.subject, c.files]), [["00:00", CART.subject, ["src/cart.mjs"]], ["23:59", TESTS.subject, ["test/cart.test.mjs"]]]);
  assert.deepEqual(textsOf(work), [
    "2 commits on Mon 21 Dec, in shop.",
    `00:00 ${CART.subject}`,
    "23:59 Test the cart total",
    "2 files touched by these commits: src/cart.mjs, test/cart.test.mjs.",
    "No local branch has commits that are not on main.",
    "Last commit 9 hours 30 minutes ago, on Tue 22 Dec at 00:00.",
  ]);
  // The same moments are other days elsewhere: 00:00 in India is still the 20th in UTC.
  assert.deepEqual((await read(repo, { timeZone: "UTC" })).commits.map((c) => c.subject), [CART.subject, TESTS.subject, LATE.subject].slice(1));
  // The section carries them, each with a source, and asks for a reading.
  const briefing = buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE });
  const [section] = briefing.sections;
  assert.deepEqual([section.id, section.title, section.reading, section.lines.length], ["yesterday", "Yesterday", true, 6]);
  assert.deepEqual(section.lines[1].source, { kind: "commit", label: "shop", ref: work.commits[0].sha });
});

test("none yesterday is said in a sentence, with today's commits when there are some; none ever is said too", async () => {
  const quiet = await read((await repoWith([OLD])).repo);
  assert.deepEqual(textsOf(quiet).slice(0, 1), ["No commits on Mon 21 Dec, in shop."]);
  assert.match(textsOf(quiet).at(-1), /^Last commit 3 days 23 hours ago, on Fri 18 Dec at 10:00\.$/);
  const today = await read((await repoWith([OLD, LATE])).repo);
  assert.equal(textsOf(today)[0], "No commits on Mon 21 Dec. 1 commit so far today, Tue 22 Dec.");
  const never = await read((await repoWith()).repo);
  assert.deepEqual(textsOf(never), ["No commits on Mon 21 Dec. shop has no commit of yours yet."]);
  for (const work of [quiet, today, never]) {
    const [section] = buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE }).sections;
    assert.equal(section.id, "yesterday");
    assert.equal(section.reading, undefined, "nothing to read, so nothing is asked");
  }
});

test("a branch with commits that are not on the default branch is named with how many, and its commits are found", async () => {
  const { repo, git, commit } = await repoWith([OLD]);
  await git(["switch", "-q", "-c", "fix/cart-tax"]);
  await commit(CART);
  await commit(TESTS);
  const work = await read(repo);
  assert.deepEqual([work.defaultBranch, work.head, work.branches], ["main", "fix/cart-tax", [{ name: "fix/cart-tax", count: 2 }]]);
  assert.ok(textsOf(work).includes("fix/cart-tax has 2 commits not on main."));
  assert.deepEqual(work.commits.map((c) => c.branches), [["fix/cart-tax"], ["fix/cart-tax"]]);
  await git(["switch", "-q", "main"]);
  await git(["merge", "-q", "--no-ff", "--no-edit", "fix/cart-tax"]);
  const merged = await read(repo);
  assert.equal(merged.branchTotal, 0);
  assert.deepEqual(merged.commits.map((c) => c.subject), [CART.subject, TESTS.subject], "a merge's subject is a tool's, not his");
});

test("a repository that cannot be read gives the reason and never says the day was empty", async () => {
  const plain = tmp();
  const cases = [
    [await read(plain), "it is not a git repository"],
    [await read(path.join(plain, "gone")), "the folder does not exist"],
    [await read(plain, { exec: (cmd, args, options, done) => done(Object.assign(new Error("x"), { code: "ENOENT" }), "", "") }), "git is not installed or not on the path"],
    [await read(plain, { exec: (cmd, args, options, done) => done(Object.assign(new Error("x"), { code: 128 }), "", "fatal: bad object in C:/Users/someone") }), "git could not read its history"],
  ];
  for (const [work, reason] of cases) {
    assert.deepEqual(work, { status: "failed", reason });
    const briefing = buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE });
    assert.ok(!briefing.sections.some((section) => section.id === "yesterday"));
    assert.deepEqual(briefing.unavailable, [{ kind: "repo", status: "failed", reason }]);
    const text = drawn(briefing).join("\n");
    assert.ok(text.includes(`Repository could not be read: ${reason}.`));
    assert.doesNotMatch(text, /No commits/);
  }
});

test("diffs are git's own text; a long one is cut and says so", async () => {
  const { repo } = await repoWith([OLD, CART, { ...TESTS, files: { "big.txt": "line\n".repeat(MAX_DIFF) } }]);
  const work = await read(repo);
  const diffs = await readDiffs({ repo, commits: work.commits });
  assert.deepEqual(diffs.map((diff) => diff.cut), [false, true]);
  assert.match(diffs[0].text, /^diff --git a\/src\/cart\.mjs b\/src\/cart\.mjs[\s\S]*\+export const total = \(\) => 0; \/\/ TODO: add tax/);
  const facts = factsText(work, diffs);
  assert.ok(facts.includes(diffs[0].text) && facts.includes("(its beginning only)"));
});

// ---- the reading ---------------------------------------------------------------------------------

const GOOD = "You were working on the cart total in src/cart.mjs, on fix/cart-tax. It looks like the total is still a stub, with tax left to add. The next thing looks like that TODO.";
const reply = (reading, { feature = "cart total", branch = "fix/cart-tax" } = {}) => JSON.stringify({ feature, branch, reading });
function gemini(...replies) {
  const bodies = [];
  const fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const text = replies[Math.min(bodies.length, replies.length) - 1];
    return { status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] }) };
  };
  return { fetch, bodies };
}
async function branchWork() {
  const { repo, git, commit } = await repoWith([OLD]);
  await git(["switch", "-q", "-c", "fix/cart-tax"]);
  await commit(CART);
  await commit(TESTS);
  const work = await read(repo);
  return { repo, work, diffs: await readDiffs({ repo, commits: work.commits }) };
}

test("the reading is made from the facts and the diffs, and one that keeps to them is shown", async () => {
  const { work, diffs } = await branchWork();
  const model = gemini(reply(GOOD));
  assert.deepEqual(await readCommits({ work, diffs, env: ENV, fetch: model.fetch }), { status: "answered", text: GOOD });
  // The branch is always said, from its checked field when the sentences leave it out.
  const short = await readCommits({ work, diffs, env: ENV, fetch: gemini(reply("The cart total is a stub.")).fetch });
  assert.equal(short.text, "The cart total is a stub. This work is on fix/cart-tax.");
  const unsaid = await readCommits({ work, diffs, env: ENV, fetch: gemini(reply("The cart total is a stub.", { branch: "none" })).fetch });
  assert.equal(unsaid.text, "The cart total is a stub.");
  const told = model.bodies[0].systemInstruction.parts[0].text;
  for (const fact of [CART.subject, "23:59 commit", "src/cart.mjs", "- fix/cart-tax: 2 commits", "Last commit: 9 hours", "+export const total = () => 0; // TODO: add tax"]) assert.ok(told.includes(fact), fact);
  // How the day ended is said last, so that an earlier diff's open list does not outweigh it.
  assert.ok(model.bodies[0].contents[0].parts[0].text.includes(`${CART.subject}\n23:59 Test the cart total\n`));
});

test("a reading that names something outside the facts is asked for once more, then never shown", async () => {
  const { work, diffs } = await branchWork();
  const source = factsText(work, diffs);
  const why = (text, given = {}) => checkReading({ text, feature: "cart total", branch: "fix/cart-tax", ...given }, work, source).reason;
  assert.equal(why(GOOD), undefined);
  assert.equal(why("You were on fix/checkout."), "name");
  assert.equal(why("The work is on the payments branch."), "branch");
  assert.equal(why("It is on a branch called checkout."), "branch");
  assert.equal(why("It is on branch cart-v2."), "branch");
  assert.equal(why("The cart is done.", { branch: "checkout" }), "branch");
  assert.equal(why("You changed src/tax.mjs."), "name");
  assert.equal(why("You wired up the Stripe client."), "name");
  assert.equal(why("You added computeTax to the cart."), "name");
  assert.equal(why("Commit 0a1b2c3d4 is the last one."), "commit");
  assert.equal(why("You made 7 commits."), "number");
  assert.equal(why("You made five commits."), "number");
  assert.equal(why("You made two commits, and the cart is 100% done."), "number");
  assert.equal(why("You were on it.", { feature: "payment flow" }), "feature");
  assert.equal(why("x ".repeat(600)), "length");
  assert.equal(why("The commits do not say what the feature was.", { feature: "", branch: "" }), undefined);

  for (const bad of ["You changed src/tax.mjs.", "The work is on the payments branch."]) {
    const logs = [];
    const fixed = gemini(reply(bad), reply(GOOD));
    assert.equal((await readCommits({ work, diffs, env: ENV, fetch: fixed.fetch, log: (line) => logs.push(line) })).text, GOOD);
    assert.match(fixed.bodies[1].contents[0].parts[0].text, /not in the FACTS/);
    const stubborn = gemini(reply(bad));
    assert.deepEqual(await readCommits({ work, diffs, env: ENV, fetch: stubborn.fetch }), { status: "discarded", text: null });
    assert.equal(stubborn.bodies.length, 2);
    assert.ok(logs.every((line) => !line.includes(bad)));
  }
});

// ---- the page --------------------------------------------------------------------------------------

class FakeNode {
  constructor(tag) { Object.assign(this, { tag, className: "", dataset: {}, attrs: {}, children: [], own: "" }); }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.own = String(value); }
}
const doc = { createElement: (tag) => new FakeNode(tag) };
const sandbox = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(fileURLToPath(new URL("../web/page/app.js", import.meta.url)), "utf8"), sandbox);
const page = sandbox.module.exports;
const nodes = (node) => [node, ...node.children.flatMap(nodes)];
const texts = (root) => nodes(root).map((node) => node.own).filter((text) => text !== "");
function draw(briefing) {
  const root = new FakeNode("div");
  page.renderBriefing(doc, root, page.briefingView(briefing, new Date(NOW)));
  return root;
}
const drawn = (briefing) => texts(draw(briefing));
function emptyReport() {
  const dir = tmp();
  return buildMorningReport({ runsDir: dir, attestationsFile: path.join(dir, "attestations.jsonl"), now: () => new Date(NOW).toISOString() });
}

test("the page shows the commits at once, the reading beside them under its label, and one line when there is none", async () => {
  const { work } = await branchWork();
  const root = draw(buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE }));
  const box = nodes(root).find((node) => node.dataset.region === "reading");
  const commitsShown = () => [CART.subject, TESTS.subject].every((subject) => texts(root).includes(subject));
  assert.ok(commitsShown());
  assert.deepEqual(texts(box), ["Gemini's reading of these commits, not a record", "Reading the commits."]);
  page.drawReading(doc, box, { status: "answered", text: GOOD });
  assert.deepEqual(texts(box), ["Gemini's reading of these commits, not a record", GOOD]);
  assert.ok(commitsShown());
  for (const result of [{ status: "absent", text: null }, { status: "failed", text: null }, { status: "discarded", text: null }, {}]) {
    page.drawReading(doc, box, result);
    assert.deepEqual(texts(box), ["The reading of these commits is not available right now."]);
    assert.ok(commitsShown());
  }
});

test("a long day folds its later commits, and every one is still there", async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ at: `2026-12-21T${String(i + 1).padStart(2, "0")}:00:00+05:30`, subject: `Step ${i + 1}` }));
  const root = draw(buildBriefing({ report: emptyReport(), sources: [], work: await read((await repoWith(many)).repo), timeZone: ZONE }));
  const fold = nodes(root).find((node) => node.tag === "details");
  assert.deepEqual(texts(root).filter((text) => text.startsWith("Step ")), many.map((step) => step.subject));
  assert.deepEqual(texts(fold).filter((text) => text.startsWith("Step ")), many.slice(6).map((step) => step.subject));
});

// ---- the server ------------------------------------------------------------------------------------

async function serve(options) {
  const root = tmp();
  const runs = path.join(root, "runs");
  fs.mkdirSync(runs);
  fs.writeFileSync(path.join(runs, "attestations.jsonl"), "");
  const logs = [];
  const server = createWebServer({
    repo: root, runs, token: TOKEN, env: ENV, now: () => new Date(NOW).toISOString(), log: (line) => logs.push(line), timeoutMs: 2_000,
    overnight: { collect: async () => [] }, fetch: async () => assert.fail("no request expected"), ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const get = (target, headers = { cookie: `ns_k=${TOKEN}` }) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path: target, headers, agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    }).on("error", reject);
  });
  const chat = (question) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method: "POST", path: `/api/chat?tz=${ZONE}`, headers: { cookie: `ns_k=${TOKEN}`, "content-type": "application/json" }, agent: false }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve(JSON.parse(text)));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ question }));
  });
  return { get, logs, chat };
}

// ---- the chat --------------------------------------------------------------------------------------

const RUN_NOTE = `${FALLBACK_NOTE_START} an earlier session, 2026-12-19.`;
const said = (text, { run = false, own = true, day = false } = {}) => JSON.stringify({ about_run: run, about_day: day, about_yesterday: own, reply: text });

test("a question about yesterday is answered from the Yesterday section and does not talk about the run", async () => {
  const { work } = await branchWork();
  const briefing = buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE });
  const report = { ...emptyReport(), note: RUN_NOTE };
  const ask = (text, ...replies) => {
    const m = gemini(...replies);
    return respond({ text, report, briefing, reading: GOOD, env: ENV, fetch: m.fetch }).then((result) => ({ ...result, bodies: m.bodies }));
  };
  const answer = "You made 2 commits on Mon 21 Dec: the cart total at 00:00 and its test at 23:59, both on fix/cart-tax.";
  // Even when the model wrongly says that the answer is about the run, the run's note is not added to it.
  for (const run of [false, true]) {
    const result = await ask("what did I do yesterday?", said(answer, { run }));
    assert.deepEqual([result.model, result.text, result.bodies.length], ["answered", answer, 1]);
  }
  const { bodies } = await ask("what did I do yesterday?", said(answer));
  const told = bodies[0].systemInstruction.parts[0].text;
  const section = told.slice(told.indexOf("\n\nYESTERDAY\n"));
  for (const line of briefing.sections.find(({ id }) => id === "yesterday").lines) assert.ok(section.includes(`- ${line.text}`), line.text);
  assert.ok(section.includes(`an interpretation and not a record:\n${GOOD}`));

  // Bringing in the run is refused, asked for once more, and never shown.
  const strayed = await ask("what did I do yesterday?", said("The most recent run kept nothing."), said(answer));
  assert.equal(strayed.text, answer);
  assert.match(strayed.bodies[1].contents[0].parts[0].text, /answer from the YESTERDAY section only/);
  assert.equal((await ask("what did I do yesterday?", said("The most recent run kept nothing."))).text, NO_ANSWER);
  // The allowed set is those facts and nothing more: not a number, branch or file from elsewhere, the report included.
  for (const bad of ["You made 7 commits.", "You were on fix/checkout.", "You changed src/tax.mjs.", "It was session 2026-12-19."]) {
    const refused = await ask("where did I leave off?", said(bad));
    assert.deepEqual([refused.model, refused.text], ["discarded", NO_ANSWER], bad);
  }
  // A question about the run still gets the run, with its note, and the commits do not vouch for it.
  const run = await ask("what happened last night?", said("Nothing ran.", { run: true, own: false }));
  assert.equal(run.text, `Nothing ran.\n\n${RUN_NOTE}`);
  assert.equal((await ask("what happened last night?", said("The run changed src/cart.mjs.", { run: true, own: false }))).model, "discarded");
});

test("the chat is told when there were no commits, or that the repository could not be read", async () => {
  const facts = (work) => workFacts(buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE }), "old reading");
  assert.match(facts(await read((await repoWith()).repo)), /^- No commits on Mon 21 Dec\. shop has no commit of yours yet\./);
  assert.equal(facts(await read(tmp())), "Repository could not be read: it is not a git repository.");
  assert.equal(facts(undefined), "");
});

test("/api/chat gets the page's own reading, and only while it is about the same commits", async () => {
  const { repo, git, commit } = await repoWith([OLD]);
  await git(["switch", "-q", "-c", "fix/cart-tax"]);
  await commit(CART);
  const told = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const isReading = body.systemInstruction.parts[0].text.includes("\n\nFACTS\n");
    if (!isReading) told.push(body.systemInstruction.parts[0].text);
    return gemini(isReading ? reply(GOOD) : said("You worked on the cart total.")).fetch(url, init);
  };
  const { get, chat, logs } = await serve({ workRepo: repo, fetch });
  assert.equal((await chat("what did I do yesterday?")).text, "You worked on the cart total.");
  await get(`/api/reading?tz=${ZONE}`);
  await chat("what did I do yesterday?");
  await commit(TESTS);
  await chat("what did I do yesterday?");
  assert.deepEqual(told.map((text) => text.includes(GOOD)), [false, true, false]);
  assert.ok(told.every((text) => text.includes(`- 00:00 ${CART.subject}`)));
  assert.ok(logs.every((line) => !line.includes("cart")));
});

// ---- the first load --------------------------------------------------------------------------------

test("the first part of the briefing does not wait for the mail, and the whole one joins the same read", async () => {
  // The commits are already read: on a busy machine git alone can take longer than the page waits (the next test).
  const { work } = await branchWork();
  let finish;
  let reads = 0;
  const slow = new Promise((resolve) => { finish = () => resolve([{ source: "gmail", status: "ok", reason: null, items: [] }, { source: "calendar", status: "ok", reason: null, items: [] }]); });
  const { get } = await serve({ readWork: async () => work, env: {}, overnight: { collect: () => { reads += 1; return slow; } } });
  const first = JSON.parse((await get(`/api/briefing?tz=${ZONE}&wait=0`)).text);
  assert.deepEqual(first.pending, ["calendar", "mail"]);
  assert.deepEqual([first.sections.map((section) => section.id), first.unavailable], [["yesterday"], []]);

  const drawnFirst = drawn(first);
  for (const text of [CART.subject, "Reading your mail.", "Reading your calendar."]) assert.ok(drawnFirst.includes(text), text);
  assert.doesNotMatch(drawnFirst.join("\n"), /No messages|Nothing is (?:scheduled|recorded for your day)|no highlights|could not be read/);

  const whole = get(`/api/briefing?tz=${ZONE}`);
  finish();
  const body = JSON.parse((await whole).text);
  assert.equal(body.pending, undefined);
  assert.deepEqual(body.sections.map((section) => section.id), ["yourDay", "whileYouSlept", "yesterday"]);
  assert.equal(reads, 2, "the collector itself shares one read between them");
  // Once it has been read, nothing is pending.
  assert.equal(JSON.parse((await get(`/api/briefing?tz=${ZONE}&wait=0`)).text).pending, undefined);
});

test("git that takes long does not hold the page either: the commits are named as still being read", async () => {
  const pending = page.briefingView({ ...buildBriefing({ report: emptyReport(), sources: [], timeZone: ZONE }), pending: ["repo"] });
  assert.deepEqual([pending.sections[0]].map((section) => [section.id, section.lines[0].text, section.reading]), [["yesterday", "Reading your commits.", false]]);
  const { work } = await branchWork();
  const { get } = await serve({ env: {}, readWork: () => new Promise((resolve) => setTimeout(resolve, 900, work)) });
  const first = JSON.parse((await get(`/api/briefing?tz=${ZONE}&wait=0`)).text);
  assert.deepEqual([first.pending, first.sections], [["repo"], []]);
  const whole = JSON.parse((await get(`/api/briefing?tz=${ZONE}`)).text);
  assert.deepEqual([whole.pending, whole.sections.map((section) => section.id)], [undefined, ["yesterday"]]);
});

test("when the mail arrives, the sections already on the page are kept as they are", async () => {
  const { work } = await branchWork();
  const briefing = buildBriefing({ report: emptyReport(), sources: [], work, timeZone: ZONE });
  const root = draw({ ...briefing, pending: ["calendar", "mail"] });
  const section = () => nodes(root).find((node) => node.dataset.id === "yesterday");
  const before = section();
  page.drawReading(doc, nodes(before).find((node) => node.dataset.region === "reading"), { status: "answered", text: GOOD });
  const mail = [{ source: "gmail", status: "ok", reason: null, items: [] }];
  page.renderBriefing(doc, root, page.briefingView(buildBriefing({ report: emptyReport(), sources: mail, work, timeZone: ZONE })), { yesterday: before });
  assert.equal(section(), before);
  assert.ok(texts(root).includes(GOOD) && texts(root).includes("No messages arrived while you slept."));
  assert.ok(!texts(root).includes("Reading your mail."));
});

test("without a key the briefing still has every commit, and the reading says it is absent", async () => {
  const { repo } = await branchWork();
  const { get } = await serve({ workRepo: repo, env: {} });
  const briefing = JSON.parse((await get(`/api/briefing?tz=${ZONE}`)).text);
  const section = briefing.sections.find((entry) => entry.id === "yesterday");
  assert.deepEqual(section.lines.slice(1, 3).map((line) => line.text), [`00:00 ${CART.subject}`, "23:59 Test the cart total"]);
  assert.deepEqual(JSON.parse((await get(`/api/reading?tz=${ZONE}`)).text), { status: "absent", text: null });
});

test("/api/reading: needs the cookie, is asked once for the same facts, tries again after a failure, and logs no content", async () => {
  const { repo } = await branchWork();
  const model = gemini(reply(GOOD));
  const { get, logs } = await serve({ workRepo: repo, fetch: model.fetch });
  assert.equal((await get("/api/reading", {})).status, 401);
  for (let i = 0; i < 2; i += 1) assert.deepEqual(JSON.parse((await get(`/api/reading?tz=${ZONE}`)).text), { status: "answered", text: GOOD });
  assert.equal(model.bodies.length, 1);
  assert.ok(logs.every((line) => !line.includes("cart")));

  let calls = 0;
  const broken = await serve({ workRepo: repo, fetch: async () => { calls += 1; return { status: 503, json: async () => ({}) }; } });
  for (let i = 0; i < 2; i += 1) assert.deepEqual(JSON.parse((await broken.get(`/api/reading?tz=${ZONE}`)).text), { status: "failed", text: null });
  assert.equal(calls, 2);
  // No commits yesterday: nothing is asked.
  const quiet = await serve({ workRepo: (await repoWith([OLD])).repo });
  assert.deepEqual(JSON.parse((await quiet.get(`/api/reading?tz=${ZONE}`)).text), { status: "none", text: null });
});
