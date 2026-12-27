// Codex runs this file as a hook, one process per event. Codex writes its limits into the session's
// own log, so no login data is needed.

import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { text } from 'node:stream/consumers'
import { promisify } from 'node:util'

import { gate, refusal, saveNote } from '../core/policy.js'
import { openStore, parse } from '../core/store.js'
import { nodeIo, resolved, root } from './node-io.js'

const TAIL_BYTES = 256 * 1024
const DENIALS_BEFORE_KILL = 3
// Calls of one model answer arrive together; only a later one shows that the model ignored the refusal.
const SAME_ANSWER_MS = 1000
const HELP = 'Go on after the reset, or run: softlanding continue (until the hard stop), softlanding off (no limits).'
const run = promisify(execFile)

/**
 * The newest limits in a Codex session log.
 * @param {string} log
 * @returns {import('../core/policy.js').Reading | null}
 */
export const readingIn = log => {
  for (const line of log.split('\n').reverse()) {
    if (!line.includes('"rate_limits"')) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // The first line of the tail is usually cut.
    }
    const limits = entry.payload?.rate_limits
    const windows = [limits?.primary, limits?.secondary].filter(w => typeof w?.used_percent === 'number')
    if (windows.length === 0) continue
    return {
      updatedAt: Date.parse(entry.timestamp),
      windows: windows.map(w => ({
        kind: w.window_minutes === 300 ? 'five_hour' : w.window_minutes === 10080 ? 'seven_day' : `${w.window_minutes}-minute limit`,
        percentUsed: w.used_percent,
        ...(typeof w.resets_at === 'number' ? { resetsAt: new Date(w.resets_at * 1000).toISOString() } : {}),
      })),
    }
  }
  return null
}

/** @param {string} path */
const tail = async path => {
  let file
  try {
    file = await open(path)
  } catch (error) {
    // Before the first answer there is no log yet.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await file.close()
  }
}

/** The Codex command line process above this hook. Servers are left alone: they serve other windows. */
const findCodex = async () => {
  if (process.platform === 'win32') return null
  let pid = process.ppid
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const { stdout } = await run('ps', ['-o', 'ppid=,command=', '-p', String(pid)])
    const [, parent, command] = stdout.trim().match(/^(\d+)\s+(.*)$/s) ?? []
    if (command === undefined) return null
    if (basename(command.split(' ')[0] ?? '') === 'codex') return /\b(app|mcp)-server\b/.test(command) ? null : pid
    pid = Number(parent)
  }
  return null
}

/** The verdict must reach Codex even where a file cannot be written. @param {Promise<void>} written */
const attempt = async written => {
  try {
    await written
  } catch (error) {
    console.error(`Softlanding could not write its files: ${error}`)
  }
}

/**
 * @param {any} event what Codex sends on stdin
 * @returns {Promise<object | null>} what Codex reads from stdout
 */
export const answerCodex = async event => {
  const store = openStore(nodeIo, root())
  const session = String(event.session_id).replace(/[^\w-]/g, '_')
  if (typeof event.transcript_path === 'string') {
    const reading = readingIn(await tail(event.transcript_path))
    if (reading !== null) await attempt(store.report('codex', session, reading))
  }
  const { verdict } = await store.look('codex')
  // A subagent shares the session's id but saves and stops on its own.
  const agent = String(event.agent_id ?? 'main').replace(/[^\w-]/g, '_')
  const progressPath = `${root()}/loops/codex-${session}-${agent}.json`
  if (verdict.stage === 'ok') {
    await attempt(nodeIo.remove(progressPath))
    return null
  }
  const progress = { denials: 0, deniedAt: 0, ...parse((await nodeIo.read(progressPath)) ?? 'null') }
  const name = event.hook_event_name
  const turnId = String(event.turn_id)
  const answer = gate(verdict.stage, progress.loop, turnId, false)

  if (answer === 'refuse') {
    const reason = refusal(verdict, HELP)
    if (name === 'UserPromptSubmit') return { decision: 'block', reason }
    if (name !== 'PreToolUse') return null
    const now = Date.now()
    const isNewAnswer = now - progress.deniedAt > SAME_ANSWER_MS
    const denials = verdict.stage === 'stop' && isNewAnswer ? progress.denials + 1 : progress.denials
    await attempt(nodeIo.write(progressPath, JSON.stringify({ ...progress, denials, deniedAt: now })))
    if (verdict.stage === 'stop' && denials >= DENIALS_BEFORE_KILL) {
      // Codex has no hook that ends a turn, and every refused call still costs a request.
      try {
        const pid = await findCodex()
        if (pid !== null) process.kill(pid, 'SIGTERM')
      } catch (error) {
        // Slim containers have no `ps`. The refusal below must still go out.
        console.error(`Softlanding could not end Codex: ${error}`)
      }
    }
    return {
      hookSpecificOutput: {
        hookEventName: name,
        permissionDecision: 'deny',
        permissionDecisionReason: `${reason} End your turn now without calling another tool.`,
      },
    }
  }

  const loop = answer === 'tell' ? { turnId, steps: 1 } : progress.loop
  if (loop === undefined) return null
  if (answer === 'go' && name === 'PreToolUse') loop.steps++
  await attempt(nodeIo.write(progressPath, JSON.stringify({ ...progress, loop })))
  if (answer !== 'tell') return null
  return { hookSpecificOutput: { hookEventName: name, additionalContext: saveNote(verdict) } }
}

const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse']

/**
 * Adds or removes the hook in Codex's hooks.json and leaves every other hook as it is.
 * @param {string} link
 * @param {string | null} command null removes
 */
export const editCodexHooks = async (link, command) => {
  const path = await resolved(link)
  const before = await nodeIo.read(path)
  const config = before === null ? {} : JSON.parse(before)
  const hooks = { ...config.hooks }
  for (const event of HOOK_EVENTS) {
    const others = (hooks[event] ?? []).filter(
      (/** @type {any} */ group) => !group.hooks?.some((/** @type {any} */ h) => /softlanding.* codex-hook$/.test(h.command)),
    )
    hooks[event] =
      command === null ? others : [...others, { hooks: [{ type: 'command', command, timeout: 10 }] }]
    if (hooks[event].length === 0) delete hooks[event]
  }
  const isFirst = (await nodeIo.read(`${path}.before-softlanding`)) === null
  if (before !== null && isFirst) await nodeIo.write(`${path}.before-softlanding`, before)
  await nodeIo.write(path, `${JSON.stringify({ ...config, hooks }, null, 2)}\n`)
}

export const readStdin = () => text(process.stdin)
