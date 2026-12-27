// The words a person types, the same in every harness.

import { creditsUsed, limitsFor, windowName } from './policy.js'

import { openStore } from './store.js'

/** @typedef {import('./store.js').Store} Store */

const DAY_MS = 86_400_000
/** @type {Record<string, string>} */
const WINDOWS = { weekly: 'seven_day', week: 'seven_day', '5h': 'five_hour', '5-hour': 'five_hour' }

/** @param {string} kind */
const shortName = kind => windowName(kind).replace(' limit', '')

/** @param {string | undefined} text 20 and 20%, but not an empty word */
const percentIn = text => (/^\d+(\.\d+)?%?$/.test(text ?? '') ? parseFloat(text ?? '') : NaN)

export const USAGE = [
  'on | off             switch the guard',
  'save <percent>       tell sessions to save their work (default 90)',
  'stop <percent>       refuse every further request (default 95), save moves along',
  'stop weekly 50 | off a limit of its own for the weekly window, or 5h',
  'stop after 20 | off  stop once 20% more is used, until the reset',
  'credits <amount|off> allow this much in usage credits after the limit',
  'credits +5 | -5      change the budget, keep what is used',
  'budget <usd|off>     daily limit for harnesses without plan limits (OpenCode)',
  'resume on | off      go on by itself after the reset',
  'continue [off]       skip the save phase until the reset (at most a day)',
  'show | hide          the status row',
].join('\n')

/** @param {Awaited<ReturnType<Store['look']>>} seen */
export const describe = ({ settings, windows, credits, isSaveSkipped, allowances, hasOwnLimits, verdict }) => {
  if (!settings.isOn) return 'Softlanding off'
  if (windows.length === 0) return 'Softlanding · no usage reported yet, not guarding'
  const usage = windows
    .map(w => `${shortName(w.kind)} ${Math.floor(w.percentUsed)}%`)
    .join(' · ')
  const budget =
    settings.credits === null
      ? ''
      : ` · credits ${creditsUsed(settings.credits, credits.spend, credits.estimate).toFixed(2)} of ${settings.credits.amount}`
  const plan =
    verdict.stage === 'stop'
      ? 'stopped'
      : verdict.stage === 'save'
        ? 'saving work'
        : isSaveSkipped
          ? `save phase skipped, stops at ${settings.stopAt}%`
          : [
              `saves at ${settings.saveAt}%, stops at ${settings.stopAt}%`,
              ...windows
                .map(w => ({ name: shortName(w.kind), stopAt: limitsFor(settings, w, allowances).stopAt }))
                .filter(w => w.stopAt !== settings.stopAt)
                .map(w => `${w.name} stops at ${w.stopAt}%`),
            ].join(' · ')
  return `Softlanding · ${usage}${budget} · ${plan}${hasOwnLimits ? ' · limits of this session' : ''}`
}

/**
 * `stop after 20`: 20 percentage points more than now, for every window that has a reading.
 * @param {Store} store
 * @param {string} provider
 * @param {string | undefined} amount
 */
const stopAfter = async (store, provider, amount) => {
  const { allowances } = await store.loadSettings()
  if (amount === 'off') {
    await store.saveSettings({ allowances: { ...allowances, [provider]: {} } })
    return 'No extra limit. The usual limits apply.'
  }
  const points = percentIn(amount)
  if (!(points >= 1 && points <= 100)) return 'Not changed. Use a percentage such as stop after 20, or stop after off.'
  const { settings, windows } = await store.look(provider)
  if (windows.length === 0) return 'Not changed. No usage is reported yet, so there is nothing to count from.'
  const added = Object.fromEntries(
    windows.map(({ kind, percentUsed, resetsAt }) => [kind, { stopAt: percentUsed + points, points, ...(resetsAt === undefined ? {} : { resetsAt }) }]),
  )
  await store.saveSettings({ allowances: { ...allowances, [provider]: added } })
  const stops = windows.map(w => `${shortName(w.kind)} ${Math.floor(limitsFor(settings, w, [added]).stopAt)}%`)
  return `Stops at ${stops.join(' or ')}, whichever comes first. Each one lasts until that limit resets.`
}

/**
 * @param {Store} store
 * @param {string} provider
 * @param {string} text what follows the command's name
 * @returns {Promise<string>}
 */
export const runCommand = async (store, provider, text) => {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const [word = 'status', value = undefined, detail] = words
  const isWindow = value !== undefined && Object.hasOwn(WINDOWS, value)
  // A word too many may mean something else than what would be done.
  if (words.length > (word === 'stop' && (value === 'after' || isWindow) ? 3 : 2)) return USAGE
  const state = async () => describe(await store.look(provider))
  if (word === 'status' && value === undefined) return state()
  if ((word === 'on' || word === 'off') && value === undefined) {
    await store.saveSettings({ isOn: word === 'on' })
    return state()
  }
  if ((word === 'show' || word === 'hide') && value === undefined) {
    await store.saveSettings({ isRowHidden: word === 'hide' })
    return word === 'hide' ? 'Row hidden. The guard still runs, and the row returns when it acts.' : state()
  }
  if (word === 'continue' && (value === undefined || value === 'off')) {
    const { skipSaveUntil } = await store.loadSettings()
    if (value === 'off') {
      await store.saveSettings({ skipSaveUntil: { ...skipSaveUntil, [provider]: 0 } })
      return 'Sessions save their work before the limit again.'
    }
    const { settings, windows, allowances, verdict } = await store.look(provider)
    if (verdict.stage !== 'save') return 'Not changed. No session is in the save phase.'
    // The first reset, so that a full week does not take the save phase from every 5-hour window.
    const resets = windows
      .filter(w => w.percentUsed >= limitsFor(settings, w, allowances).saveAt)
      .map(w => Date.parse(w.resetsAt ?? ''))
    const until = Math.min(Date.now() + DAY_MS, ...resets.filter(reset => !Number.isNaN(reset)))
    await store.saveSettings({ skipSaveUntil: { ...skipSaveUntil, [provider]: until } })
    return 'Sessions go on until the hard stop.'
  }
  if (word === 'resume' && (value === 'on' || value === 'off')) {
    await store.saveSettings({ autoResume: value === 'on' })
    return value === 'on' ? 'Stopped sessions go on by themselves after the reset.' : 'Stopped sessions wait for you.'
  }
  if (word === 'stop' && value === 'after') return stopAfter(store, provider, detail)
  if (word === 'stop' && isWindow) {
    const kind = /** @type {string} */ (WINDOWS[value])
    const { windowStops } = await store.loadSettings()
    if (detail === 'off') {
      const { [kind]: _, ...others } = windowStops
      await store.saveSettings({ windowStops: others })
      return `The ${windowName(kind)} follows the general stop again.`
    }
    const percent = percentIn(detail)
    if (!(percent >= 2 && percent <= 100)) return `Not changed. Use a percentage from 2 to 100, such as stop ${value} 50, or stop ${value} off.`
    await store.saveSettings({ windowStops: { ...windowStops, [kind]: percent } })
    return `The ${windowName(kind)} now stops at ${percent}%.`
  }
  if (word === 'save' || word === 'stop') {
    const percent = percentIn(value)
    const known = await store.loadSettings()
    // The distance stays, so that `stop 50` leaves time to save and `stop 95` brings both back.
    const next =
      word === 'save'
        ? { saveAt: percent, stopAt: known.stopAt }
        : { saveAt: Math.max(1, percent - (known.stopAt - known.saveAt)), stopAt: percent }
    if (!(next.saveAt >= 1 && next.saveAt < next.stopAt && next.stopAt <= 100)) {
      return `Not changed. Save must be below stop, both from 1 to 100. Now: save ${known.saveAt}%, stop ${known.stopAt}%.`
    }
    await store.saveSettings(next)
    const note = known.credits === null ? '' : '\nThe credit budget still lets sessions pass this limit. Type credits off to stop here.'
    return `${await state()}${note}`
  }
  if (word === 'credits' && value !== undefined) {
    if (value === 'off' || value === '0') {
      await store.setCredits(null, provider)
      return 'No credits: sessions stop before the plan limit.'
    }
    const known = (await store.loadSettings()).credits
    if (/^[+-]\d/.test(value) && known !== null) {
      const changed = known.amount + Number(value)
      if (!Number.isFinite(changed)) return 'Not changed. Use an amount such as credits +5.'
      if (changed <= 0) return runCommand(store, provider, 'credits off')
      await store.saveSettings({ credits: { ...known, amount: changed } })
      return `Up to ${changed} in credits allowed. What is already used still counts.`
    }
    const amount = Number(value)
    if (!(Number.isFinite(amount) && amount > 0)) return 'Not changed. Use an amount such as credits 10, or credits off.'
    const { credits } = await store.setCredits(amount, provider)
    const source =
      credits?.spentAtStart === null
        ? 'counted from local cost estimates in US dollars'
        : 'counted from the amount your account reports'
    return `Up to ${amount} in credits allowed from now on, ${source}. The save and stop percentages apply to this budget.`
  }
  if (word === 'budget' && value !== undefined) {
    const amount = value === 'off' ? null : Number(value)
    if (amount !== null && !(Number.isFinite(amount) && amount > 0)) return 'Not changed. Use an amount such as budget 5, or budget off.'
    await store.saveSettings({ dailyBudgetUsd: amount })
    return amount === null ? 'No daily budget.' : `Daily budget: ${amount} US dollars.`
  }
  return USAGE
}

export const SESSION_USAGE = [
  'session stop 50      the same limits for this session only: stop, stop weekly, stop after, save',
  'session off          back to the limits of all sessions',
].join('\n')

/**
 * The commands inside one session, where some words can mean this session only.
 * @param {import('./store.js').Io} io
 * @param {string} root
 * @param {string} session
 * @param {string} provider
 * @param {string} text
 * @param {boolean} [isAgreed] false for an agent acting alone
 */
export const runFor = async (io, root, session, provider, text, isAgreed = true) => {
  const own = openStore(io, root, session, isAgreed)
  const [word = 'status', ...rest] = text.trim().split(/\s+/).filter(Boolean)
  if (word === 'status' && rest.length === 0) return runCommand(own, provider, 'status')
  if (word !== 'session') {
    const answer = await runCommand(openStore(io, root), provider, text)
    const isLimit = (word === 'stop' || word === 'save') && !answer.startsWith('Not changed')
    return isLimit && (await own.look(provider)).hasOwnLimits
      ? `${answer}\nThis session also has its own limits. Type session off to end them.`
      : answer
  }
  if (rest[0] === 'off' && rest.length === 1) {
    await own.dropOwnLimits()
    return 'This session follows the limits of all sessions again.'
  }
  if (rest[0] !== 'stop' && rest[0] !== 'save') return `Not changed.\n${SESSION_USAGE}`
  const answer = await runCommand(own, provider, rest.join(' '))
  if (answer === USAGE) return `Not changed.\n${SESSION_USAGE}`
  return answer.startsWith('Not changed') ? answer : `This session only: ${answer}`
}
