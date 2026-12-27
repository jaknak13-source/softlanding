# Softlanding: stop Claude Code before the usage limit

Your coding agents save their work before the 5-hour or weekly limit, then stop. Nothing runs on into
paid usage credits unless you allow it, up to an amount you set.

![Below 90% work as usual, at 90% every session saves its work, at 95% every further request is refused](docs/how-it-works.svg)

**Why?** You start a few agents and walk away. Without a guard, they either break off in the middle of an
edit when the limit is reached, or go on and spend usage credits while you are gone. Softlanding gives
them time to write down where they are, then stops all of them.

- **Saves first.** Each session finishes its current edit and writes a handoff to continue from.
- **Stops everything.** Main conversations, subagents, loops, background wakeups and compaction.
- **Your limits.** Stop at 50%, at 80% of the week, or after using 20% more. For all sessions or only one.
- **Your budget.** No credits by default, or for example 10 and not more.
- **Just say it.** "Stop this session at 60%" is enough; Claude sets it up.
- **All sessions together.** One busy session warns the others.
- **Private.** No account login is read, no telemetry is sent, no background service runs.

| Works with | |
| --- | --- |
| Claude Code, terminal and desktop app | full guard |
| Codex command line | stops at the limit, [with these differences](#codex) |
| OpenCode 1.x | daily budget in US dollars, [see below](#opencode) |
| Your own scripts | [`report` and `check`](#other-tools-and-scripts) |

## Install in Claude Code

Needs Claude Code 2.1.354 or newer.

```
/plugin install softlanding --marketplace jaknak13-source/softlanding
```

Or from a shell, which also covers the desktop app on the same computer:

```bash
claude plugin install softlanding --marketplace jaknak13-source/softlanding
```

Sessions that were already open need `/reload-plugins` or a restart. It is on after the install, and
you don't have to set anything. To see it work without using up your limit, type
`/softlanding simulate 91`, send a prompt, then `/softlanding simulate off`.

You can also ask your agent: *"Install the Claude Code plugin softlanding from
github.com/jaknak13-source/softlanding and show me its status."*

This row above the prompt shows that it runs. The × hides it, and it comes back when the guard acts:

```
● Softlanding · 5-hour 91% · weekly 34% · saving work      [Continue] [Turn off] ×
```

## What happens

| Usage | What Softlanding does |
| --- | --- |
| below 90% | Nothing. A row above the prompt shows the numbers. |
| 90% | Every running session and subagent is told once to finish its current edit and write a handoff. New subagents, workflows and wakeups are refused. After its handoff the session stops, and the handoff is also saved to `~/.softlanding/saved/`. A session that ignores the note is stopped after 15 requests, without a handoff file; its conversation is still there. |
| 95% | Hard stop. Every further model request is refused before it is sent: main conversation, subagents, loops, background wakeups, compaction. |
| reset | Sessions can go on. With `resume on` the open ones continue by themselves from their handoff. |

Sessions are never closed and no process is killed in Claude Code. Commands that are already running
finish, because they cost no tokens.

## Settings

Type `/softlanding` for the settings pane, or use words. They apply to every session on the computer.

| Command | Effect |
| --- | --- |
| `/softlanding off` / `on` | switches the guard |
| `/softlanding save 85` | when to save |
| `/softlanding stop 50` | when to stop; the save phase moves along and starts at 45% |
| `/softlanding stop weekly 80` / `stop 5h 60` | a limit of its own for one window, `off` removes it |
| `/softlanding stop after 20` | stops once 20% more of the plan is used, until the reset; `off` removes it |
| `/softlanding session stop 60` | any of these for this session only; `session off` ends it |
| `/softlanding credits 10` | allows 10 more in usage credits after the limit, then stops |
| `/softlanding credits +5` | raises the budget, what is used still counts |
| `/softlanding credits off` | no credits (default) |
| `/softlanding resume on` | goes on by itself after the reset |
| `/softlanding continue` | this session skips the save phase and runs until the hard stop |
| `/softlanding recheck` | lets one request through to read the limits again, for example after an early reset |
| `/softlanding simulate 96` / `simulate off` | this session acts as if 96% were used |
| `/softlanding status` | the numbers and settings in one line |
| `/softlanding hide` / `show` | the row; it returns by itself when the guard acts |

The save and stop percentages apply to the credit amount too: with `credits 10`, work is saved at 9
and stopped at 9.50. When the budget is used up, the plan limits apply again. A budget lets sessions
pass the general stop, but not a limit set with `stop weekly`, `stop 5h` or `stop after`.

Outside Claude Code, `softlanding` stands for `node ~/.softlanding-src/cli/softlanding.js`. There
`continue` lifts the save phase for all sessions until the next reset, at most a day, and `continue off` brings it back.
`recheck`, `simulate` and `session` exist only in Claude Code.

### Let Claude set it up

Claude can read and change these settings itself, so you can just ask: *"Stop this session at 60%"*, *"Save
some of my week: stop everything at 80% weekly"* or *"Use at most 20% more today"*.

Stricter settings apply at once. Anything looser, such as a higher stop, credits or switching the guard
off, asks you first, even in modes that skip permission questions. Without anyone to answer, as in
`claude -p`, it is refused. This protects against mistakes and against instructions hidden in a file, but
a program running under your account can still edit `~/.softlanding` directly.

A session limit you type or agree to counts even above the general one. One that Claude sets alone can only
make its session stop earlier.

Percentages are always of your whole plan. Claude Code does not report how much of it one session used.

## Common questions

**How do I stop Claude Code from using usage credits?** Install Softlanding and leave credits off, which is
the default. For a full guarantee also turn usage credits off in your Claude account.

**Do I lose my work when the limit is reached?** Your files and the conversation stay. The handoff says what
is done, what is not and the next step.

**How do I continue after the limit resets?** Send a new prompt in the same session. With
`/softlanding resume on`, sessions that are still open continue by themselves.

**Does it use tokens?** The usage check does not. Saving does: up to 15 requests per conversation, which is
why it starts at 90% and not at 99%.

**Can I let it spend a little?** Yes: `/softlanding credits 10`.

**Does it work with an API key?** No. Without a plan there is no plan limit to read.

## Codex

Needs Node.js 20 or newer. The hook runs from this folder, so keep it.

```bash
git clone https://github.com/jaknak13-source/softlanding ~/.softlanding-src
node ~/.softlanding-src/cli/softlanding.js install codex
```

Then open Codex, type `/hooks` and trust the hook. Until you do, Codex skips it. `uninstall codex`
removes it and leaves your other hooks alone.

Codex has no hook that ends a turn. Softlanding refuses new prompts and tool calls at the limit. If
the model still tries in three more answers, it ends the Codex command line process; `codex resume` brings the
session back. This last step does not exist on Windows or in the Codex app.

## OpenCode

For OpenCode 1.x (tested on 1.19.6). OpenCode 2 has a new plugin interface that this adapter does not
support yet. OpenCode reports no plan limits, so Softlanding counts cost against a daily budget in US
dollars. On macOS and Linux:

```bash
git clone https://github.com/jaknak13-source/softlanding ~/.softlanding-src
mkdir -p ~/.config/opencode/plugin
echo 'export { Softlanding } from "'$HOME'/.softlanding-src/opencode/plugin.js"' > ~/.config/opencode/plugin/softlanding.js
node ~/.softlanding-src/cli/softlanding.js budget 5
```

## Other tools and scripts

Anything that can run a command can use the same rules:

```bash
echo '{"windows":[{"kind":"daily","percentUsed":92}]}' | node ~/.softlanding-src/cli/softlanding.js report mytool
node ~/.softlanding-src/cli/softlanding.js check mytool   # exit code 0 go, 10 save, 20 stop
```

Add `"resetsAt":"2030-01-01T00:00:00Z"` if you know it. Without it a reading counts until you report the next
one, for at most eight days.

Gemini CLI and Cursor have no adapter yet, because their hooks do not report plan limits.

## Limits of this tool

- **No reading, no guard.** Sessions on an API key, Bedrock or Vertex report no plan limits and are not
  stopped. A session is unguarded until its first answer, unless another session has already reported.
  The row then says "not guarding".
- **A running answer is not cut off.** The check happens before each request. The gap between 95%
  and 100% is there for answers already on their way. Many large sessions at once may need a wider
  gap: `/softlanding stop 90`.
- **Compaction can slip through.** Claude Code has a security layer of its own that is active in some
  sessions and may skip a plugin's say in compaction. We saw this in the desktop app. Such a session can
  still send one summary request after the stop.
- **Usage elsewhere** (claude.ai, another computer) is seen when Claude Code gets its next answer. In
  the desktop app it is read every minute.
- **Per-model weekly limits** are only visible in the desktop app. They stop only sessions on that model.
- **Credits in the terminal are an estimate** from Claude Code's own cost figure in US dollars. In the
  desktop app the amount your account reports is used as well, and the higher one counts.
- **If the guard itself fails**, a session that was stopped stays stopped, and any other goes on with a
  warning. The only full guarantee against charges is turning usage credits off in your account.
- **Tested** on macOS with Claude Code 2.1.354, Codex 0.180.0 and OpenCode 1.19.6 against a local fake
  model that never stops by itself. A real limit, a real reset and real credit billing are not tested yet. Windows and Linux have not been tried by hand yet.

## What it reads, writes and runs

- Reads the usage numbers Claude Code gives its plugins, in the desktop app also the `get_usage` tool of
  the app, in Codex the end of the session's own log, and in OpenCode the cost of each answer.
- Writes to `~/.softlanding`: settings, usage percentages, cost estimates, how far a Codex session is with
  saving, and the last answer of a session that saved its work. `install codex` adds one command to three
  hook events in `~/.codex/hooks.json` and keeps the old file as `hooks.json.before-softlanding`.
- Runs `ps` and ends the Codex command line process it belongs to, only as described under Codex.
- Makes no network requests of its own.

## How it works

Claude Code passes every model request through a hook called `turn.step`. Softlanding answers that hook
itself when the limit is reached, so the request never leaves your computer. The usage numbers come
from Claude Code (the same ones as `/usage`). All sessions share them through small files in
`~/.softlanding`, so one busy session warns the others.

| Folder | Content |
| --- | --- |
| `core/` | the rules, shared by all adapters |
| `hooks/` | Claude Code |
| `cli/` | command line and Codex hook |
| `opencode/` | OpenCode plugin |

## Develop

```bash
npm test                      # rules, command line, Codex and OpenCode adapters
claude plugin test .          # the mod inside Claude Code's own test engine
claude plugin validate .
```

## Remove

- Claude Code: `/plugin uninstall softlanding`
- Codex: `node ~/.softlanding-src/cli/softlanding.js uninstall codex`, then delete
  `~/.codex/hooks.json.before-softlanding`
- OpenCode: delete `~/.config/opencode/plugin/softlanding.js`
- Then delete `~/.softlanding` and `~/.softlanding-src`.

## Similar projects

- [claude-credit-guard](https://github.com/trungjason/claude-credit-guard) reads per-model limits in the
  terminal too, using your account token. Softlanding does not touch the token and sees them only in the
  desktop app.
- [ccguard](https://github.com/mmanzano-dp/ccguard) replays a blocked prompt after the reset from a timer
  outside Claude Code, so it works with no session open.
- [usage-guard](https://github.com/aliaksei-loi/usage-guard) is another Claude Code mod with a handoff.

Softlanding refuses the model request itself, so subagents, loops and compaction stop as well, and it
shares one state between all sessions and tools.

Not affiliated with Anthropic, OpenAI or OpenCode.

MIT licence.
