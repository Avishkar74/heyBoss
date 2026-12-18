# Rules for working in this repository

## Tool invocation

Tirion and Omega must always be run in the user's terminal tab through run_in_terminal. Never run tirion or omega from the Bash tool. The Bash tool does not inherit the shell environment or the Tirion provider profile, so anything launched there silently falls back to a different provider or fails with "not configured". This has already cost us a night of building on the wrong model. If a command needs Tirion or Omega, use the terminal. If you are unsure which shell a command needs, use the terminal.

After any Tirion or Omega call, quote the provider and model line from the output in your own message, so the provider is visible rather than assumed.
