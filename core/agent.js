// What a coding agent may change by itself. Stricter limits are free; anything looser needs the
// person, because a text the agent has read somewhere could be asking for it.

import { runFor } from './command.js'
import { limitsFor } from './policy.js'
import { openStore } from './store.js'

/** @typedef {import('./store.js').Io} Io */

/** The same files, but changes stay in memory. @param {Io} io @returns {Io} */
const rehearsal = io => {
  /** @type {Map<string, string | null>} */
  const changed = new Map()
  return {
    ...io,
    read: async path => (changed.has(path) ? (changed.get(path) ?? null) : io.read(path)),
    write: async (path, text) => void changed.set(path, text),
    remove: async path => void changed.set(path, null),
  }
}

/** @typedef {Awaited<ReturnType<ReturnType<typeof openStore>['look']>>} Seen */

/** @param {Seen} before @param {Seen} after */
const isLooser = (before, after) => {
  const [old, next] = [before.settings, after.settings]
  // Windows without a reading yet count too, and `other` stands for the general limit.
  const windows = [...before.windows, ...['five_hour', 'seven_day', 'other'].map(kind => ({ kind, percentUsed: 0 }))]
  const isLimitRaised = windows.some(window => {
    const [was, is] = [limitsFor(old, window, before.allowances), limitsFor(next, window, after.allowances)]
    return is.stopAt > was.stopAt || is.saveAt > was.saveAt || (was.isOwn && !is.isOwn)
  })
  const isCreditRaised =
    next.credits !== null &&
    (old.credits === null || next.credits.amount > old.credits.amount || next.credits.setAt !== old.credits.setAt)
  const isBudgetRaised =
    old.dailyBudgetUsd !== null && (next.dailyBudgetUsd === null || next.dailyBudgetUsd > old.dailyBudgetUsd)
  return (
    (old.isOn && !next.isOn) ||
    (!before.isSaveSkipped && after.isSaveSkipped) ||
    (!old.autoResume && next.autoResume) ||
    isLimitRaised ||
    isCreditRaised ||
    isBudgetRaised
  )
}

/**
 * Tries a command without changing anything.
 * @param {Io} io
 * @param {string} root
 * @param {string} session
 * @param {string} provider
 * @param {string} words
 * @returns {Promise<{ text: string, isLooser: boolean }>}
 */
export const rehearse = async (io, root, session, provider, words) => {
  const trial = rehearsal(io)
  const look = async () =>
    Promise.all([openStore(trial, root).look(provider), openStore(trial, root, session).look(provider)])
  const before = await look()
  const text = await runFor(trial, root, session, provider, words)
  const after = await look()
  return { text, isLooser: before.some((seen, i) => isLooser(seen, /** @type {Seen} */ (after[i]))) }
}
