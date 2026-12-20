# Feedback draft: Tirion and Omega

Draft, written from what happened building Nightshift. Specific on purpose; nothing here is praise we cannot point at.

## Tirion

**What worked**
- Wrote every source file of a ~11k-line harness from numbered prompts, with a Completed line (model, tokens, cost, session id) that let us record which model produced what.
- It reran changed test files outside its sandbox with approval when the sandbox blocked them, and said so rather than claiming green.
- It reports surprises in its own summary (for example a similar fault outside the requested list that it left alone). That is the behaviour a gate-based workflow needs.
- `--build-provider-profile claude-plan` made the Claude plan usable with no key.

**What broke or surprised us**
- **The model was not always the one we asked for.** Builds configured for `claude-sonnet-5-5` ran 8 times on Sonnet and 10 times on `claude-haiku-5-5` in one six-hour night, set through environment variables. A single flag-based run was Sonnet. Cause not established; we cannot say whether the variable is sometimes ignored. Wanted: the chosen model recorded in the machine-readable result, and an error when it differs from the one requested.
- **Environment API key precedence.** A stale `ANTHROPIC_API_KEY` in a long-lived shell silently switched the provider from the plan to a metered key; `claude auth status` read `api_key` and Tirion failed with "isn't signed in" intermittently. Wanted: a startup line naming the provider and auth source, loud when it is a key.
- **Our test-environment scrub hid Tirion's own configuration** from the child it launched, so a build from a stripped shell failed with "not configured". Correct from a security view, but the message does not say what is missing.
- **Shell differences.** The same command run from an automation shell versus the terminal tab used different providers, with no error. A `tirion whoami` that prints provider, model and config dir would have saved a night.
- Sandbox refuses temp-folder hard links and symlinks, so the full suite cannot run inside it. We rely on CI for the full verdict.
- An unrequested addition appeared in a build (a whole extra section in a doc). Scope checks caught the file, not the content; it is the reason a real analysis matters.

**What is missing**
- A machine-readable result (JSON) of a build: model, files changed, exit state, tests run, which were blocked.
- Isolation of the build step from the credential store (we could not achieve it; the build shares the operator's config).
- A `--max-model-downgrade fail` style option.

## Omega

**What worked**
- Governed agents with persistent society-scoped memory did real work across runs: triage skipped a candidate in every cycle of a compressed run because memory recorded that proposal as rejected.
- `omega chat --backend claude-code` borrows the local Claude login and stores no token of its own, which is the right security shape for a hackathon-scale tool.
- In our 20-case comparison, the model-assisted agents were right on 20 of 20 versus 9 of 20 for deterministic rules (our own cases, small, single run each).

**What broke or surprised us**
- `omega agents run` does not accept the `claude-code` backend, so we spawn `omega chat` per question. It is slow (seconds per call) and the turn is not saved to project memory (`memoryWarning: not saved to project memory`); we record judgements ourselves.
- `omega doctor` and `omega auth status` report no provider and 35 unconfigured vendors even when the `claude-code` backend works, which led an earlier check to conclude Omega had nothing to reason with. Wanted: the doctor should report the configured backend and whether it answers.
- The sandbox cannot enforce network "none" on Windows; agents are governed, not network-isolated.
- An answer depends on which shell's Claude login is held, with no message saying so.

**What is missing**
- Memory persistence for `omega chat` turns.
- A documented list of which backends each command supports.
- Windows network isolation.

## What we would tell a new user

Check `claude auth status` in the same tab you launch from, quote the provider and model line after every call, and keep a gate that is not the agent.
