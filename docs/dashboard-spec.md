Three lines of framing before the document. This is research plus a buildable spec for one page, not a design system. The three decisions that carry the most weight: (1) red and green are reserved for gate conditions and chain state only, never for kept or discarded, because a rejection is the system working; (2) there is no aggregate pass badge anywhere, only a sentence with a denominator that must carry the not-computed count; (3) the page recomputes the attestation chain in the browser from the same bytes it displays, and states plainly what that does and does not prove.

# Nightshift: one page for one night

A UI specification for the post-run dashboard of an unattended repository agent. Researched against open-source agent dashboards, CI verdict surfaces, observability tools, and voice-state work, then specified down to copy.

---

## Part 1. What I read, and what is worth taking

Twelve sources, two or three lines each. Every one is cited so the claim can be checked.

### Agent and assistant dashboards

**mertozbas/aethon**: https://github.com/mertozbas/aethon
Self-hosted personal assistant with a live dashboard: overview, a "Features" page that lists capability status, a live company of pixel-agents, sessions, session recordings with replay, memory, config, logs, agents, SOPs (README, "Live dashboard" bullet).
Worth taking: the capability-status row. A row that names a capability and puts a state word beside it is the same primitive as a gate condition, and it reads as a checklist rather than a score. Also the recording/replay idea: the run should be replayable from files alone, which is what makes a static page honest.
Not worth copying: the eleven-surface admin shell, token and budget surfaces, and the ambient pixel-art agents. It is an operator console for a running assistant. Any sidebar here turns a fifteen-second answer into a place to browse.

**huntermixhunter/D.A.T.A**: https://github.com/huntermixhunter/D.A.T.A
"Dashboard for Agentic Thought and Action": a Crew Deck showing who is working on what, system vitals, missions, a duty roster, standing orders as cron tasks, plus an arcade game inside the dashboard (README, "Highlights" and "A look around").
Worth taking: the compact status table with a per-agent state word, and standing orders rendered as a list with last-run state. That is the shape of a run history.
Not worth copying: density is the product there ("mission-control interface"), and there is a game in it. Nothing on that dashboard is post-hoc or linked to evidence. Copying its feel would produce a page that looks busy and proves nothing.

**MervinPraison/PraisonAIUI**: https://github.com/MervinPraison/PraisonAIUI
Nineteen admin pages and six selectable UI styles (dashboard, chat, agents, playground with input and output side by side, docs, custom) from one `app.py`.
Worth taking: the playground's side-by-side pairing, which maps onto "diff beside gate evidence" for a single change. The style-preset menu is also a useful negative example: it shows how a dashboard becomes a place with modes instead of a page with an answer.
Not worth copying: the multi-page admin chrome, the config surfaces, the model pickers. It is a framework demo. Our page has one job and no settings.

**jchristn/Wilson**: https://github.com/jchristn/Wilson
Local model chat server and dashboard with request history, response timing, request and response payload metadata, model-server health checks "with thresholds and recent history", and thumbs-up/down feedback capture.
Worth taking: the health-check row pattern, a value with a threshold and a short history beside it. The honest analogue for us is value, the command that produced it, and the result. The threshold is where we differ, and that difference is the whole design (see the gate section).
Not worth copying: it is chat-first, and the feedback buttons are exactly the kind of decoration a security record must not carry.

**mhiqrambg/mibp-chat-ai-dashboard**: https://github.com/mhiqrambg/mibp-chat-ai-dashboard
Next.js chat dashboard with glassmorphism cards, neon hover highlights, a Cmd+K palette, a hideable sidebar, an animated 3D skull hero, and voice recording with "live audio waveform simulation".
Worth taking: two small things. A keyboard jump-to (Cmd+K) is a fine affordance for a change list of twenty rows. The theme switch pattern (System, Light, Dark) is the right shape for the theme control.
Not worth copying: nearly all of it. Translucent cards and glow are decoration over content whose job is to read as a record. The "waveform simulation" is the specific anti-pattern for our voice layer: motion that is not tied to anything real. Fake signal in a trust interface is worse than no signal.

### CI and code-quality surfaces

**GitHub Actions job summaries**: https://blog.github.com/news-insights/product-news/supercharging-github-actions-with-job-summaries/
Markdown written by the job into a run-summary surface, added because "it can be difficult to aggregate and group lots of information" in logs, and annotations "are not suited for rich output, like test summaries".
Worth taking: the run page needs a purpose-built summary surface that is not the log. And the grouping discipline: aggregate first, detail behind a disclosure.
Not worth copying: free-form Markdown authored by the run. That lets the run write its own report card. Our summary must be rendered from typed records so that a field cannot be omitted by prose.

**GitHub Actions annotations and log view**: https://github.com/github/docs/blob/main/content/actions/reference/workflows-and-actions/workflow-commands.md
Error, warning and notice commands create annotations pinned to a file and line, surfaced beside the failing step.
Worth taking: the annotation as the unit of "here is exactly where it went wrong", and the marker sitting on the row rather than in a separate report.
Not worth copying: three severity levels (error, warning, notice). A gate has no "warning". Either a condition was evaluated and passed, evaluated and failed, or not evaluated. Adding a middle tier is how "six conditions passed" becomes "six conditions, one with a caveat".

**GitHub pull request review**: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/reviewing-proposed-changes-in-a-pull-request
Per-file review with a "Viewed" checkbox that collapses the file, and a progress bar in the header counting files viewed.
Worth taking: the progress-count idea, but pointed at the gate rather than the diff. "Conditions I have read" is a useful count for an unfamiliar reader.
Not worth copying: the Viewed checkbox itself. Collapsing a diff implies the reviewer has discharged it. On a record, a collapse is a hiding control, and hiding is the thing the page is arguing against.

**Buildkite build page**: https://buildkite.com/docs/pipelines/build-page
Sidebar of steps that can be ordered by state so that waiting or failed steps rise to the top, a step panel you can dock right, bottom or centre, a retry selector per step, and skipped steps that "show their reason without you needing to open a log".
Worth taking: three concrete patterns. (1) A step that did not run shows its reason inline, without a click. That is exactly our not-computed case. (2) Grouping by state to put attention-needing items first, which becomes our ordering rule for gate rows. (3) The condensed header from the 2025 redesign, which keeps build status visible regardless of layout, because the status is the thing people came for (https://buildkite.com/resources/changelog/290-the-next-phase-of-the-build-page-experience/).
Not worth copying: the whole page is a navigation problem solved with a sidebar plus resizable docked panels. That is correct for a forty-step pipeline and wrong for one night with eight changes. Navigation chrome is the tax you pay for depth; we want breadth at a glance.

**CircleCI workflows**: https://circleci.com/docs/guides/orchestrate/workflows/
Jobs as a fan-out and fan-in graph with real-time status, and rerun of only the failed jobs.
Worth taking: the fan-out mental model, one change many checks, and the vocabulary of rerun. It confirms that the checks are siblings of equal standing, which is why they belong in one table and not in a funnel.
Not worth copying: the graph. A pipeline graph is an orchestration view. The reader of our page does not care about execution order, only about what the fan-in concluded. Render the fan-in as a table.

**SonarQube quality gates**: https://docs.sonarsource.com/sonarqube-server/quality-standards-administration/managing-quality-gates/introduction-to-quality-gates
A gate is "a set of conditions" measured on new code or overall code; the status appears on the summary page and in pull-request decoration, and can fail CI.
Worth taking: the condition list as the unit of evidence, and the new-code/overall distinction, which for us is "conditions that apply to this change" versus conditions the repo carries generally.
Not worth copying: the single pass/fail badge in a header. SonarSource's own history is the argument: they removed the gate status from the header (commit e741016, SONAR-18383, "Remove QG status (Passed/Failed) from Header", https://github.com/SonarSource/sonarqube/commit/e741016a4278fb2816c1ea2f5722d7464ef3c482) and reworked how a failed condition is drawn in the PR summary (commit 60e3825, SONAR-21259, https://github.com/SonarSource/sonarqube/commit/60e3825ec46a7733403b25427e8a7043b8b2bc54). A mature product in this space moved away from the badge toward the condition list. We should start where they arrived.

**SonarQube AI Code Assurance**: https://docs.sonarsource.com/sonarqube-server/ai-capabilities/ai-code-assurance
A gate profile built for projects containing AI-generated code, with a default gate and published badges.
Worth taking: the idea that the gate has an identity and a version, and that identity belongs on the page. "Which policy judged this, and when was that policy last changed" is a fair question to ask of an unattended agent, and it is cheap to answer.
Not worth copying: badges. A badge is a link with a status baked into an image, and it invites the reader to trust the picture instead of the conditions.

### Mission control and observability

**Vercel deployments**: https://vercel.com/docs/deployments/managing-deployments and https://vercel.com/docs/deployments/overview
A table of deployments filterable by branch, status and environment, each with a status, and actions to promote or roll back.
Worth taking: the run history as a plain table of nights with a status column, and "promote" as the single meaningful action after the fact. The status words are short and human.
Not worth copying: the control surface. The deployment page offers dozens of actions because deployments are managed continuously. Our run is finished by morning, and the correct number of actions on the page is close to zero.

**Sentry issue detail**: https://docs.sentry.io/product/issues/issue-details/
Header with the facts (error message, how often seen, how many users affected), an event graph, a sidebar with first seen, last seen, linked issues, activity, and a main area showing one event in full with stack trace and breadcrumbs.
Worth taking: the split between a header that states facts and a body that shows one item in full. Also breadcrumbs as an ordered trace of what happened before the failure, which is the right shape for a change's timeline (reason written, gate run, revert).
Not worth copying: the three-column arrangement with a metadata sidebar. It is a lot of chrome per item, and the graph is trend-over-time, which answers a question about a series rather than about one night.

**Grafana**: https://grafana.com/docs/grafana/latest/dashboards/build-dashboards/best-practices/ and https://grafana.com/docs/grafana/latest/panels-visualizations/visualizations/stat/
Stat panels show a single current value with an optional sparkline and highlight values outside thresholds; the best-practice guidance is explicit that dashboards should be few and purposeful, built around a named method (USE, RED, four golden signals).
Worth taking: the stat panel's label, value, unit discipline, which keeps a numbers strip legible, and the discipline of naming what a dashboard is for before adding panels.
Not worth copying: threshold colouring of a value. Grafana colours a number when it crosses a threshold, which is right for a metric that varies. Our numbers do not vary. Colour must encode the state of the evidence, not the size of the number, or the reader learns to read green as "good night" and stops reading conditions.

**Linear**: https://megachangelog.com/changes/linear/collapsed-issue-history-and-improved-activity-feeds-3678ed3 and https://linear.app/changelog/2023-05-25-project-views
Activity feeds that group similar consecutive events and collapse older activity between comment threads, and project views built around a health property.
Worth taking: grouping consecutive similar events into one line with a count and an expander. Nine skipped candidates should be one row that says nine, not nine rows. Also Linear's small closed set of health words as a precedent for a closed set of result words.
Not worth copying: a feed. A feed is for a stream you check; this page is a fixed record you settle.

**Sigstore Rekor**: https://docs.sigstore.dev/logging/overview/
An immutable, tamper-resistant ledger: signed metadata recorded so others can query it for inclusion proof, integrity verification, and consistency auditing, with the log audited for staying append-only.
Worth taking: the vocabulary and the honesty. Rekor separates "the log stays append-only" (auditors) from "my identity is in the log" (verifiers), and says plainly what each check establishes. That separation is the model for our chain panel: the chain proves the record was not edited, and it does not prove the run was right.
Not worth copying: the search UI (https://github.com/sigstore/rekor-search-ui/), which is a box over entries and assumes the reader already knows what a log entry is. Our reader has fifteen seconds and no glossary.

### Voice and ambient

**orb-ui voice agent guide**: https://orb-ui.com/docs/guides/voice-agent-ui
A closed lifecycle (idle, connecting, listening, thinking, speaking, error) with, for each state, the question the interface should answer and a suggested treatment, plus an accessible label naming the state in words.
Worth taking: the closed state set, and the habit of writing down the question each state answers. Also the accessible label: the indicator must never be the only carrier of state.
Not worth copying: the listening and thinking states. Our voice is one-way narration of a finished record. There is nothing to listen to, so an orb that pulses like it is hearing you is a lie.

**Gleb Kuznetsov, "Listening, thinking, speaking"**: https://glebich.com/writing/designing-ai-assistant-states-listening-thinking-speaking
One shape carries identity and only its motion carries state; Rokid's ring "never spins at all", it ripples, and the outline stays put across states.
Worth taking: the constraint. One indicator, one place, motion only. That keeps the voice layer from becoming a second design system.
Not worth copying: the ambition of a brand mark. We need a progress rail and a sentence, not an identity object.

**seamui voice visualizer and INSAIM's voice-UI notes**: https://seamui.dev/docs/components/voice-visualizer and https://www.insaim.design/healthtech-blog/voice-interface-design-best-practices
"Designing for states, not screens": the interface must communicate system state in real time, and the presence indicator "never goes dead".
Worth taking: never leaving an ambiguous blank. If the page is silent, it says so.
Not worth copying: real-time audio reactivity. Our narration is a fixed recording of a fixed record, so the indicator must track sentence position, not amplitude.

---

## Part 2. The specification

### 2.1 What this page is, in one paragraph

One page per night. It answers one question, "should I trust last night", and then hands over the receipt for that answer. It is generated from the files the run already writes, served as static files, and it recomputes the attestation chain in the reader's browser so the reader can watch the check happen. It is not a chat, has no input for the agent, and does not stream anything.

Two rules govern every decision below.

Rule 1: the page's unit is the night, not the message. Everything on it is a claim about the whole run, or a piece of evidence for one claim.
Rule 2: a discarded change is the system working. It must be as prominent, as legible, and as evidenced as a kept one. If the page only makes approvals feel solid, the user learns to read rejections as failure and will eventually ask the agent to stop rejecting things.

### 2.2 The fifteen seconds, named

The user's real question decomposes into three, in this order:

1. Did anything land in my repo that I would not have wanted? (outcome)
2. Did the thing that decides this actually run, and did it run on everything? (coverage of the gate)
3. Is what I am looking at the record, or a story about the record? (integrity)

The page must answer 1, 2 and 3 in that order, in that visual order, and it must never let an answer to 1 imply an answer to 2 or 3. The commonest failure in this genre is a green summary that quietly stands in for all three.

### 2.3 Information hierarchy

Visible at 1280 by 800 with no scrolling:

- The verdict sentence: one line of plain English about the night, with a second line of counts.
- Three numbers: kept, discarded, not proven. Equal size, equal weight, left to right in that order.
- The chain chip: verified or broken, with record count.
- Seven rows of the change list, each with a status glyph, a title, a one line reason, and a record number.
- The top of the selected change's card: its title, verdict line, and gate count.

One click away:

- The full gate table, one row per condition, with the command and the evidence for each.
- The diff, unified by default, with a side-by-side toggle.
- The full written reason, with the timestamps of when it was written and when the change was reverted.
- The attestation panel for that record: the three plain sentences, the record's hash, the root hash.
- The raw record, as JSON, in a `<pre>`.
- The commit or branch the run touched, and the previous night's run.

Deliberately absent, with reasons, in section 2.10.

### 2.4 Layout

Laptop width means 1280 by 800, holding down to 1024 by 768. Below 960 the layout goes to one column.

Page frame. Single column of content, max width 1120px, centred, 24px gutters under 1180px. One background surface. Regions are separated by 1px rules only. No cards, no shadows, no rounded panels. A record should not look like a set of widgets; rules read as a document, and a document is what this is.

Header band, roughly 150px tall, three lines.

- Line 1, 13px mono in the muted ink, left: `acme/web · night of Thu 18 Dec · 01:00 to 05:12 IST`. Right: the chain chip.
- Line 2, 28px, weight 600, max two lines, 1.25 line height: the verdict sentence.
- Line 3, 12px, muted: `run 4f9a1c02 · agent 0.9.3 · base a91f3c2 · 47 records · 4h 12m`. The base commit is a link out to the commit.

Numbers strip, 72px tall, three equal columns divided by 1px vertical rules. Each column has a 12px label, a 19px tabular value, and a 12px sublabel. Labels: `Kept`, `Discarded`, `Not proven`. Sublabels: `of 6 attempted`, `each with a written reason`, `1 condition could not be computed`. The third column never turns green when it is zero. Zero is stated in neutral ink, because "nothing was unproven" is a fact, not a reward.

Change list and detail, side by side, in that order, filling the rest of the viewport. List column 420px fixed at 1280, 380px at 1024. Detail column fluid, `position: sticky` at 16px from the top, with its own scroll. The list and the detail scroll independently, which is what makes the master-detail pattern work without a navigation chrome.

Change row, 64px minimum, a four column grid inside: 20px status glyph, then title and reason, then a 120px column for `3 files · +4 −19`, then a 56px right aligned record number. The title is 15px weight 600. The reason is 13px, one line, clamped with an ellipsis, full text in the detail. The selected row gets a 2px left border in ink (not a blue accent) and a one step surface shift. Hover is a surface shift only. Keyboard: up and down arrows or j and k move selection, Enter moves focus into the detail, Escape returns.

Detail region, top to bottom: the change card, then the gate table, then the diff, then the attestation panel for that record, then the raw record disclosure. That order is deliberate: the verdict, the evidence for the verdict, the artefact the verdict is about, the proof that the verdict was not edited. Diff after gate, because the gate is why the reader should look at the diff at all.

Diff region: its own scroll, max height 320px, sticky file header inside it, 12px mono, unified by default. Added and removed lines are tinted at 8% alpha in a 4px gutter bar only, never behind the text. Syntax colouring is limited to comments and strings at low saturation. Heavy highlighting makes a diff look reviewed and approved, which is a judgement the page must not make for the reader.

Below 960px: one column. The list comes first, and selecting a row expands that change inline beneath it as an accordion, one open at a time, with the same regions in the same order. The numbers strip goes to three stacked rows of label and value.

Footer, one 12px muted line: `Generated from the run's own files at base a91f3c2. Nothing on this page was fetched when it loaded.` That sentence is a load bearing trust claim, not a credit line, and it belongs on the page rather than in a doc.

### 2.5 How one change is presented

One card component for both outcomes. The layout, the type scale, the row height and the position of the verdict line are identical for a kept change and a discarded one. Only the words and the glyph change. If the discarded card looks different, the reader learns that rejections are a different kind of thing.

The card, in order: title line, meta line, verdict line, the reason, the state line, then the disclosures.

**Accepted change, full copy.**

> **Kept: reuse the shared backoff helper in `src/util/retry.ts`**
> 1 file changed · +9 −38 · record 12 of 47
>
> **Kept.** 6 of 6 gate conditions passed. Tests: 415 of 415 passed.
>
> **Why.** `src/util/retry.ts` carried its own copy of the backoff loop. The repo already has `withBackoff` in `src/lib/backoff.ts`, used at four other call sites. I replaced the local loop with the shared helper. The exported signature of `retry()` is unchanged, so no callers needed edits.
>
> Written 03:07:41. Change applied 03:07:58. Kept in the working tree at `nightshift/2026-12-18`.
>
> [ Gate: 6 conditions ] [ Diff: 1 file ] [ Record 12 ] [ Raw record ]

**Rejected change, full copy.**

> **Discarded: remove the timeout argument from `src/api/client.ts`**
> 3 files changed · +4 −19 · record 31 of 47
>
> **Discarded.** 5 of 6 gate conditions passed, 1 failed. Tests: 3 of 415 failed.
>
> **Why.** The change removed the `timeout` option from `request()`. Three tests assert that a request is aborted after five seconds. The argument was threaded through `fetchJson` and `getUser`, so removing it changed behaviour at three call sites rather than one. I did not keep it.
>
> Written 03:41:02. Working tree restored to base a91f3c2 at 03:42:19. Nothing from this change remains in the repo.
>
> [ Gate: 6 conditions, 1 failed ] [ Diff: 3 files ] [ Record 31 ] [ Raw record ]

Four copy rules that make the pair work.

1. The verdict line always states the ratio with its denominator, and never a bare count. "3 of 415" answers the question "out of what" before it is asked. "3 failed" invites it.
2. The reason is quoted from the record, first person, and timestamped before the action. The two timestamps are shown in the order they happened, because a reason written before a revert is evidence and a reason written after it is a story. This one line is the cheapest available defence against post-hoc narration.
3. The discarded card states what the repo looks like now. "Nothing from this change remains" is the sentence the user actually wants after a rejection, and it is a checkable fact, not reassurance.
4. The word is "Discarded", not "Rejected", "Failed" or "Blocked". Discarded describes what happened to the change. Failed describes the night, and the night did not fail. Blocked implies something is waiting on the user, and nothing is.

**When the reason is thin.** Some reasons will be one clause: "three tests failed, all in the file this change edited." Do not pad it and do not hide it. Show it at the same size and add a second line naming what the record does contain: `The record for this decision holds the gate output, not the agent's reasoning. Reasoning was not recorded for this change.` Honest gaps read as integrity; a padded reason reads as generated text.

**When there is nothing to do.** A night with no changes is a valid outcome and must not look broken. Header verdict: `Nothing needed changing. Four candidates were found and all four were judged unsafe to touch.` Numbers strip: `0 kept`, `0 discarded`, `0 not proven`, plus one row in the list per candidate with the status glyph for "examined, not attempted" and its reason. The empty night is where a lesser page shows an empty state illustration. Do not.

**When the run did not finish.** Header verdict: `The run stopped at 04:52. 33 records verify. Three candidates were never examined.` The numbers strip's third column reads `3 unexamined` and is the only column with a non neutral glyph. Unfinished is not the same as failed, and the page must not round it to either.

### 2.6 The gate, as evidence rather than decoration

Six conditions. They render as a table, never as a row of badges, and there is no aggregate badge anywhere on the page.

Table columns: Condition (200px), Checked with (1fr, mono), Result (96px, mono, uppercase), Evidence (1fr).

The six rows, with real copy:

| Condition | Checked with | Result | Evidence |
|---|---|---|---|
| Type check | `tsc --noEmit -p packages/core` | PASS | 0 errors in 1m 12s |
| Lint, changed lines only | `eslint --stdin --stdin-filename` over 3 hunks | PASS | 0 new warnings |
| No new dependencies | diff of `package-lock.json` | PASS | lockfile byte identical |
| Test suite | `pnpm test --reporter=json` | FAIL | 3 of 415 failed, all in `retry.test.ts` |
| Coverage on changed lines | `c8` report compared to the 30 day baseline | NOT COMPUTED | no baseline exists for this package |
| Public API unchanged | symbol diff against base `a91f3c2` | PASS | no export removed or narrowed |

Summary line directly above the table, always the same shape: `6 conditions. 4 passed, 1 failed, 1 not computed.` That sentence is the only aggregate the page has, and it is a sentence, not a graphic, because a graphic loses the third number.

Eight rules that turn the table into evidence.

1. Every row names the command or the method. A condition name is a claim; the command is the receipt. A reader who does not trust the page can copy the command and run it.
2. Every passing row carries a number, not a tick. "0 errors in 1m 12s" says the check did something. A bare checkmark says the check agreed.
3. The result vocabulary is closed and has exactly four values: `PASS`, `FAIL`, `NOT COMPUTED`, `SKIPPED`. No warnings, no "ok", no "partial". A condition that was not applied to this change is `SKIPPED` and must carry its reason.
4. Ordering is by how much is hidden from the reader: `NOT COMPUTED` first, then `FAIL`, then `SKIPPED`, then `PASS`. Buildkite orders steps by state for the same reason. On a clean night the passes therefore sit at the bottom, which is correct: the first row a reader sees should be the one most likely to be misread as fine.
5. A passing row gets a 2px green left border and the word `PASS`. Its background stays neutral. Six green fills read as decoration; six neutral rows with six words read as a checklist.
6. The evidence cell never contains a link as its only content. Links go after the fact, as a second line: `3 of 415 failed, all in retry.test.ts` then `Open the failing output`.
7. Failures open in place. The failing row expands to show at most twenty lines around the first failure, mono, with the assertion line marked. Not the whole log.
8. `SKIPPED` and `NOT COMPUTED` are different rows with different words, and the difference is stated once in a footnote: skipped means the condition does not apply to this change; not computed means it applies and could not be evaluated.

**The not-computed case, which matters more than the green one.**

A condition that could not be computed is the most dangerous row on the page, because it looks like a pass to anyone skimming and it is not one. So it gets more treatment than a failure, not less.

- The row is never greyed out. Grey is the visual language of disabled, and a hole is not disabled.
- Left border 2px, amber, plus a 45 degree hatch pattern at 12% in the border strip only. The hatch is the one texture on the page, and it exists so the row is identifiable without relying on colour.
- The result word is `NOT COMPUTED`, in the same uppercase mono as the others, in amber. Same size. It is a peer of `PASS`, not a footnote.
- The evidence cell states what was missing, in the reader's terms, and what would have made it computable: `No coverage baseline exists for packages/core, so there is nothing to compare against. This condition would have been computable if the package had a stored baseline.`
- The row propagates upward, and this is the part most implementations skip. The change's verdict line becomes `Kept. 4 of 6 gate conditions passed, 1 failed, 1 could not be computed.` The card gets a single line above the table: `This change is in the working tree, but one condition was never evaluated. Treat it as unproven on coverage.` The numbers strip's third column counts it. The header verdict sentence changes from `Four changes kept` to `Four changes kept, one of them unproven on a condition that could not be computed.`
- The run level rule: if any condition anywhere in the night was not computed, the page may never state a fully positive verdict. The verdict sentence has to carry the hole. A page that says "all good" while a condition was skipped is the exact failure this product exists to prevent.

**What the gate table must not do.** It must not score. No percentages, no "5 of 6 checks green" as a progress bar, no per-condition weights, no letter grade. A score compresses six facts into one, and the one fact the reader needs is the one that would be lost.

### 2.7 The attestation chain, on screen, in a few seconds

Three surfaces, in three places, each doing one job.

The chip, in the header, top right. 28px tall, mono 12px, a small linked-nodes glyph then text. Two states and no others.

- `Chain verified · 47 records` with a green glyph and ink text.
- `Chain broken at record 31` with a red glyph and red text. Only these six words, no adjective.

The chip is the result of a check the page performs at load, in the browser, on the data it already has. It recomputes each record's hash from the record body and compares it to the `prev` field of the next record. No network, no backend, no build step trust. Because the page does the arithmetic in front of the reader, "verified" is not a claim the page makes about itself; it is a result the page displays after running.

The spine, down the left edge of the change list. A 1px vertical line running the full height of the list, with a 5px node at each row, aligned with the record number column. Solid line, filled node for a record that verifies. Hollow node and a dashed segment from the break onward for records after a break. This makes the chain a thing you can see while scrolling, in about one second, with no diagram and no legend. It also makes a break visible as a physical gap in a line, which is the clearest possible encoding.

The panel, one click, three sentences, plain language, then two hashes.

> **This page checked the chain itself.**
> It recomputed the fingerprint of all 47 records from their contents. All 47 match the fingerprint the next record expects. The last record, 47, was written at 05:12:03 and points back to record 46.
>
> **What that proves.** The record was not edited after the run. Record 31 (the discard of `src/api/client.ts`) was written at 03:41 and chained to record 30. Changing a single character in it would break every link after it, and this page would have shown you where.
>
> **What that does not prove.** That the run was right. The chain protects the record, not the judgement. To check the judgement, read the gate conditions below.
>
> Root fingerprint `b41d 7f0e 22a9 …` (full, mono, selectable). Compare it with `runs/2026-12-18/root.txt` in the repo. If those differ, this page is not the page that was committed.

That last paragraph is not optional. A page that recomputes a chain from data it also displays can be edited together with its data. Saying so, and pointing at an anchor outside the page, is what keeps the check from being theatre. It also does the thing Rekor does well: it separates what the proof establishes from what it does not.

**Broken state copy**, which is the state that decides whether the whole design works:

> **The chain broke at record 31.**
> Records 1 to 30 verify. Record 31's `reason` field no longer matches the fingerprint stored in record 32, so either 31 was edited after the run, or record 32 was. This page cannot tell which. The 16 records after the break cannot be trusted, and are marked unverified.
> Do not act on anything below record 31 until the run is reproduced.

Everything downstream of the break is dimmed to 60% and stamped `unverified` in the row. The verdict sentence at the top becomes `This record does not verify. Do not trust it until the break is explained.` The numbers strip keeps its numbers but they lose their sublabels and gain one shared caption: `these counts describe a record that does not verify`. Numbers without their record are worse than no numbers, so they are kept but demoted, not deleted. Deleting them would be tidier and less honest.

### 2.8 The voice layer

The voice is not a control surface. It is the fifteen second version of the page, spoken, and the page is the receipt for what was said. Three rules keep it from becoming a gimmick.

1. The page never moves to a place the sentence is not about. No auto scroll to a change the narration skipped.
2. The page never highlights anything the sentence is not saying. One highlight at a time, and it is the sentence's subject.
3. Narration stops at a break. If the chain does not verify, speech ends at the break and does not narrate the rest, because narrating past a break is the same lie as a green badge over a hole.

States, and what the page does in each. Closed set of four; there is no listening state, because nothing is listening.

- Idle. No narration, no indicator. The page is complete on its own. This is the default state for a judge opening the file.
- Speaking. A 3px progress rail under the header band advances by sentence, not by seconds, so it is monotone with the content. The sentence being spoken gets a 2px underline in ink, and the region it belongs to gets a 1px ink outline. When a number is spoken, the matching tile pulses once for 300ms and stops. The change row being described gets the same selection treatment as a click, so the reader's eye and ear are in the same place.
- Paused. The rail holds, the underline holds, the pulse stops. The state is named in text next to the control: `Paused`.
- Ended. The rail completes and stays complete, and the underline clears. The page looks exactly like the idle state except the rail is full, which is a true statement about what has happened.

Controls, in the header's third line, right side: a play or pause button, a stop button, and a `Transcript` toggle. Speech does not start on load. A dashboard that begins talking at someone uninvited is a toy, and browsers block it anyway. Every word spoken is on screen in the same order, so the transcript toggle reveals nothing new; it exists so the two channels can be compared, which is the point.

The script, for a clean night, about fifteen seconds at a normal pace:

> Six changes attempted. Four kept, two discarded, each with a written reason. All six gate runs are recorded, and every condition that could be computed was computed. The chain verifies: forty-seven records, no breaks.

Then, per change, in list order, one line each, first person from the record: `Kept the retry helper reuse, six of six conditions. Discarded the timeout removal, three of four hundred and fifteen tests failed.`

The script for a night with a hole:

> Six changes attempted. Four kept, one of them unproven: the coverage condition could not be computed, so nothing proves that change is covered. The chain verifies, forty-seven records.

Numbers are spoken as ratios when the ratio matters and as plain numbers when it does not. "Three of four hundred and fifteen" is deliberate: it is the number the page is built to make audible.

Accessibility. The indicator carries a text label with the state, so the rail is never the only signal. `prefers-reduced-motion` replaces the pulse with a static outline and keeps the rail, because the rail carries information and the pulse does not.

### 2.9 Colour and typography, as constraints

Colour has exactly one job: mark the state of evidence. It is not used for hierarchy, emphasis, brand, or mood.

Two hues are reserved, and nothing else on the page may use them.

- Green is used for exactly two things: a gate condition that passed, and a chain that verified. Never a "kept" badge, never a number, never a button, never a link.
- Red is used for exactly two things: a gate condition that failed, and a chain that is broken. Never for a discarded change.

That second rule is the most important decision in this document. Colouring a rejection red tells the user the night went wrong when the night went right, and it teaches them to want fewer rejections. A discarded change is the gate doing its job, and the page must not paint it as damage. Kept and discarded are distinguished by glyph and word, in neutral ink: kept is a filled circle, discarded is a hollow circle with a diagonal. Same size, same weight, same position.

One third colour, amber, for `NOT COMPUTED` and nothing else. It never means "warning" and it never means "caution"; it means "there is a hole here".

Everything else is a single neutral scale of four steps: ink, ink-muted, rule, surface, plus one raised surface for selection. At most two hues plus amber are visible at any time.

Contrast and non-colour carriers: body text at 4.5:1 or better in both themes. The result word, the glyph and the row position each carry the state independently, so a reader with no colour perception loses nothing.

Dark and light, both, because both are real. The page is opened at 6am in a kitchen and at 11pm next to a terminal, and neither is the canonical viewing condition. The default follows `prefers-color-scheme`; a two state toggle sits in the header's third line and the choice is stored locally. Dark is not an inversion: surfaces are near black (`#0f1115`, raised `#16191f`), not pure black, and the neutral scale is re-derived rather than flipped. Green, red and amber are tuned separately per theme, because a light-mode red on a dark surface fails contrast and a dark-mode green on white goes chalky. Both themes must pass the same contrast checks before either ships.

Typography has two roles and no more: UI text in one sans, machine text in one mono. No display face, no third family, no icon font.

- Machine strings are always mono: paths, commands, hashes, record numbers, diff content, counts of things. They never wrap mid token. Paths truncate from the left (`…/util/retry.ts`) and hashes truncate from the right, because the discriminating end differs.
- Numerals are tabular everywhere, so the numbers strip does not shift between nights when a count changes width.
- Scale: 12, 13, 15, 19, 28. The largest type on the page is the verdict sentence at 28. There are no 40px hero numbers; the numbers are evidence, and a dashboard flex is not evidence.
- Weight carries hierarchy. 600 for the verdict sentence and change titles, 500 for the result words, 400 for everything else. Colour never carries hierarchy.
- Prose is capped at 72 characters per line. Reasons are written to be read as prose, and they should look like prose.
- Uppercase is allowed in exactly one place: the four result words, in mono, so they read as machine output rather than as labels shouting.

### 2.10 What to leave out

Six things a lesser version of this page would have, and why each one is wrong here.

**The agent's chat log or reasoning transcript.** A transcript invites the reader to audit the agent's thinking, which they cannot do in fifteen seconds and should not have to. The written reason is the audit trail, and it is bounded on purpose. If someone wants the log, it is a link to the file in the repo, on the record, one click, and it is not a panel on this page. A transcript panel also turns a record into a conversation, and the moment the page has a transcript, someone adds a reply box.

**A confidence score or trust score.** A number the agent computed about itself is not evidence, and it will be read as evidence. Worse, it invites the reader to set a threshold and stop looking, which is precisely the behaviour this page exists to prevent. Every real decision here is a condition with a command behind it; a score would replace six receipts with one opinion.

**Activity charts over time: commits per hour, tokens spent, sparklines.** The reader is asking one question about one night. A sparkline answers a question nobody asked and gives the page the feel of monitoring software, which implies something is ongoing and needs watching. It is not. History belongs in a table of nights, one row each, which is a separate page and a separate job.

**An approve or reject button.** The run is over. The tree is either reverted or kept, and the record is sealed. A button implies pending work and manufactures an obligation. If the reader can act, the action is "open a pull request", which is a link to a URL that already exists. A control on a finished record also creates the impression that the record changes when the button is pressed, which would be false.

**A "ask about this run" text box.** That is the chatbot theme the brief rules out, and it converts a deterministic, hash chained record into a conversational one. The moment a model answers questions about the record, the answer is not the record.

**A live progress view of the run.** By morning the run is finished. A progress bar for a completed run is a lie about state, and a live log view invites the reader to watch a process that is not running. If someone wants to watch, that is a different page for a different hour, and it should not share a layout with the record.

One smaller omission worth naming: no filters above the fold. Six to twenty changes do not need a filter, and a filter bar in the first screenful costs the reader a decision before they have an answer.

### 2.11 Static hosting and the data contract

The page must work as a committed snapshot opened by a judge with no setup, which constrains the implementation more than any visual choice.

One HTML file, one CSS file, one JS file, no build step, no framework, no external fonts, no CDN, no analytics. It must render correctly from `file://`, from a GitHub Pages path, and from a subdirectory, which means no absolute paths and no module imports from a path that only exists on a server.

The run's data is inlined into the HTML at generation time, inside a `<script type="application/json">` block, rather than fetched. Fetching sibling JSON fails under `file://` in Chrome, and a page that needs a local server is a page a judge will not open. Inlining also means the chain verification runs on exactly the bytes the page displays, which is what makes the on screen check meaningful.

The generator reads three files the run already writes:

- `runs/<date>/run.json`: repo, base commit, start and end time, agent version, counts, the verdict sentence, and the policy identity (which gate profile, and its version).
- `runs/<date>/changes/<id>.json`: one per change. Title, kind, files, added and removed counts, the gate array (each condition with its name, the command or method, the result word, the evidence string, and for failures a short output excerpt), the verdict, the reason text with its timestamp, the action with its timestamp, and the record number.
- `runs/<date>/chain.json`: the ordered records, each with its body, its hash, and its `prev`.

The page recomputes hashes rather than trusting the stored ones, and it does so with the same digest the run used, in about a millisecond per record at this size. If the recomputed digest of record N does not equal the stored `prev` of record N+1, the chip goes broken and the spine goes dashed at that point.

Two generator rules, because a generated page is only as honest as its generator. The generator must fail loudly rather than render a default: a missing gate array, a condition with no evidence string, a reason with no timestamp, or a change with no record number stops the build with the file and field named. And the generator must not compute any judgement of its own. It renders the verdict the record states. If the record says kept and a condition says failed, the page shows both and shows them adjacent, which is the correct output: a contradiction in the record is a finding, not something to resolve in the template.
