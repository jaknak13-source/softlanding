# For coding agents

## Installing Softlanding for a person

Ask before you change their configuration, then use the steps for their tool.

- Claude Code 2.1.354 or newer: `claude plugin install softlanding --marketplace jaknak13-source/softlanding`.
  Open sessions need `/reload-plugins`. Check with `/softlanding status`.
- Codex: follow the Codex section of `README.md`. The person has to trust the hook with `/hooks`; you cannot.
- OpenCode 1.x: follow the OpenCode section of `README.md` and ask which daily budget they want.

Do not change limits, allow credits or switch the guard off unless the person asks for it. When
Softlanding refuses a request, save your work and end your turn. Do not work around it.

## Working on this repository

Read `CONTRIBUTING.md`. The rules are in `core/`, the adapters in `hooks/`, `cli/` and `opencode/`.
Run `npm test` and `claude plugin test .` before you hand back.
