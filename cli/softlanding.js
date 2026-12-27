#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { USAGE, describe, runCommand } from '../core/command.js'
import { isWindow } from '../core/policy.js'
import { openStore, parse } from '../core/store.js'
import { answerCodex, editCodexHooks, readStdin } from './codex.js'
import { nodeIo, root } from './node-io.js'

const HELP = `softlanding <command>

${USAGE}

status                usage of every harness
check [provider]      exit code 0 go, 10 save, 20 stop (for scripts and other harnesses)
report <provider>     reads {"windows":[{"kind","percentUsed","resetsAt"}]} from stdin
install codex         adds the hook to Codex, then trust it with /hooks
uninstall codex       removes it`

const store = openStore(nodeIo, root())
const [command = 'status', ...rest] = process.argv.slice(2)

const providers = async () => {
  const names = (await nodeIo.list(`${root()}/readings`)).filter(name => !name.startsWith('.'))
  return names.length === 0 ? ['claude'] : names
}

/** @param {string} message @returns {never} */
const fail = message => {
  console.error(message)
  process.exit(1)
}

/** @param {string | undefined} name */
const checkedName = name => {
  if (name === undefined || !/^[\w-]+$/.test(name)) return fail('Name a provider: letters, digits, _ and -.')
  return name
}

/** Package managers replace versioned folders at an update; the entry on PATH stays. */
const stableNode = () => {
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  const self = realpathSync(process.execPath)
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(folder => join(folder, name))
  const isSelf = (/** @type {string} */ path) => {
    try {
      return realpathSync(path) === self
    } catch {
      return false // Most PATH folders have no node.
    }
  }
  return entries.find(isSelf) ?? process.execPath
}

const codexHooks = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'hooks.json')

if (command === 'codex-hook') {
  const answer = await answerCodex(JSON.parse(await readStdin()))
  if (answer !== null) console.log(JSON.stringify(answer))
} else if (command === 'status') {
  for (const name of await providers()) console.log(`${name}: ${describe(await store.look(name))}`)
} else if (command === 'check') {
  const { verdict } = await store.look(checkedName(rest[0] ?? 'claude'))
  console.log(JSON.stringify(verdict))
  process.exitCode = { ok: 0, save: 10, stop: 20 }[verdict.stage]
} else if (command === 'report') {
  const windows = parse(await readStdin())?.windows
  const isDated = (/** @type {any} */ w) => w.resetsAt === undefined || !Number.isNaN(Date.parse(w.resetsAt ?? ''))
  if (!Array.isArray(windows) || !windows.every(w => isWindow(w) && isDated(w))) {
    fail('Expected {"windows":[{"kind":"…","percentUsed":42,"resetsAt":"2030-01-01T00:00:00Z"}]} on stdin; resetsAt may be left out.')
  }
  await store.report(checkedName(rest[0]), 'cli', { windows })
} else if ((command === 'install' || command === 'uninstall') && rest[0] === 'codex') {
  const self = fileURLToPath(import.meta.url)
  await editCodexHooks(codexHooks, command === 'install' ? `"${stableNode()}" "${self}" codex-hook` : null)
  console.log(
    command === 'install'
      ? `Hook added to ${codexHooks}. Open Codex, type /hooks and trust it: until then Codex skips it.`
      : `Hook removed from ${codexHooks}.`,
  )
} else if (command === 'help' || command === '--help' || command === '-h') {
  console.log(HELP)
} else if ((command === 'continue' && (rest[0] === undefined || rest[0] === 'off')) || (command === 'stop' && rest[0] === 'after')) {
  // These depend on the usage of each harness, and the person did not say which one.
  let isChanged = false
  let refusal = ''
  for (const name of await providers()) {
    const text = await runCommand(store, name, [command, ...rest].join(' '))
    if (text.startsWith('Not changed')) {
      refusal = text
      continue
    }
    isChanged = true
    console.log(`${name}: ${text}`)
  }
  if (!isChanged) console.log(refusal)
  process.exitCode = isChanged ? 0 : 1
} else {
  const claude = (await providers()).find(name => name.startsWith('claude')) ?? 'claude'
  const text = await runCommand(store, claude, [command, ...rest].join(' '))
  const isRefused = text === USAGE || text.startsWith('Not changed')
  console.log(text === USAGE ? HELP : text)
  process.exitCode = isRefused ? 1 : 0
}
