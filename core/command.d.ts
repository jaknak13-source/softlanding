export type Store = import('./store.js').Store;
export declare const USAGE: string;
/** @param {Awaited<ReturnType<Store['look']>>} seen */
export declare const describe: ({ settings, windows, credits, isSaveSkipped, verdict }: Awaited<ReturnType<Store['look']>>) => string;
/**
 * @param {Store} store
 * @param {string} provider
 * @param {string} text what follows the command's name
 * @returns {Promise<string>}
 */
export declare const runCommand: (store: Store, provider: string, text: string) => Promise<string>;
