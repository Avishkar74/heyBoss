Retry of prompt 60 (read ops/prompts/60-telegram-only.md; do exactly that). State now: the previous attempt was interrupted part-way, so ops/report/morning.mjs, ops/report/adapters/telegram.mjs and ops/test/telegram-plaintext.test.mjs may already contain part of the work; check each and complete rather than duplicate.

Deleting ops/report/adapters/slack.mjs, ops/report/adapters/discord.mjs and the Slack/Discord tests in ops/test/delivery.test.mjs is explicitly authorised by the user: those files are untracked leftovers of a scope mistake, and copies are already in .nightshift/backup-prompt60. Delete them; do not restore them, do not stop to ask. Do not touch ops/nightshift.report.json (the Telegram chat id is already set there) or the read sources.

Finish with `node --check` on every file you touched. Do not run the suite. Report what you assumed.
