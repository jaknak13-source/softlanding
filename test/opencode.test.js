import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCommand } from '../core/command.js'
import { openStore } from '../core/store.js'
import { nodeIo } from '../cli/node-io.js'
import { Softlanding } from '../opencode/plugin.js'

const start = async budget => {
  const home = mkdtempSync(join(tmpdir(), 'softlanding-'))
  process.env.SOFTLANDING_HOME = home
  await runCommand(openStore(nodeIo, home), 'opencode', `budget ${budget}`)
  const logs = []
  const plugin = await Softlanding({ client: { app: { log: async entry => void logs.push(entry) } } })
  const spend = (id, cost) =>
    plugin.event({ event: { type: 'message.updated', properties: { info: { id, role: 'assistant', cost } } } })
  const ask = turn => plugin['chat.params']({ sessionID: 's', message: { id: turn } })
  return { home, logs, plugin, spend, ask }
}

test('opencode: requests pass below the daily budget and fail once it is used', async () => {
  const { spend, ask } = await start(1)
  await spend('a', 0.5)
  await ask('t1')
  await spend('b', 0.46)
  await assert.rejects(ask('t1'), /daily budget at 96%/)
})

test('opencode: an answer reported many times counts once', async () => {
  const { spend, ask } = await start(1)
  for (const cost of [0.1, 0.3, 0.5, 0.5]) await spend('a', cost)
  await ask('t1')
})

test('opencode: close to the budget the model is told to save, and a new turn is refused', async () => {
  const { plugin, spend, ask } = await start(1)
  await spend('a', 0.91)
  await ask('t1')
  const output = { system: [] }
  await plugin['experimental.chat.system.transform']({ sessionID: 's' }, output)
  assert.match(output.system[0], /save it now/)
  await ask('t1')
  await assert.rejects(ask('t2'))
})

test('opencode: no budget, no limit', async () => {
  const { spend, ask } = await start('off')
  await spend('a', 500)
  await ask('t1')
})

test('opencode: if the guard cannot write, work goes on with a log entry, a stopped session stays stopped', async () => {
  const { home, logs, spend, ask } = await start(1)
  const breakFolder = () => {
    rmSync(join(home, 'readings'), { recursive: true, force: true })
    writeFileSync(join(home, 'readings'), '')
  }
  breakFolder()
  await ask('t1')
  assert.equal(logs.length, 1)

  rmSync(join(home, 'readings'))
  await spend('a', 0.99)
  await assert.rejects(ask('t2'))
  breakFolder()
  await assert.rejects(ask('t2'))
})
