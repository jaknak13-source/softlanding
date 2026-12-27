import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { describe, runCommand } from '../core/command.js'
import { gate, refusal, saveNote, windowsFor } from '../core/policy.js'
import type { Loop, Settings, Verdict, Window } from '../core/policy.js'
import { openStore } from '../core/store.js'
import type { Io, Store } from '../core/store.js'
import type { Light } from '../types'

const PANE = 'softlanding'
const REFRESH_MS = 5000
const ACCOUNT_EVERY_MS = 60_000
const ACCOUNT_CHECK_MS = 20_000
const REFUSALS_BEFORE_ABORT = 3
const HELP =
  'No request was sent. Go on after the reset, or type /softlanding to change the limits. ' +
  'If the limit was already reset, type /softlanding recheck.'

const SESSION_USAGE = [
  'recheck              let one request pass to read the limits again',
  'simulate 96 | off    act as if 96% were used, in this session only',
].join('\n')

const light = atom({ plugin: 'softlanding', key: 'light' } as const, null)
const continued = atom({ plugin: 'softlanding', key: 'continued' } as const, false)

let writes = 0

const engineIo = ($: EngineInterface): Io => ({
  read: async path => ((await $.fs.exists(path)) ? $.fs.read(path) : null),
  // Renamed into place, so no session reads half a file. The name is unique because sessions overlap.
  write: async (path, text) => {
    const temporary = `${path}.${await $.clock.now()}-${Math.random().toString(36).slice(2)}-${++writes}.tmp`
    await $.fs.write(temporary, text)
    await $.fs.rename(temporary, path)
  },
  list: async folder => ((await $.fs.exists(folder)) ? (await $.fs.list(folder)).map(entry => entry.name) : []),
  remove: path => $.fs.remove(path),
  now: () => $.clock.now(),
})

const open = async ($: EngineInterface): Promise<{ store: Store; provider: string; session: string }> => {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const root = (await $.env.get('SOFTLANDING_HOME')) ?? `${home}/.softlanding`
  // People who use two accounts on one machine give each its own config folder.
  const configFolder = (await $.env.get('CLAUDE_CONFIG_DIR'))?.replace(/[^\w-]+/g, '_')
  return {
    store: openStore(engineIo($), root.replaceAll('\\', '/')),
    provider: configFolder ? `claude-${configFolder}` : 'claude',
    session: await $.session.id(),
  }
}

const isOver = (windows: readonly Window[]) => windows.some(w => w.percentUsed >= 100)

const kindOf = (label: string) =>
  label === '5-hour limit' ? 'five_hour' : label === 'Weekly · all models' ? 'seven_day' : label

/**
 * The desktop app knows the whole account: per-model windows, credits, and use on other devices.
 * It costs no tokens. Sessions take turns through the shared file.
 */
const pollAccount = async ($: EngineInterface) => {
  const { store, provider } = await open($)
  if ((await store.ageOf(provider, 'account')) < ACCOUNT_EVERY_MS - 5000) return
  const { content } = await $.mcp.call('ccd_session_mgmt', 'get_usage', {})
  const text = typeof content === 'string' ? content : content.map(b => ('text' in b ? b.text : '')).join('')
  const { plan } = JSON.parse(text)
  // Right after the Mac wakes the app has no numbers yet; the next check asks again.
  if (plan.status !== 'ok') return
  await store.report(provider, 'account', {
    windows: plan.windows.map((w: { label: string; percentUsed: number; resetsAt?: string }) => ({
      kind: kindOf(w.label),
      percentUsed: w.percentUsed,
      resetsAt: w.resetsAt,
    })),
    ...(plan.extraUsage?.spent === undefined
      ? {}
      : { spend: { spent: Number(plan.extraUsage.spent), currency: plan.extraUsage.currency } }),
  })
}

// This session's own progress. A reload starts it over, which costs one more save note at most.
/** Conversations that were told to save: `main`, or a subagent's id. */
const loops = new Map<string, Loop>()
const refusals = new Map<string, number>()
/** Set while this session is stopped: when its limit resets, or null where that is unknown. */
let stopped: { until: number | null } | null = null
let lastVerdict: Verdict | null = null
let model: string | undefined
/** A made-up limit in this session only, to see the guard work. */
let simulated: Window | undefined
/** One request may pass a stop, because only an answer brings new numbers in the terminal. */
let isRechecking = false
let lastCostUsd: number | null = null
let announced: Verdict['stage'] = 'ok'

const markStopped = (verdict: Verdict) => {
  stopped = { until: verdict.resetsAt === undefined ? null : Date.parse(verdict.resetsAt) }
}

/** No limit is close any more, by a reset or because the person changed a setting. */
const land = async ($: EngineInterface, settings: Settings) => {
  loops.clear()
  refusals.clear()
  await update($, continued, () => false)
  const isReset = stopped?.until != null && (await $.clock.now()) >= stopped.until
  stopped = null
  // Only a real reset may start work by itself, never a switch in another session.
  if (!isReset || !settings.isOn) return
  $.ui.toast('Softlanding: limit reset. This session can go on.')
  if (settings.autoResume) {
    // From a timer: a command that notices the reset may not submit a prompt itself.
    $.clock.after(1000, () => $.prompt.submit({ text: 'The usage limit has reset. Go on from your last handoff.' }))
  }
}

const goOn = async ($: EngineInterface) => {
  stopped = null
  await update($, continued, () => true)
}

const refresh = async ($: EngineInterface): Promise<Verdict> => {
  const { store, provider } = await open($)
  const seen = await store.look(provider, model, simulated)
  const { settings, verdict, windows } = seen
  lastVerdict = verdict
  const next: Light = {
    stage: verdict.stage,
    color: !settings.isOn
      ? 'inactive'
      : verdict.stage === 'stop'
        ? 'error'
        : verdict.stage === 'save' || windows.length === 0
          ? 'warning'
          : 'success',
    text: describe(seen),
    isOn: settings.isOn,
    isHidden: settings.isRowHidden,
    isContinued: await read($, continued),
    saveAt: settings.saveAt,
    stopAt: settings.stopAt,
    autoResume: settings.autoResume,
    credits: settings.credits?.amount ?? null,
  }
  if (JSON.stringify(await read($, light)) !== JSON.stringify(next)) await update($, light, () => next)

  if (verdict.stage !== announced) {
    announced = verdict.stage
    if (verdict.stage === 'ok') await land($, settings)
  }
  return verdict
}

const act = async ($: EngineInterface, words: string) => {
  const { store, provider } = await open($)
  const text = await runCommand(store, provider, words)
  if (text.startsWith('Not changed') || words === 'hide') $.ui.toast(text)
  await refresh($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'softlanding',
      description: 'Usage limits: save work, stop, allow credits, resume',
      argumentHint: '[on|off|save 90|stop 95|credits 10|resume on|continue|recheck|simulate 96|show|hide]',
    })
    $.clock.every(REFRESH_MS, () => refresh($))
    // Only the desktop app has this server. A terminal session has the engine's own readings.
    if ((await $.tool.list()).some(t => t.name === 'mcp__ccd_session_mgmt__get_usage')) {
      $.clock.every(ACCOUNT_CHECK_MS, () => pollAccount($))
      void pollAccount($)
    }
    void refresh($)
    void open($).then(({ store, provider }) => store.tidy(provider))

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    // Other figures change too; only a new reading may count as new.
    if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) {
      const { store, provider, session } = await open($)
      await store.report(provider, session, { windows: [...e.rateLimits] })
    }
    return next(e)
  })

  // Every model request passes here, those of subagents, loops and background wakeups too.
  on('turn.step', async function* ($, e, next) {
    const { store, provider, session } = await open($)
    const { verdict, settings, windows } = await store.look(provider, e.model, simulated)
    const key = e.agentId ?? 'main'
    // The row, the prompt and the reset follow the main conversation, whatever model a subagent uses.
    if (key === 'main') {
      model = e.model
      lastVerdict = verdict
    }
    const loop = loops.get(key)
    const isRecheck = isRechecking && key === 'main'
    if (isRecheck) isRechecking = false
    const answer = isRecheck ? 'go' : gate(verdict.stage, loop, e.turnId, await read($, continued))

    if (answer === 'refuse') {
      const text = refusal(verdict, HELP)
      const count = (refusals.get(e.turnId) ?? 0) + 1
      refusals.set(e.turnId, count)
      if (key === 'main') markStopped(verdict)
      if (count === 1 && key === 'main') void $.ui.notify(text, { title: 'Softlanding' })
      // A Stop hook can send a stopped turn round again and again.
      if (count >= REFUSALS_BEFORE_ABORT && key === 'main') await $.turn.abort({ turnId: e.turnId })
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    }

    if (answer === 'tell') {
      loops.set(key, { turnId: e.turnId, steps: 1 })
      await $.session.append({
        message: { type: 'user', content: [{ type: 'text', text: saveNote(verdict) }] },
        ...(e.agentId === undefined ? {} : { agentId: e.agentId }),
      })
      if (key === 'main') void $.ui.notify('Limit close. This session saves its work and stops.', { title: 'Softlanding' })
    } else if (loop !== undefined) {
      loops.set(key, { ...loop, steps: loop.steps + 1 })
    }

    lastCostUsd ??= (await $.session.usage()).cost?.usd ?? 0
    const response = yield* next(e)

    // Counted with credits off too: otherwise plan usage from before would count as credits later.
    const costUsd = (await $.session.usage()).cost?.usd ?? 0
    const added = costUsd - lastCostUsd
    lastCostUsd = costUsd
    if (settings.credits !== null && added > 0 && isOver(windowsFor(windows, e.model))) {
      await store.addEstimate(session, added)
    }
    return response
  }).catch(async function* ($, e, next) {
    if (!next.called && lastVerdict?.stage === 'stop') {
      const text = refusal(lastVerdict, HELP)
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    $.ui.toast(`Softlanding could not check the limit: ${next.error.message ?? next.error.kind}`)
    return yield* next(e)
  })

  // A summary of a long conversation is one of the largest requests there is.
  on('session.compact', async ($, e, next) => {
    const { store, provider } = await open($)
    const { verdict } = await store.look(provider, model, simulated)
    return verdict.stage === 'stop' ? { skip: refusal(verdict, HELP) } : next(e)
  }).catch(($, e, next) =>
    !next.called && lastVerdict?.stage === 'stop' ? { skip: refusal(lastVerdict, HELP) } : next(e),
  )

  // The save phase is for saving: work started now would be cut off.
  on('tool.call', { tool: ['Agent', 'Workflow', 'ScheduleWakeup', 'CronCreate'] }, async ($, e, next) => {
    if (!loops.has(e.agentId ?? 'main') || (await read($, continued))) return next(e)
    return { deny: 'Softlanding: the usage limit is close. Save your work and end your turn instead.' }
  })

  on('prompt.submit', async ($, e, next) => {
    const { store, provider } = await open($)
    const { verdict } = await store.look(provider, model, simulated)
    const isSaved = verdict.stage === 'save' && loops.has('main') && !(await read($, continued))
    if (isRechecking || (verdict.stage !== 'stop' && !isSaved)) return next(e)
    markStopped(verdict)
    return {
      drop: refusal(
        verdict,
        isSaved ? `Work is saved. /softlanding continue goes on until the hard stop.` : HELP,
      ),
    }
  }).catch(($, e, next) =>
    !next.called && lastVerdict?.stage === 'stop' ? { drop: refusal(lastVerdict, HELP) } : next(e),
  )

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && loops.get('main')?.turnId === e.turnId && e.answer !== '') {
      if (lastVerdict !== null) markStopped(lastVerdict)
      const { store, session } = await open($)
      if (!refusals.has(e.turnId)) $.ui.toast(`Handoff saved: ${await store.saveHandoff(session, e.answer)}`)
    }
    return done
  })

  on('command.run', { command: 'softlanding' }, async ($, e) => {
    const { store, provider } = await open($)
    const words = e.args.trim()
    if (words === 'continue') {
      await goOn($)
      await refresh($)
      return { text: 'This session goes on until the hard stop.' }
    }
    if (words === 'continue off') {
      loops.clear()
      await update($, continued, () => false)
    }
    if (words === 'recheck') {
      isRechecking = true
      return { text: 'Your next prompt sends one request to read the limits again. If the limit is really used up, that one request can cost credits.' }
    }
    const percent = words.match(/^simulate (off|\d{1,3})%?$/)?.[1]
    if (percent !== undefined) {
      simulated = percent === 'off' ? undefined : { kind: 'simulated limit', percentUsed: Number(percent) }
      await refresh($)
      return {
        text: simulated ? `This session now acts as if ${percent}% were used. End it with /softlanding simulate off.` : 'Simulation ended.',
      }
    }
    const text = await runCommand(store, provider, words)
    await refresh($)
    if (words === '') {
      const opened = await $.ui.open({ id: PANE, title: 'Softlanding' })
      if (!opened.isPlaced) return { text: `${text}\n\n${await runCommand(store, provider, 'help')}\n${SESSION_USAGE}` }
    }
    return { text }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, light)
    // A hidden row comes back when the guard acts, so nobody wonders why a session stopped.
    if (shown === null || e.props.hasSurvey || (shown.isHidden && shown.stage === 'ok')) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      <Box gap="sm">
        <Text color={shown.color}>●</Text>
        <Text dimColor>{shown.text}</Text>
        {shown.stage === 'save' && !shown.isContinued && (
          <Button key="continue" label="Continue" onPress={() => goOn($)} />
        )}
        <Button key="toggle" label={shown.isOn ? 'Turn off' : 'Turn on'} onPress={() => act($, shown.isOn ? 'off' : 'on')} />
        {!shown.isHidden && <Button key="hide" label="×" plain onPress={() => act($, 'hide')} />}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const shown = await read($, light)
    if (shown === null) return <Text dimColor>Reading limits…</Text>
    const { saveAt, stopAt, credits } = shown
    const step = (key: string, name: string, value: string, less: string, more: string) => (
      <Box gap="sm" justifyContent="space-between">
        <Text>{name}</Text>
        <Box gap="sm">
          <Button key={`${key}-less`} label="−" onPress={() => act($, less)} />
          <Text bold>{value}</Text>
          <Button key={`${key}-more`} label="+" onPress={() => act($, more)} />
        </Box>
      </Box>
    )
    const toggle = (key: string, name: string, isOn: boolean, words: string) => (
      <Box gap="sm" justifyContent="space-between">
        <Text>{name}</Text>
        <Button key={key} label={isOn ? 'On' : 'Off'} onPress={() => act($, `${words}${isOn ? 'off' : 'on'}`)} />
      </Box>
    )

    return (
      <Box flexDirection="column" gap="sm">
        <Box gap="sm">
          <Text color={shown.color}>●</Text>
          <Text>{shown.text}</Text>
        </Box>
        {toggle('guard', 'Guard', shown.isOn, '')}
        {step('save', 'Save work at', `${saveAt}%`, `save ${saveAt - 1}`, `save ${saveAt + 1}`)}
        {step('stop', 'Stop everything at', `${stopAt}%`, `stop ${stopAt - 1}`, `stop ${stopAt + 1}`)}
        {step(
          'credits',
          'Credits after the limit',
          credits === null ? 'none' : `${credits}`,
          credits === null ? 'credits off' : 'credits -5',
          credits === null ? 'credits 5' : 'credits +5',
        )}
        {toggle('resume', 'Go on after the reset', shown.autoResume, 'resume ')}
        <Text dimColor>Applies to every session on this computer.</Text>
      </Box>
    )
  })
}
