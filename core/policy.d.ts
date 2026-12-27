export type Window = {
    kind: string;
    percentUsed: number;
    resetsAt?: string;
};
export type Spend = {
    spent: number;
    currency: string;
};
export type Reading = {
    updatedAt: number;
    windows: Window[];
    spend?: Spend;
};
export type CreditBudget = {
    amount: number;
    spentAtStart: number | null;
    setAt: number;
};
export type Settings = {
    isOn: boolean;
    saveAt: number;
    stopAt: number;
    autoResume: boolean;
    isRowHidden: boolean;
    credits: CreditBudget | null;
    dailyBudgetUsd: number | null;
    skipSaveUntil: Record<string, number>;
    windowStops: Record<string, number>;
    allowances: Record<string, Record<string, Allowance>>;
};
export type Allowance = {
    stopAt: number;
    points: number;
    resetsAt?: string;
};
export type Stage = 'ok' | 'save' | 'stop';
export type Verdict = {
    stage: Stage;
    cause: string;
    percentUsed: number;
    resetsAt?: string;
    stopAt?: number;
};
export type Loop = {
    turnId: string;
    steps: number;
};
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
export declare const DEFAULTS: Settings;
/** Model requests a conversation may use to save its work once it has been told to. */
export declare const SAVE_STEPS = 15;
/** No plan window is longer than a week, so nothing older counts. */
export declare const READING_KEPT_MS: number;
/**
 * Unknown or broken values fall back to the defaults, so a damaged file never switches the guard off.
 * @param {string | null} text
 * @returns {Settings}
 */
export declare const parseSettings: (text: string | null) => Settings;
/**
 * Drops what is not a window, so one bad entry from another program cannot disable the guard.
 * @param {unknown} value
 * @returns {value is Window}
 */
export declare const isWindow: (value: unknown) => value is Window;
/**
 * When a window ends. One without a readable date counts until its source reports again: a stopped
 * tool sends nothing new, and that must not look like a reset.
 * @param {Window} window
 * @param {number} updatedAt
 */
export declare const endOf: (window: Window, updatedAt: number) => number;
/**
 * One value per window from the readings of all sessions. A clearly newer reading always counts:
 * providers reset limits early, and people switch accounts. Of readings close together the later
 * window counts, then the higher value, because sessions report with some delay.
 * @param {Reading[]} readings
 * @param {number} now
 * @returns {Window[]}
 */
export declare const mergeWindows: (readings: Reading[], now: number) => Window[];
/**
 * A weekly limit of one model, such as `Weekly · Fable`, concerns only requests to that model.
 * @param {Window[]} windows
 * @param {string | undefined} model
 */
export declare const windowsFor: (windows: Window[], model: string | undefined) => Window[];
/**
 * Credits used since the budget was set. The account's own figure and the local estimate can both
 * lag, so the higher one counts.
 * @param {CreditBudget} budget
 * @param {Spend | undefined} spend
 * @param {number} estimate
 */
export declare const creditsUsed: (budget: CreditBudget, spend: Spend | undefined, estimate: number) => number;
/**
 * When one window saves and stops: its own limit or the general one, and at most what `stop after`
 * still allows. That allowance ends when the window it was given for resets. `isOwn` tells a limit
 * someone set for this window, which a credit budget does not lift.
 * @param {Settings} settings
 * @param {Window} window
 * @param {Record<string, Allowance>[]} [allowances] by window kind; the strictest one counts
 */
export declare const limitsFor: (settings: Settings, window: Window, allowances?: Record<string, Allowance>[]) => {
    saveAt: number;
    stopAt: number;
    isOwn: boolean;
    hasAllowance: boolean;
};
/**
 * The stricter of two sets of limits, for a session limit nobody agreed to: it may only take away.
 * @param {Settings} shared
 * @param {Pick<Settings, 'saveAt' | 'stopAt' | 'windowStops'>} own
 */
export declare const stricter: (shared: Settings, own: Pick<Settings, 'saveAt' | 'stopAt' | 'windowStops'>) => {
    saveAt: number;
    stopAt: number;
    windowStops: {
        [k: string]: number;
    };
};
/**
 * @param {Settings} settings
 * @param {Window[]} windows
 * @param {{ spend?: Spend, estimate: number }} credits
 * @param {Record<string, Allowance>[]} [allowances]
 * @returns {Verdict}
 */
export declare const judge: (settings: Settings, windows: Window[], credits: {
    spend?: Spend;
    estimate: number;
}, allowances?: Record<string, Allowance>[]) => Verdict;
/**
 * What one conversation (the main one or a subagent) may do with its next model request.
 * @param {Stage} stage
 * @param {Loop | undefined} loop set once the conversation was told to save
 * @param {string} turnId
 * @param {boolean} isContinued the person chose to go on until the hard stop
 * @returns {'go' | 'tell' | 'refuse'}
 */
export declare const gate: (stage: Stage, loop: Loop | undefined, turnId: string, isContinued: boolean) => 'go' | 'tell' | 'refuse';
/** @param {string} kind */
export declare const windowName: (kind: string) => string;
/** @param {Verdict} verdict */
export declare const saveNote: (verdict: Verdict) => string;
/**
 * @param {Verdict} verdict
 * @param {string} help how to go on, in the words of the harness
 */
export declare const refusal: (verdict: Verdict, help: string) => string;
