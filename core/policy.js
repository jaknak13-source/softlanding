// The rules, without any file or engine access. The Claude Code mod, the Codex hook and the
// OpenCode plugin all decide through these functions.

/**
 * @typedef {{ kind: string, percentUsed: number, resetsAt?: string }} Window
 * @typedef {{ spent: number, currency: string }} Spend
 * @typedef {{ updatedAt: number, windows: Window[], spend?: Spend }} Reading
 * @typedef {{ amount: number, spentAtStart: number | null, setAt: number }} CreditBudget
 * @typedef {{ isOn: boolean, saveAt: number, stopAt: number, autoResume: boolean, isRowHidden: boolean,
 *   credits: CreditBudget | null, dailyBudgetUsd: number | null, skipSaveUntil: Record<string, number>,
 *   windowStops: Record<string, number>, allowances: Record<string, Record<string, Allowance>> }} Settings
 * @typedef {{ stopAt: number, points: number, resetsAt?: string }} Allowance
 * @typedef {'ok' | 'save' | 'stop'} Stage
 * @typedef {{ stage: Stage, cause: string, percentUsed: number, resetsAt?: string, stopAt?: number }} Verdict
 *   `stopAt` is set where a limit made for this window decided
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
  windowStops: {},
  allowances: {},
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
    windowStops: Object.fromEntries(Object.entries(raw.windowStops ?? {}).filter(([, stopAt]) => isPercent(stopAt))),
    allowances: Object.fromEntries(
      Object.entries(raw.allowances ?? {}).map(([provider, windows]) => [
        provider,
        Object.fromEntries(Object.entries(windows ?? {}).filter(([, a]) => isAmount(a?.stopAt) && isAmount(a?.points))),
      ]),
    ),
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

/** @param {string | undefined} a @param {string | undefined} b */
const isSameReset = (a, b) => {
  const [first, second] = [Date.parse(a ?? ''), Date.parse(b ?? '')]
  if (Number.isNaN(first) || Number.isNaN(second)) return Number.isNaN(first) && Number.isNaN(second)
  return Math.abs(first - second) <= SAME_WINDOW_MS
}

/**
 * When one window saves and stops: its own limit or the general one, and at most what `stop after`
 * still allows. That allowance ends when the window it was given for resets. `isOwn` tells a limit
 * someone set for this window, which a credit budget does not lift.
 * @param {Settings} settings
 * @param {Window} window
 * @param {Record<string, Allowance>[]} [allowances] by window kind; the strictest one counts
 */
export const limitsFor = (settings, window, allowances = []) => {
  const gap = settings.stopAt - settings.saveAt
  const ownStop = settings.windowStops[window.kind]
  const stopAt = ownStop ?? settings.stopAt
  let limits = { saveAt: Math.max(1, stopAt - gap), stopAt, isOwn: ownStop !== undefined, hasAllowance: false }
  for (const allowance of allowances.flatMap(byKind => byKind[window.kind] ?? [])) {
    if (!isSameReset(allowance.resetsAt, window.resetsAt)) continue
    limits = {
      saveAt: Math.min(limits.saveAt, allowance.stopAt - Math.min(gap, allowance.points / 2)),
      stopAt: Math.min(limits.stopAt, allowance.stopAt),
      isOwn: true,
      hasAllowance: true,
    }
  }
  return limits
}

/**
 * The stricter of two sets of limits, for a session limit nobody agreed to: it may only take away.
 * @param {Settings} shared
 * @param {Pick<Settings, 'saveAt' | 'stopAt' | 'windowStops'>} own
 */
export const stricter = (shared, own) => {
  const kinds = [...new Set([...Object.keys(shared.windowStops), ...Object.keys(own.windowStops)])]
  const stopOf = (/** @type {typeof own} */ limits, /** @type {string} */ kind) => limits.windowStops[kind] ?? limits.stopAt
  return {
    saveAt: Math.min(shared.saveAt, own.saveAt),
    stopAt: Math.min(shared.stopAt, own.stopAt),
    windowStops: Object.fromEntries(kinds.map(kind => [kind, Math.min(stopOf(shared, kind), stopOf(own, kind))])),
  }
}

/** @param {{ saveAt: number, stopAt: number }} limits @param {number} percentUsed @returns {Stage} */
const stageAt = (limits, percentUsed) =>
  percentUsed >= limits.stopAt ? 'stop' : percentUsed >= limits.saveAt ? 'save' : 'ok'

const RANK = { ok: 0, save: 1, stop: 2 }

/** @param {Verdict | undefined} a @param {Verdict} b */
const worse = (a, b) =>
  a === undefined || RANK[b.stage] > RANK[a.stage] || (b.stage === a.stage && b.percentUsed > a.percentUsed) ? b : a

/**
 * @param {Settings} settings
 * @param {Window[]} windows
 * @param {{ spend?: Spend, estimate: number }} credits
 * @param {Record<string, Allowance>[]} [allowances]
 * @returns {Verdict}
 */
export const judge = (settings, windows, credits, allowances) => {
  /** @type {Verdict} */
  const none = { stage: 'ok', cause: 'no limit near', percentUsed: 0 }
  if (!settings.isOn) return none
  /** @type {Verdict | undefined} */
  let general
  /** @type {Verdict | undefined} */
  let own
  for (const window of windows) {
    const limits = limitsFor(settings, window, allowances)
    const verdict = {
      stage: stageAt(limits, window.percentUsed),
      cause: windowName(window.kind),
      percentUsed: window.percentUsed,
      resetsAt: window.resetsAt,
      ...(limits.isOwn ? { stopAt: limits.stopAt } : {}),
    }
    if (limits.isOwn) own = worse(own, verdict)
    else general = worse(general, verdict)
  }
  const plan = general === undefined ? undefined : withCredits(settings, general, credits)
  if (own === undefined) return plan ?? none
  return plan === undefined ? own : worse(plan, own)
}

/**
 * A credit budget is permission to pass the general limit, so the budget decides from there on. It
 * does not lift a limit someone set for one window.
 * @param {Settings} settings
 * @param {Verdict} plan
 * @param {{ spend?: Spend, estimate: number }} credits
 * @returns {Verdict}
 */
const withCredits = (settings, plan, credits) => {
  if (plan.stage === 'ok' || settings.credits === null) return plan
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
const situation = ({ cause, percentUsed, resetsAt, stopAt }) =>
  `${cause} at ${Math.floor(percentUsed)}%${stopAt === undefined ? '' : `, set to stop at ${stopAt}%`}${resetsAt === undefined ? '' : `, resets ${resetsAt}`}`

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
