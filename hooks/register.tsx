import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { rehearse } from '../core/agent.js'
import { SESSION_USAGE, USAGE, describe, runFor } from '../core/command.js'
import { gate, limitsFor, refusal, saveNote, windowsFor } from '../core/policy.js'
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

const EXTRA_USAGE = [
  SESSION_USAGE,
  'recheck              let one request pass to read the limits again',
  'simulate 96 | off    act as if 96% were used, in this session only',
].join('\n')

const TOOL = 'mcp__softlanding__limits'
const ALLOW = 'Allow'
const TOOL_DESCRIPTION = [
  'Shows and changes the usage limits at which Softlanding makes sessions save their work and stop.',
  'Use it when the person asks for a limit, a credit budget or a different setup. Never loosen a limit on your own idea.',
  'Stricter settings apply at once; looser ones ask the person first. Percentages are of the whole plan, not of one session.',
  'Commands:',
  'status               the usage and the limits in force',
  USAGE,
  SESSION_USAGE,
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

type Opened = { store: Store; provider: string; session: string; run: (words: string, isAgreed?: boolean) => Promise<string>; rehearse: (words: string) => ReturnType<typeof rehearse> }

const open = async ($: EngineInterface): Promise<Opened> => {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const root = (await $.env.get('SOFTLANDING_HOME')) ?? `${home}/.softlanding`
  // People who use two accounts on one machine give each its own config folder.
  const configFolder = (await $.env.get('CLAUDE_CONFIG_DIR'))?.replace(/[^\w-]+/g, '_')
  const provider = configFolder ? `claude-${configFolder}` : 'claude'
  const session = await $.session.id()
  const files = [engineIo($), root.replaceAll('\\', '/'), session] as const
  return {
    store: openStore(...files),
    provider,
    session,
    run: (words, isAgreed) => runFor(...files, provider, words, isAgreed),
    rehearse: words => rehearse(...files, provider, words),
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
  const { settings, verdict, windows, allowances, hasOwnLimits } = seen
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
    weeklyStopAt: settings.windowStops.seven_day ?? null,
    fiveHourStopAt: settings.windowStops.five_hour ?? null,
    hasAllowance: windows.some(w => limitsFor(settings, w, allowances).hasAllowance),
    hasOwnLimits,
  }
  if (JSON.stringify(await read($, light)) !== JSON.stringify(next)) await update($, light, () => next)

  if (verdict.stage !== announced) {
    announced = verdict.stage
    if (verdict.stage === 'ok') await land($, settings)
  }
  return verdict
}

const act = async ($: EngineInterface, words: string) => {
  const { run } = await open($)
  // The pane shows this session's own limits where it has some, so its buttons change those.
  const isOwn = (await read($, light))?.hasOwnLimits === true && /^(save|stop) /.test(words)
  const text = await run(isOwn ? `session ${words}` : words)
  if (text.startsWith('Not changed') || words === 'hide' || words.startsWith('stop after')) $.ui.toast(text)
  await refresh($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'softlanding',
      description: 'Usage limits: save work, stop, allow credits, resume',
      argumentHint: '[on|off|save 90|stop 95|stop weekly 50|stop after 20|credits 10|resume on|continue|recheck|simulate 96|show|hide]',
    })
    await $.tool.register({
      name: 'limits',
      title: 'Usage limits',
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string', description: 'One command, such as "status" or "session stop 50"' } },
        required: ['command'],
        additionalProperties: false,
      },
      searchHint: 'usage limit, stop at percent, credits, budget, softlanding settings',
      whenToUse: 'The person wants to see or change when sessions save their work, stop, or may use credits.',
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
    const { run } = await open($)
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
    const text = await run(words)
    await refresh($)
    if (words === '') {
      const opened = await $.ui.open({ id: PANE, title: 'Softlanding' })
      if (!opened.isPlaced) return { text: `${text}\n\n${USAGE}\n${EXTRA_USAGE}` }
    }
    return { text }
  })

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const words = String((e as { command?: unknown }).command ?? '').trim()
    // Shown to the person below, so nothing but the plain words of a command may be in it.
    if (!/^[\w+.% -]{1,40}$/.test(words)) return { deny: `Not a command. Use one of:\n${USAGE}\n${SESSION_USAGE}` }
    const { run, rehearse } = await open($)
    const trial = await rehearse(words)
    if (trial.isLooser) {
      const refused = `Not changed. This loosens the limits, so the person has to agree or type: /softlanding ${words}`
      try {
        const answer = await $.ui.ask(`Loosen the usage limits with "${words}"? ${trial.text.split('\n')[0]}`, [ALLOW, 'Keep the limits'])
        if (answer !== ALLOW) return { deny: refused }
      } catch {
        return { deny: refused } // Dismissed, or nobody is there to ask.
      }
      // Usage may have moved while the question was open, and `stop after` counts from now.
      if ((await rehearse(words)).text !== trial.text) return { deny: 'Not changed. The usage moved while the person was asked. Try again.' }
    }
    const text = await run(words, trial.isLooser)
    await refresh($)
    return { result: text }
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
    /** One window's own limit, in steps of 5; at the general one it is off again. */
    const ownStop = (word: string, name: string, own: number | null) => {
      const now = own ?? stopAt
      return step(
        word,
        name,
        own === null ? 'same' : `${own}%`,
        `stop ${word} ${Math.max(2, now - 5)}`,
        now <= stopAt && now + 5 >= stopAt ? `stop ${word} off` : `stop ${word} ${Math.min(100, now + 5)}`,
      )
    }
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
        {ownStop('weekly', 'Weekly limit', shown.weeklyStopAt)}
        {ownStop('5h', '5-hour limit', shown.fiveHourStopAt)}
        <Box gap="sm" justifyContent="space-between">
          <Text>{shown.hasAllowance ? 'Stops early, until the reset' : 'Stop after using only'}</Text>
          <Box gap="sm">
            <Button key="after-10" label="10% more" onPress={() => act($, 'stop after 10')} />
            <Button key="after-25" label="25% more" onPress={() => act($, 'stop after 25')} />
            {shown.hasAllowance && <Button key="after-off" label="Off" onPress={() => act($, 'stop after off')} />}
          </Box>
        </Box>
        {step(
          'credits',
          'Credits after the limit',
          credits === null ? 'none' : `${credits}`,
          credits === null ? 'credits off' : 'credits -5',
          credits === null ? 'credits 5' : 'credits +5',
        )}
        {toggle('resume', 'Go on after the reset', shown.autoResume, 'resume ')}
        {shown.hasOwnLimits ? (
          <Box gap="sm" justifyContent="space-between">
            <Text dimColor>Save and stop apply to this session only.</Text>
            <Button key="own-off" label="Use the usual limits" onPress={() => act($, 'session off')} />
          </Box>
        ) : (
          <Text dimColor>Applies to every session on this computer.</Text>
        )}
      </Box>
    )
  })
}
