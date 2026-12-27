/**
 * The newest limits in a Codex session log.
 * @param {string} log
 * @returns {import('../core/policy.js').Reading | null}
 */
export declare const readingIn: (log: string) => import('../core/policy.js').Reading | null;
/**
 * @param {any} event what Codex sends on stdin
 * @returns {Promise<object | null>} what Codex reads from stdout
 */
export declare const answerCodex: (event: any) => Promise<object | null>;
/**
 * Adds or removes the hook in Codex's hooks.json and leaves every other hook as it is.
 * @param {string} link
 * @param {string | null} command null removes
 */
export declare const editCodexHooks: (link: string, command: string | null) => Promise<void>;
export declare const readStdin: () => any;
