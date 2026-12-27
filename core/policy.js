// The rules, without any file or engine access. The Claude Code mod, the Codex hook and the
// OpenCode plugin all decide through these functions.

/**
 * @typedef {{ kind: string, percentUsed: number, resetsAt?: string }} Window
 * @typedef {{ spent: number, currency: string }} Spend
 * @typedef {{ updatedAt: number, windows: Window[], spend?: Spend }} Reading
 * @typedef {{ amount: number, spentAtStart: number | null, setAt: number }} CreditBudget
 * @typedef {{ isOn: boolean, saveAt: number, stopAt: number, autoResume: boolean, isRowHidden: boolean,
 *   credits: CreditBudget | null, dailyBudgetUsd: number | null, skipSaveUntil: Record<string, number> }} Settings
 * @typedef {'ok' | 'save' | 'stop'} Stage
 * @typedef {{ stage: Stage, cause: string, percentUsed: number, resetsAt?: string }} Verdict
 * @typedef {{ turnId: string, steps: number }} Loop
 */

/** @type {Settings} */
export const DEFAULTS = {
  isOn: true,
  saveAt: 90,
  stopAt: 95,
  autoResume: false,
  isRowHidden: false,
  credits: null,
  dailyBudgetUsd: null,
  skipSaveUntil: {},
}

/** Model requests a conversation may use to save its work once it has been told to. */
export const SAVE_STEPS = 15

/** No plan window is longer than a week, so nothing older counts. */
export const READING_KEPT_MS = 8 * 86_400_000
const SAME_WINDOW_MS = 60_000
const REPORT_LAG_MS = 5 * 60_000

const isPercent = (/** @type {unknown} */ n) => typeof n === 'number' && n >= 1 && n <= 100
const isAmount = (/** @type {unknown} */ n) => typeof n === 'number' && Number.isFinite(n) && n > 0

/**
 * Unknown or broken values fall back to the defaults, so a damaged file never switches the guard off.
 * @param {string | null} text
 * @returns {Settings}
 */
export const parseSettings = text => {
  let raw
  try {
    raw = JSON.parse(text ?? '{}')
  } catch {
    return DEFAULTS
  }
  if (raw === null || typeof raw !== 'object') return DEFAULTS
  const areLimitsValid = isPercent(raw.saveAt) && isPercent(raw.stopAt) && raw.saveAt < raw.stopAt
  return {
    isOn: raw.isOn !== false,
    saveAt: areLimitsValid ? raw.saveAt : DEFAULTS.saveAt,
    stopAt: areLimitsValid ? raw.stopAt : DEFAULTS.stopAt,
    autoResume: raw.autoResume === true,
    isRowHidden: raw.isRowHidden === true,
    credits: isAmount(raw.credits?.amount) ? raw.credits : null,
    dailyBudgetUsd: isAmount(raw.dailyBudgetUsd) ? raw.dailyBudgetUsd : null,
    skipSaveUntil: Object.fromEntries(Object.entries(raw.skipSaveUntil ?? {}).filter(([, until]) => isAmount(until))),
  }
}

/**
 * Drops what is not a window, so one bad entry from another program cannot disable the guard.
 * @param {unknown} value
 * @returns {value is Window}
 */
export const isWindow = value =>
  value !== null &&
  typeof value === 'object' &&
  'kind' in value &&
  typeof value.kind === 'string' &&
  'percentUsed' in value &&
  Number.isFinite(value.percentUsed)

/**
 * When a window ends. One without a readable date counts until its source reports again: a stopped
 * tool sends nothing new, and that must not look like a reset.
 * @param {Window} window
 * @param {number} updatedAt
 */
export const endOf = (window, updatedAt) => {
  const reset = Date.parse(window.resetsAt ?? '')
  return Number.isNaN(reset) ? updatedAt + READING_KEPT_MS : reset
}

/**
 * One value per window from the readings of all sessions. A clearly newer reading always counts:
 * providers reset limits early, and people switch accounts. Of readings close together the later
 * window counts, then the higher value, because sessions report with some delay.
 * @param {Reading[]} readings
 * @param {number} now
 * @returns {Window[]}
 */
export const mergeWindows = (readings, now) => {
  /** @type {Map<string, { window: Window, reset: number, updatedAt: number }>} */
  const merged = new Map()
  for (const { updatedAt, windows } of [...readings].sort((a, b) => a.updatedAt - b.updatedAt)) {
    for (const window of windows) {
      const reset = endOf(window, updatedAt)
      if (reset <= now) continue
      const known = merged.get(window.kind)
      const isClearlyNewer = known === undefined || updatedAt - known.updatedAt > REPORT_LAG_MS
      const areUndated = [window, known?.window].every(w => Number.isNaN(Date.parse(w?.resetsAt ?? '')))
      const isSameWindow = known !== undefined && (areUndated || Math.abs(reset - known.reset) <= SAME_WINDOW_MS)
      const isLaterWindow = known !== undefined && !isSameWindow && reset > known.reset
      if (isClearlyNewer || isLaterWindow || (isSameWindow && window.percentUsed > known.window.percentUsed)) {
        merged.set(window.kind, { window, reset, updatedAt })
      }
    }
  }
  return [...merged.values()].map(({ window }) => window)
}

/**
 * A weekly limit of one model, such as `Weekly · Fable`, concerns only requests to that model.
 * @param {Window[]} windows
 * @param {string | undefined} model
 */
export const windowsFor = (windows, model) =>
  windows.filter(({ kind }) => {
    const name = kind.match(/^Weekly · (.+)$/)?.[1]
    return name === undefined || (model !== undefined && model.toLowerCase().includes(name.toLowerCase()))
  })

/**
 * Credits used since the budget was set. The account's own figure and the local estimate can both
 * lag, so the higher one counts.
 * @param {CreditBudget} budget
 * @param {Spend | undefined} spend
 * @param {number} estimate
 */
export const creditsUsed = (budget, spend, estimate) => {
  if (spend === undefined || budget.spentAtStart === null) return estimate
  // A lower total than at the start means the month rolled over.
  const billed = spend.spent >= budget.spentAtStart ? spend.spent - budget.spentAtStart : spend.spent
  return Math.max(billed, estimate)
}

/**
 * @param {Settings} settings
 * @param {number} percentUsed
 * @returns {Stage}
 */
const stageAt = (settings, percentUsed) =>
  percentUsed >= settings.stopAt ? 'stop' : percentUsed >= settings.saveAt ? 'save' : 'ok'

/**
 * @param {Settings} settings
 * @param {Window[]} windows
 * @param {{ spend?: Spend, estimate: number }} credits
 * @returns {Verdict}
 */
export const judge = (settings, windows, credits) => {
  const highest = windows.reduce(
    (/** @type {Window | undefined} */ top, w) => (top === undefined || w.percentUsed > top.percentUsed ? w : top),
    undefined,
  )
  if (highest === undefined || !settings.isOn) return { stage: 'ok', cause: 'no limit near', percentUsed: 0 }
  const plan = {
    stage: stageAt(settings, highest.percentUsed),
    cause: windowName(highest.kind),
    percentUsed: highest.percentUsed,
    resetsAt: highest.resetsAt,
  }
  if (plan.stage === 'ok' || settings.credits === null) return plan
  // A credit budget is permission to pass the plan limit, so the budget decides from here on.
  const percentUsed =
    (creditsUsed(settings.credits, credits.spend, credits.estimate) / settings.credits.amount) * 100
  const stage = stageAt(settings, percentUsed)
  // Used up: back to the plan's own limits. The budget only ever loosens them.
  if (stage === 'stop' && plan.stage === 'save') return plan
  return { ...plan, stage, cause: 'credit budget', percentUsed }
}

/**
 * What one conversation (the main one or a subagent) may do with its next model request.
 * @param {Stage} stage
 * @param {Loop | undefined} loop set once the conversation was told to save
 * @param {string} turnId
 * @param {boolean} isContinued the person chose to go on until the hard stop
 * @returns {'go' | 'tell' | 'refuse'}
 */
export const gate = (stage, loop, turnId, isContinued) => {
  if (stage === 'ok') return 'go'
  if (stage === 'stop') return 'refuse'
  if (isContinued) return 'go'
  if (loop === undefined) return 'tell'
  return loop.turnId === turnId && loop.steps < SAVE_STEPS ? 'go' : 'refuse'
}

/** @param {string} kind */
export const windowName = kind =>
  kind === 'five_hour' ? '5-hour limit' : kind === 'seven_day' ? 'weekly limit' : kind

/** @param {Verdict} verdict */
const situation = ({ cause, percentUsed, resetsAt }) =>
  `${cause} at ${Math.floor(percentUsed)}%${resetsAt === undefined ? '' : `, resets ${resetsAt}`}`

/** @param {Verdict} verdict */
export const saveNote = verdict =>
  [
    `Softlanding: ${situation(verdict)}. Work stops soon, so save it now.`,
    'Finish only the edit you are in the middle of and leave files in a working state.',
    'Start no new task, subagent, workflow, loop or long command.',
    'Stop subagents and loops you started once they have handed back what they have.',
    'Do not commit, push or delete anything unless you were already told to.',
    'Then end your turn with a short handoff: what is done, what is not, which files changed, the exact next step.',
  ].join('\n')

/**
 * @param {Verdict} verdict
 * @param {string} help how to go on, in the words of the harness
 */
export const refusal = (verdict, help) =>
  `Softlanding stopped this session: ${situation(verdict)}. ${help}`
