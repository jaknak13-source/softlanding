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
 */
export declare const openStore: (io: Io, root: string) => {
    look: (provider: string, model?: string, simulated?: import('./policy.js').Window) => Promise<{
        settings: {
            isOn: boolean;
            saveAt: number;
            stopAt: number;
            autoResume: boolean;
            isRowHidden: boolean;
            dailyBudgetUsd: number | null;
            skipSaveUntil: Record<string, number>;
            credits: import("./policy.js").CreditBudget | null;
        };
        windows: import("./policy.js").Window[];
        credits: {
            spend: import("./policy.js").Spend | undefined;
            estimate: any;
        };
        isSaveSkipped: boolean;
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
    }>;
    /** @param {string} provider @param {string} source @param {Omit<Reading, 'updatedAt'> & { updatedAt?: number }} reading */
    report: (provider: string, source: string, reading: Omit<Reading, 'updatedAt'> & {
        updatedAt?: number;
    }) => Promise<void>;
    /** Removes readings that no longer count, so that looking stays fast. @param {string} provider */
    tidy: (provider: string) => Promise<void>;
    /** Milliseconds since a source last reported. @param {string} provider @param {string} source */
    ageOf: (provider: string, source: string) => Promise<number>;
    /** Adds to what this session spent past the plan limit. @param {string} session @param {number} usd */
    addEstimate: (session: string, usd: number) => Promise<void>;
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
    }>;
    /** @param {string} session @param {string} text */
    saveHandoff: (session: string, text: string) => Promise<string>;
};
export type Store = ReturnType<typeof openStore>;
/** @typedef {ReturnType<typeof openStore>} Store */
