export type Store = import('./store.js').Store;
export declare const USAGE: string;
/** @param {Awaited<ReturnType<Store['look']>>} seen */
export declare const describe: ({ settings, windows, credits, isSaveSkipped, allowances, hasOwnLimits, verdict }: Awaited<ReturnType<Store['look']>>) => string;
/**
 * @param {Store} store
 * @param {string} provider
 * @param {string} text what follows the command's name
 * @returns {Promise<string>}
 */
export declare const runCommand: (store: Store, provider: string, text: string) => Promise<string>;
export declare const SESSION_USAGE: string;
/**
 * The commands inside one session, where some words can mean this session only.
 * @param {import('./store.js').Io} io
 * @param {string} root
 * @param {string} session
 * @param {string} provider
 * @param {string} text
 * @param {boolean} [isAgreed] false for an agent acting alone
 */
export declare const runFor: (io: import('./store.js').Io, root: string, session: string, provider: string, text: string, isAgreed?: boolean) => Promise<string>;
