export type Reading = import('./policy.js').Reading;
export type Settings = import('./policy.js').Settings;
export type Io = {
    read: (path: string) => Promise<string | null>;
    write: (path: string, text: string) => Promise<void>;
    list: (folder: string) => Promise<string[]>;
    remove: (path: string) => Promise<void>;
    now: () => Promise<number>;
};
/** @param {string} text @returns {any} */
export declare const parse: (text: string) => any;
/**
 * @param {Io} io
 * @param {string} root
 * @param {string} [session] sees and changes the limits of this one session, if it has its own
 * @param {boolean} [isAgreed] the person wants what is saved here, so it may exceed the shared limits
 */
export declare const openStore: (io: Io, root: string, session?: string, isAgreed?: boolean) => {
    look: (provider: string, model?: string, simulated?: import('./policy.js').Window) => Promise<{
        settings: {
            isOn: boolean;
            saveAt: number;
            stopAt: number;
            autoResume: boolean;
            isRowHidden: boolean;
            dailyBudgetUsd: number | null;
            skipSaveUntil: Record<string, number>;
            windowStops: Record<string, number>;
            allowances: Record<string, Record<string, import("./policy.js").Allowance>>;
            credits: import("./policy.js").CreditBudget | null;
        };
        windows: import("./policy.js").Window[];
        credits: {
            spend: import("./policy.js").Spend | undefined;
            estimate: any;
        };
        isSaveSkipped: boolean;
        allowances: Record<string, import("./policy.js").Allowance>[];
        hasOwnLimits: boolean;
        verdict: import("./policy.js").Verdict;
    }>;
    loadSettings: () => Promise<import("./policy.js").Settings>;
    saveSettings: (change: Partial<Settings>) => Promise<{
        isOn: boolean;
        saveAt: number;
        stopAt: number;
        autoResume: boolean;
        isRowHidden: boolean;
        credits: import("./policy.js").CreditBudget | null;
        dailyBudgetUsd: number | null;
        skipSaveUntil: Record<string, number>;
        windowStops: Record<string, number>;
        allowances: Record<string, Record<string, import("./policy.js").Allowance>>;
    }>;
    /** Back to the limits every session has. */
    dropOwnLimits: () => Promise<void>;
    /** @param {string} provider @param {string} source @param {Omit<Reading, 'updatedAt'> & { updatedAt?: number }} reading */
    report: (provider: string, source: string, reading: Omit<Reading, 'updatedAt'> & {
        updatedAt?: number;
    }) => Promise<void>;
    /** Removes readings that no longer count, so that looking stays fast. @param {string} provider */
    tidy: (provider: string) => Promise<void>;
    /** Milliseconds since a source last reported. @param {string} provider @param {string} source */
    ageOf: (provider: string, source: string) => Promise<number>;
    /** Adds to what this session spent past the plan limit. @param {string} id @param {number} usd */
    addEstimate: (id: string, usd: number) => Promise<void>;
    /** Starts a new budget from zero. @param {number | null} amount null forbids credits again @param {string} provider */
    setCredits: (amount: number | null, provider: string) => Promise<{
        isOn: boolean;
        saveAt: number;
        stopAt: number;
        autoResume: boolean;
        isRowHidden: boolean;
        credits: import("./policy.js").CreditBudget | null;
        dailyBudgetUsd: number | null;
        skipSaveUntil: Record<string, number>;
        windowStops: Record<string, number>;
        allowances: Record<string, Record<string, import("./policy.js").Allowance>>;
    }>;
    /** @param {string} id @param {string} text */
    saveHandoff: (id: string, text: string) => Promise<string>;
};
export type Store = ReturnType<typeof openStore>;
/** @typedef {ReturnType<typeof openStore>} Store */
