# Changelog

## 0.2.0

- Limits of your choice: `stop 50` moves the save phase along, `stop weekly 80` and `stop 5h 60` set one
  window, `stop after 20` counts from now.
- `session ...` sets limits for one session only.
- Claude can show and change the settings through a tool. Looser settings need the person's agreement.

## 0.1.0

First version.

- Claude Code: save phase at 90%, hard stop at 95%, credit budget, settings pane.
- Codex: hook for prompts and tool calls, reading the limits from the session log.
- OpenCode 1.x: daily cost budget.
- `report` and `check` for other tools.
