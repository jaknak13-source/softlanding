// The words a person types, the same in every harness.

import { creditsUsed, windowName } from './policy.js'

/** @typedef {import('./store.js').Store} Store */

const DAY_MS = 86_400_000

export const USAGE = [
  'on | off             switch the guard',
  'save <percent>       tell sessions to save their work (default 90)',
  'stop <percent>       refuse every further request (default 95)',
  'credits <amount|off> allow this much in usage credits after the limit',
  'credits +5 | -5      change the budget, keep what is used',
  'budget <usd|off>     daily limit for harnesses without plan limits (OpenCode)',
  'resume on | off      go on by itself after the reset',
  'continue [off]       skip the save phase until the reset (at most a day)',
  'show | hide          the status row',
].join('\n')

/** @param {Awaited<ReturnType<Store['look']>>} seen */
export const describe = ({ settings, windows, credits, isSaveSkipped, verdict }) => {
  if (!settings.isOn) return 'Softlanding off'
  if (windows.length === 0) return 'Softlanding · no usage reported yet, not guarding'
  const usage = windows
    .map(w => `${windowName(w.kind).replace(' limit', '')} ${Math.floor(w.percentUsed)}%`)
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
          : `saves at ${settings.saveAt}%, stops at ${settings.stopAt}%`
  return `Softlanding · ${usage}${budget} · ${plan}`
}

/**
 * @param {Store} store
 * @param {string} provider
 * @param {string} text what follows the command's name
 * @returns {Promise<string>}
 */
export const runCommand = async (store, provider, text) => {
  const [word = 'status', value] = text.trim().split(/\s+/).filter(Boolean)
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
    const { settings, windows, verdict } = await store.look(provider)
    if (verdict.stage !== 'save') return 'Not changed. No session is in the save phase.'
    // The first reset, so that a full week does not take the save phase from every 5-hour window.
    const resets = windows.filter(w => w.percentUsed >= settings.saveAt).map(w => Date.parse(w.resetsAt ?? ''))
    const until = Math.min(Date.now() + DAY_MS, ...resets.filter(reset => !Number.isNaN(reset)))
    await store.saveSettings({ skipSaveUntil: { ...skipSaveUntil, [provider]: until } })
    return 'Sessions go on until the hard stop.'
  }
  if (word === 'resume' && (value === 'on' || value === 'off')) {
    await store.saveSettings({ autoResume: value === 'on' })
    return value === 'on' ? 'Stopped sessions go on by themselves after the reset.' : 'Stopped sessions wait for you.'
  }
  if (word === 'save' || word === 'stop') {
    const percent = Number(value?.replace('%', ''))
    const known = await store.loadSettings()
    const next = { saveAt: known.saveAt, stopAt: known.stopAt, [word === 'save' ? 'saveAt' : 'stopAt']: percent }
    if (!(next.saveAt >= 1 && next.saveAt < next.stopAt && next.stopAt <= 100)) {
      return `Not changed. Save must be below stop, both from 1 to 100. Now: save ${known.saveAt}%, stop ${known.stopAt}%.`
    }
    await store.saveSettings(next)
    return state()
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
