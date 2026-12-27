# For coding agents

## Installing Softlanding for a person

Ask before you change their configuration, then use the steps for their tool.

- Claude Code 2.1.354 or newer: `claude plugin install softlanding --marketplace jaknak13-source/softlanding`.
  Open sessions need `/reload-plugins`. Check with `/softlanding status`.
- Codex: follow the Codex section of `README.md`. The person has to trust the hook with `/hooks`; you cannot.
- OpenCode 1.x: follow the OpenCode section of `README.md` and ask which daily budget they want.

## Changing limits for a person

In Claude Code use the tool `mcp__softlanding__limits` with one command, such as `status`, `stop 50`,
`stop weekly 80`, `stop after 20` or `session stop 60`. Looser settings ask the person first. In other
tools run `node ~/.softlanding-src/cli/softlanding.js` with the same words, except `session`; it does not
ask, so ask yourself before you loosen anything.

Do not change limits, allow credits or switch the guard off unless the person asks for it. When
Softlanding refuses a request, save your work and end your turn. Do not work around it.

## Working on this repository

Read `CONTRIBUTING.md`. The rules are in `core/`, the adapters in `hooks/`, `cli/` and `opencode/`.
Run `npm test` and `claude plugin test .` before you hand back.
