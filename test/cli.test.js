import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { editCodexHooks, readingIn } from '../cli/codex.js'
import { nodeIo } from '../cli/node-io.js'
import { rehearse } from '../core/agent.js'
import { runFor } from '../core/command.js'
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

const settingsIn = home => JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
const reportFive = (home, provider, percentUsed) =>
  cli(home, ['report', provider], JSON.stringify({ windows: [{ kind: 'five_hour', percentUsed, resetsAt: '2090-01-01T00:00:00Z' }] }))

test('stop moves save along and back', () => {
  const home = fresh()
  const limits = () => [settingsIn(home).saveAt, settingsIn(home).stopAt]
  assert.equal(cli(home, ['stop', '50']).status, 0)
  assert.deepEqual(limits(), [45, 50])
  cli(home, ['stop', '95'])
  assert.deepEqual(limits(), [90, 95])
})

test('stop weekly and stop 5h: set, refused and removed', () => {
  const home = fresh()
  assert.equal(cli(home, ['stop', 'weekly', '50%']).status, 0)
  assert.equal(cli(home, ['stop', '5h', '70']).status, 0)
  assert.deepEqual(settingsIn(home).windowStops, { seven_day: 50, five_hour: 70 })
  for (const wrong of ['', '101', 'half', '1']) assert.equal(cli(home, ['stop', 'weekly', wrong]).status, 1)
  cli(home, ['stop', 'weekly', 'off'])
  assert.deepEqual(settingsIn(home).windowStops, { five_hour: 70 })
})

test('stop after counts from the usage of each harness', () => {
  const home = fresh()
  assert.equal(cli(home, ['stop', 'after', '20']).status, 1)
  reportFive(home, 'claude', 15)
  reportFive(home, 'codex', 60)
  const { stdout, status } = cli(home, ['stop', 'after', '20'])
  assert.equal(status, 0)
  assert.match(stdout, /claude: Stops at 5-hour 35%/)
  for (const [provider, percent, code] of [['claude', 24, 0], ['claude', 31, 10], ['claude', 35, 20], ['codex', 70, 0], ['codex', 80, 20]]) {
    reportFive(home, provider, percent)
    assert.equal(cli(home, ['check', provider]).status, code, `${provider} ${percent}`)
  }
  cli(home, ['stop', 'after', 'off'])
  assert.equal(cli(home, ['check', 'claude']).status, 0)
})

test('limits of one session change nothing for the others and end with session off', async () => {
  const home = fresh()
  const run = (session, words) => runFor(nodeIo, home, session, 'claude', words)
  const stage = async session => (await openStore(nodeIo, home, session).look('claude')).verdict.stage
  reportFive(home, 'claude', 60)
  assert.match(await run('a', 'session stop 50'), /^This session only/)
  assert.deepEqual([await stage('a'), await stage('b')], ['stop', 'ok'])
  assert.doesNotMatch(await run('b', 'stop 40'), /own limits/)
  assert.match(await run('a', 'stop 40'), /also has its own limits/)
  assert.deepEqual([await stage('a'), await stage('b')], ['stop', 'stop'])
  await run('a', 'session stop 90')
  assert.deepEqual([await stage('a'), await stage('b')], ['ok', 'stop'])
  await run('a', 'session off')
  assert.equal(await stage('a'), 'stop')
  assert.match(await run('a', 'session credits 50'), /^Not changed/)
})

test('what an agent may do alone: only what makes limits stricter', async () => {
  const cases = [
    ['', 'stop 50', false], ['', 'stop 99', true], ['', 'save 93', true], ['', 'save 80', false], ['', 'status', false],
    ['', 'stop weekly 50', false], ['', 'stop weekly 99', true], ['stop weekly 50', 'stop weekly off', true],
    ['', 'stop after 20', false], ['stop after 20', 'stop after 40', true], ['stop after 20', 'stop after off', true],
    ['', 'session stop 50', false], ['', 'session stop 99', true], ['session stop 50', 'session off', true],
    ['', 'credits 5', true], ['credits 5', 'credits 5', true], ['credits 5', 'credits +1', true], ['credits 5', 'credits -1', false],
    ['credits 5', 'credits off', false], ['', 'off', true], ['off', 'on', false], ['', 'resume on', true], ['resume on', 'resume off', false],
    ['budget 5', 'budget 6', true], ['budget 5', 'budget off', true], ['', 'budget 5', false], ['budget 5', 'budget 4', false],
  ]
  for (const [before, words, isLooser] of cases) {
    const home = fresh()
    reportFive(home, 'claude', 10)
    if (before !== '') await runFor(nodeIo, home, 's', 'claude', before)
    const files = () => readdirSync(home, { recursive: true }).filter(f => f.endsWith('.json')).map(f => readFileSync(join(home, f), 'utf8'))
    const untouched = files()
    assert.equal((await rehearse(nodeIo, home, 's', 'claude', words)).isLooser, isLooser, `${before} then ${words}`)
    assert.deepEqual(files(), untouched, `${words} changed a file`)
  }
})

test('an agent cannot skip the save phase alone', async () => {
  const home = fresh()
  reportFive(home, 'claude', 91)
  assert.equal((await rehearse(nodeIo, home, 's', 'claude', 'continue')).isLooser, true)
})

const GRID = [5, 20, 35, 50, 65, 80, 92, 97, 100]
const RANK = { ok: 0, save: 1, stop: 2 }

test('whatever an agent runs alone never lets any session go further, credits or not', async () => {
  const person = ['credits 10', 'credits off', 'stop weekly 80', 'stop weekly 60', 'stop 5h 40', 'stop after 20', 'stop 70', 'stop 99', 'session stop 98', 'session stop 50', 'save 60', 'resume on']
  const agent = [...person, 'stop 30', 'stop 80', 'stop 95', 'stop after 5', 'session stop 5', 'session stop after 10', 'session off', 'stop weekly off', 'stop after off', 'credits -5', 'save 10', 'off', 'continue']
  let seed = 7
  const pick = list => list[(seed = (seed * 48271) % 2147483647) % list.length]
  for (let round = 0; round < 40; round++) {
    /** A disk in memory: 40 rounds on the real one take a minute. */
    const files = new Map()
    const io = {
      read: async path => files.get(path) ?? null,
      write: async (path, text) => void files.set(path, text),
      list: async folder => [...files.keys()].filter(f => f.startsWith(`${folder}/`)).map(f => f.slice(folder.length + 1)),
      remove: async path => void files.delete(path),
      now: async () => Date.now(),
    }
    const use = (five_hour, seven_day) =>
      openStore(io, '').report('claude', 'x', { windows: Object.entries({ five_hour, seven_day }).map(([kind, percentUsed]) => ({ kind, percentUsed, resetsAt: '2090-01-01T00:00:00Z' })) })
    const stages = async () => {
      const seen = []
      for (const [a, b] of GRID.flatMap(p => [[p, 5], [5, p]])) {
        await use(a, b)
        for (const session of [undefined, 's', 'other']) seen.push(RANK[(await openStore(io, '', session).look('claude')).verdict.stage])
      }
      await use(12, 12)
      return seen
    }
    await use(12, 12)
    const done = []
    for (let i = 0; i < 4; i++) done.push(pick(person)), await runFor(io, '', 's', 'claude', done.at(-1))
    for (let i = 0; i < 5; i++) {
      const words = pick(agent)
      if ((await rehearse(io, '', 's', 'claude', words)).isLooser) continue
      const before = await stages()
      await runFor(io, '', 's', 'claude', words, false)
      const after = await stages()
      assert.ok(after.every((stage, k) => stage >= before[k]), `${done.join(', ')} then the agent: ${words}`)
      done.push(words)
    }
  }
})

test('a session limit an agent set alone does not shield the session from a later stop', async () => {
  const home = fresh()
  const stage = async () => (await openStore(nodeIo, home, 's').look('claude')).verdict.stage
  reportFive(home, 'claude', 60)
  await runFor(nodeIo, home, 's', 'claude', 'session stop 94', false)
  assert.equal(await stage(), 'ok')
  cli(home, ['stop', 'after', '1'])
  reportFive(home, 'claude', 61)
  assert.equal(await stage(), 'stop')
  cli(home, ['stop', 'after', 'off'])
  cli(home, ['stop', '50'])
  assert.equal(await stage(), 'stop')
  await runFor(nodeIo, home, 's', 'claude', 'session stop 94', true)
  assert.equal(await stage(), 'ok')
})

test('a word too many changes nothing', () => {
  const home = fresh()
  for (const words of ['credits 500 off', 'stop 99 is the stricter one', 'resume on off', 'stop weekly off 50', 'budget off 1']) {
    assert.equal(cli(home, words.split(' ')).status, 1, words)
  }
  assert.throws(() => settingsIn(home))
})
