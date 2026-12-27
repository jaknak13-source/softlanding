import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { editCodexHooks, readingIn } from '../cli/codex.js'
import { nodeIo } from '../cli/node-io.js'
import { openStore } from '../core/store.js'

const CLI = fileURLToPath(new URL('../cli/softlanding.js', import.meta.url))
const fresh = () => mkdtempSync(join(tmpdir(), 'softlanding-'))
const soon = () => Math.floor(Date.now() / 1000) + 3600

const cli = (home, args, input = '', { env = {}, stderr = /^$/ } = {}) => {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    input, encoding: 'utf8', env: { ...process.env, SOFTLANDING_HOME: home, CODEX_HOME: home, ...env },
  })
  assert.match(run.stderr, stderr)
  return run
}

const limitsLine = percent =>
  JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: percent, window_minutes: 300, resets_at: soon() },
        secondary: { used_percent: 12, window_minutes: 10080, resets_at: soon() },
      },
    },
  })

const hook = (home, percent, hook_event_name, turn_id = 't1', agent_id = undefined, options = {}) => {
  const transcript_path = join(home, 'rollout.jsonl')
  writeFileSync(transcript_path, `${limitsLine(1)}\n${limitsLine(percent)}\n{"type":"other"}\n`)
  const { stdout } = cli(home, ['codex-hook'], JSON.stringify({ session_id: 's', transcript_path, hook_event_name, turn_id, agent_id }), options)
  return stdout === '' ? null : JSON.parse(stdout)
}

test('check answers with an exit code for scripts', () => {
  const home = fresh()
  const report = percentUsed =>
    cli(home, ['report', 'mine'], JSON.stringify({ windows: [{ kind: 'day', percentUsed }] }))
  for (const [percent, code] of [[10, 0], [92, 10], [97, 20]]) {
    report(percent)
    assert.equal(cli(home, ['check', 'mine']).status, code)
  }
})

test('settings: valid values are kept, impossible ones are refused', () => {
  const home = fresh()
  assert.equal(cli(home, ['save', '80%']).status, 0)
  assert.equal(cli(home, ['save', '96']).status, 1)
  assert.equal(cli(home, ['stop', 'abc']).status, 1)
  assert.equal(cli(home, ['credits', '-4']).status, 1)
  const { saveAt, stopAt } = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
  assert.deepEqual([saveAt, stopAt], [80, 95])
})

test('credit budgets do not apply to Codex, which reports no spend', () => {
  const home = fresh()
  cli(home, ['credits', '10'])
  assert.equal(hook(home, 96, 'UserPromptSubmit').decision, 'block')
})

test('codex: silent below the limit', () => {
  const home = fresh()
  assert.equal(hook(home, 50, 'PreToolUse'), null)
  assert.deepEqual(readdirSync(join(home, 'readings')), ['codex'])
})

test('codex: one save note per session, then the next turn is blocked', () => {
  const home = fresh()
  assert.match(hook(home, 91, 'PostToolUse').hookSpecificOutput.additionalContext, /save it now/)
  assert.equal(hook(home, 91, 'PreToolUse'), null)
  assert.equal(hook(home, 91, 'UserPromptSubmit', 't2').decision, 'block')
})

test('codex: tool calls are refused at the hard stop and allowed after the reset', () => {
  const home = fresh()
  assert.equal(hook(home, 95, 'PreToolUse').hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(hook(home, 2, 'PreToolUse'), null)
})

test('codex: off means off', () => {
  const home = fresh()
  cli(home, ['off'])
  assert.equal(hook(home, 95, 'PreToolUse'), null)
})

test('codex log: a cut first line and unknown lines are skipped', () => {
  assert.equal(readingIn(`cut "rate_limits" line\n${limitsLine(42)}`).windows[0].percentUsed, 42)
  assert.equal(readingIn('nothing here'), null)
})

test('codex install keeps other hooks, is idempotent, and uninstall restores them', async () => {
  const path = join(fresh(), 'hooks.json')
  const mine = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] }] } }
  writeFileSync(path, JSON.stringify(mine))
  const command = '"/usr/bin/node" "/x/softlanding/cli/softlanding.js" codex-hook'
  await editCodexHooks(path, command)
  await editCodexHooks(path, command)
  const installed = JSON.parse(readFileSync(path, 'utf8')).hooks
  assert.deepEqual(Object.values(installed).map(groups => groups.length), [2, 1, 1])
  await editCodexHooks(path, null)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), mine)
})

test('codex: a subagent gets its own save note instead of the refusal of the main turn', () => {
  const home = fresh()
  assert.match(hook(home, 91, 'PreToolUse').hookSpecificOutput.additionalContext, /save it now/)
  assert.match(hook(home, 91, 'PreToolUse', 'sub', 'agent-1').hookSpecificOutput.additionalContext, /save it now/)
})

test('codex: parallel refused calls of one answer count once', () => {
  const home = fresh()
  mkdirSync(join(home, 'loops'))
  const file = join(home, 'loops', 'codex-s-main.json')
  writeFileSync(file, JSON.stringify({ denials: 1, deniedAt: Date.now() + 60_000 }))
  hook(home, 96, 'PreToolUse')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).denials, 1)
})

test('codex: a session log that does not exist yet is no error, and the shared limit still blocks', () => {
  const home = fresh()
  hook(home, 96, 'PreToolUse')
  const input = { session_id: 'new', transcript_path: join(home, 'none.jsonl'), hook_event_name: 'UserPromptSubmit', turn_id: 't' }
  assert.equal(JSON.parse(cli(home, ['codex-hook'], JSON.stringify(input)).stdout).decision, 'block')
})

test('continue lifts the save phase for someone who uses only Codex, not the hard stop', () => {
  const home = fresh()
  hook(home, 91, 'PreToolUse')
  assert.equal(hook(home, 91, 'UserPromptSubmit', 't2').decision, 'block')
  assert.equal(cli(home, ['continue']).status, 0)
  assert.equal(hook(home, 91, 'UserPromptSubmit', 't3'), null)
  assert.match(cli(home, ['status']).stdout, /save phase skipped/)
  assert.equal(hook(home, 95, 'UserPromptSubmit', 't4').decision, 'block')
  assert.equal(cli(home, ['continue', 'off']).status, 0)
  assert.equal(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).skipSaveUntil.codex, 0)
})

test('continue changes nothing while no session is saving', () => {
  const home = fresh()
  hook(home, 34, 'PreToolUse')
  assert.equal(cli(home, ['continue']).status, 1)
  assert.match(hook(home, 91, 'PreToolUse').hookSpecificOutput.additionalContext, /save it now/)
})

test('codex: the refusal goes out even where the process list cannot be read', { skip: process.platform === 'win32' }, () => {
  const home = fresh()
  mkdirSync(join(home, 'loops'))
  writeFileSync(join(home, 'loops', 'codex-s-main.json'), JSON.stringify({ denials: 5, deniedAt: 0 }))
  assert.equal(hook(home, 97, 'PreToolUse', 't1', undefined, { env: { PATH: '/nowhere' }, stderr: /could not end Codex/ }).hookSpecificOutput.permissionDecision, 'deny')
})

test('codex: a model that ignores three refusals has its command line process ended, a server is spared', { skip: process.platform === 'win32' }, () => {
  for (const [args, isEnded] of [[[], true], [['app-server'], false]]) {
    const home = fresh()
    mkdirSync(join(home, 'loops'))
    writeFileSync(join(home, 'loops', 'codex-s-main.json'), JSON.stringify({ denials: 2, deniedAt: 0 }))
    cli(home, ['report', 'codex'], JSON.stringify({ windows: [{ kind: 'day', percentUsed: 97 }] }))
    // A stand-in called `codex` that runs the hook as its child, then reports that it is still alive.
    const codex = join(home, 'codex')
    writeFileSync(codex, `"${process.execPath}" "${CLI}" codex-hook <<'E'\n{"session_id":"s","hook_event_name":"PreToolUse","turn_id":"t"}\nE\necho alive\n`)
    symlinkSync('/bin/bash', join(home, 'bash'))
    const { signal, stdout } = spawnSync('/bin/bash', [codex, ...args], { argv0: 'codex', encoding: 'utf8', env: { ...process.env, SOFTLANDING_HOME: home } })
    assert.equal(signal === 'SIGTERM', isEnded)
    assert.equal(stdout.includes('alive'), !isEnded)
  }
})

test('report refuses a reset time it cannot read', () => {
  const windows = resetsAt => JSON.stringify({ windows: [{ kind: 'day', percentUsed: 99, resetsAt }] })
  assert.notEqual(cli(fresh(), ['report', 'mine'], windows('tomorrow 09:00'), { stderr: /^Expected .*\n$/ }).status, 0)
  assert.notEqual(cli(fresh(), ['report', 'mine'], windows(null), { stderr: /^Expected/ }).status, 0)
  assert.equal(cli(fresh(), ['report', 'mine'], windows('2090-01-01T00:00:00Z')).status, 0)
})

test('a mistyped credit change keeps the budget', () => {
  const home = fresh()
  cli(home, ['credits', '10'])
  assert.equal(cli(home, ['credits', '+5x']).status, 1)
  assert.equal(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')).credits.amount, 10)
})

test('tidy removes only readings that no longer count', async () => {
  const home = fresh()
  const store = openStore(nodeIo, home)
  const at = (hours, resetsAt) => ({ updatedAt: Date.now() - hours * 3_600_000, windows: [{ kind: 'x', percentUsed: 9, resetsAt }] })
  await store.report('claude', 'ended', at(2, new Date(Date.now() - 1000).toISOString()))
  await store.report('claude', 'running', at(2, new Date(Date.now() + 60_000).toISOString()))
  await store.report('claude', 'undated', at(2))
  await store.report('claude', 'justnow', at(0, new Date(Date.now() - 1000).toISOString()))
  await store.tidy('claude')
  assert.deepEqual(readdirSync(join(home, 'readings', 'claude')).sort(), ['justnow.json', 'running.json', 'undated.json'])
})

test('one broken entry from another program does not switch the guard off', () => {
  const home = fresh()
  mkdirSync(join(home, 'readings', 'mine'), { recursive: true })
  writeFileSync(join(home, 'readings', '.DS_Store'), '')
  writeFileSync(join(home, 'readings', 'mine', 'bad.json'), JSON.stringify({ updatedAt: Date.now(), windows: [null, { kind: 3 }] }))
  writeFileSync(join(home, 'readings', 'mine', 'worse.json'), '{ broken')
  cli(home, ['report', 'mine'], JSON.stringify({ windows: [{ kind: 'day', percentUsed: 99 }] }))
  assert.equal(cli(home, ['check', 'mine']).status, 20)
  assert.equal(cli(home, ['status']).status, 0)
})

test('credits: parallel additions all count, and changing the amount keeps what is used', async () => {
  const home = fresh()
  const store = openStore(nodeIo, home)
  cli(home, ['credits', '10'])
  await Promise.all(Array.from({ length: 10 }, () => store.addEstimate('s', 1)))
  cli(home, ['credits', '+5'])
  const { settings, credits } = await store.look('claude')
  assert.deepEqual([settings.credits.amount, credits.estimate], [15, 10])
  cli(home, ['credits', '20'])
  assert.equal((await store.look('claude')).credits.estimate, 0)
})

test('codex install writes through a linked config and keeps the first backup', { skip: process.platform === 'win32' }, async () => {
  const home = fresh()
  writeFileSync(join(home, 'real.json'), '{"hooks":{}}')
  symlinkSync(join(home, 'real.json'), join(home, 'hooks.json'))
  await editCodexHooks(join(home, 'hooks.json'), 'node softlanding codex-hook')
  await editCodexHooks(join(home, 'hooks.json'), 'node softlanding codex-hook')
  assert.ok(lstatSync(join(home, 'hooks.json')).isSymbolicLink())
  assert.equal(readFileSync(join(home, 'real.json.before-softlanding'), 'utf8'), '{"hooks":{}}')
})

test('continue lasts until the first reset, for one harness, and leaves the save setting alone', async () => {
  const home = fresh()
  const store = openStore(nodeIo, home)
  const inHours = hours => new Date(Date.now() + hours * 3_600_000).toISOString()
  const windows = [{ kind: 'five_hour', percentUsed: 91, resetsAt: inHours(2) }, { kind: 'seven_day', percentUsed: 92, resetsAt: inHours(120) }]
  await store.report('claude', 'a', { windows })
  await store.report('mine', 'a', { windows: [{ kind: 'day', percentUsed: 50 }] })
  assert.equal(cli(home, ['continue']).status, 0)
  await store.report('mine', 'a', { windows: [{ kind: 'day', percentUsed: 91 }] })
  const { settings, isSaveSkipped, verdict } = await store.look('claude')
  assert.deepEqual([settings.saveAt, isSaveSkipped, verdict.stage], [90, true, 'ok'])
  assert.ok(settings.skipSaveUntil.claude <= Date.parse(inHours(2)))
  assert.equal((await store.look('mine')).verdict.stage, 'save')
})

test('codex: the refusal goes out even when nothing can be written', () => {
  const home = fresh()
  hook(home, 97, 'UserPromptSubmit')
  writeFileSync(join(home, 'loops'), 'a file where a folder is needed')
  assert.equal(hook(home, 97, 'PreToolUse', 't1', undefined, { stderr: /could not write/ }).hookSpecificOutput.permissionDecision, 'deny')
})

test('report explains input that is not JSON', () => {
  for (const input of ['null', 'hi', '']) cli(fresh(), ['report', 'x'], input, { stderr: /^Expected/ })
})
