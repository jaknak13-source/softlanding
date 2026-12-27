import { openStore } from './store.js';
export type Io = import('./store.js').Io;
export type Seen = Awaited<ReturnType<ReturnType<typeof openStore>['look']>>;
/**
 * Tries a command without changing anything.
 * @param {Io} io
 * @param {string} root
 * @param {string} session
 * @param {string} provider
 * @param {string} words
 * @returns {Promise<{ text: string, isLooser: boolean }>}
 */
export declare const rehearse: (io: Io, root: string, session: string, provider: string, words: string) => Promise<{
    text: string;
    isLooser: boolean;
}>;
