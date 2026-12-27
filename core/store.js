// Shared state in ~/.softlanding, so every session and every harness sees the same limits and
// settings. The file access is passed in: the mod has the engine's, everything else has Node's.

import { DEFAULTS, endOf, isWindow, judge, mergeWindows, parseSettings, stricter, windowsFor } from './policy.js'

/**
 * @typedef {import('./policy.js').Reading} Reading
 * @typedef {import('./policy.js').Settings} Settings
 * @typedef {{
 *   read: (path: string) => Promise<string | null>,
 *   write: (path: string, text: string) => Promise<void>,
 *   list: (folder: string) => Promise<string[]>,
 *   remove: (path: string) => Promise<void>,
 *   now: () => Promise<number>,
 * }} Io `read` answers null and `list` an empty list where nothing exists; `write` replaces in one step
 */

const FRESH_SPEND_MS = 15 * 60_000
// A running session writes its reading again; only one that is silent this long is left to tidy.
const SILENT_MS = 10 * 60_000
const SESSION_KEPT_MS = 30 * 86_400_000

/** @param {string} text @returns {any} */
export const parse = text => {
  try {
    return JSON.parse(text)
  } catch {
    // Another program may write here; one broken reading must not hide the others.
    return null
  }
}

/** @param {Io} io @param {string} folder */
const readAll = async (io, folder) => {
  const names = (await io.list(folder)).filter(name => name.endsWith('.json'))
  const texts = await Promise.all(names.map(name => io.read(`${folder}/${name}`)))
  return texts.flatMap(text => (text === null ? [] : [parse(text)])).filter(value => value !== null)
}

/**
 * @param {Io} io
 * @param {string} root
 * @param {string} [session] sees and changes the limits of this one session, if it has its own
 * @param {boolean} [isAgreed] the person wants what is saved here, so it may exceed the shared limits
 */
export const openStore = (io, root, session, isAgreed = false) => {
  const ownPath = `${root}/sessions/${session}.json`
  const loadOwn = async () => (session === undefined ? null : parse((await io.read(ownPath)) ?? 'null'))

  const loadSettings = async () => {
    const shared = parseSettings(await io.read(`${root}/settings.json`))
    const own = await loadOwn()
    if (own === null) return shared
    const { saveAt, stopAt, windowStops, allowances } = parseSettings(JSON.stringify({ ...shared, ...own }))
    const limits = { saveAt, stopAt, windowStops }
    return { ...shared, ...(own.isAgreed === true ? limits : stricter(shared, limits)), allowances }
  }

  /** @param {Partial<Settings>} change */
  const saveSettings = async change => {
    const next = { ...(await loadSettings()), ...change }
    if (session !== undefined) {
      const { saveAt, stopAt, windowStops, allowances } = next
      await io.write(ownPath, JSON.stringify({ setAt: await io.now(), isAgreed, saveAt, stopAt, windowStops, allowances }))
      return next
    }
    await io.write(`${root}/settings.json`, `${JSON.stringify(next, null, 2)}\n`)
    return next
  }

  /** @param {string} provider @returns {Promise<Reading[]>} */
  const loadReadings = async provider =>
    (await readAll(io, `${root}/readings/${provider}`))
      .filter(r => Array.isArray(r.windows) && Number.isFinite(r.updatedAt))
      .map(r => ({ ...r, windows: r.windows.filter(isWindow) }))

  /** Additions run one after another: parallel subagents would overwrite each other's. */
  let adding = Promise.resolve()

  /**
   * @param {string} provider
   * @param {string} [model] the one the next request goes to
   * @param {import('./policy.js').Window} [simulated] a made-up limit to try the guard with
   */
  const look = async (provider, model, simulated) => {
    const [stored, own, shared, readings, estimates, now] = await Promise.all([
      loadSettings(),
      loadOwn(),
      io.read(`${root}/settings.json`).then(parseSettings),
      loadReadings(provider),
      readAll(io, `${root}/credits`),
      io.now(),
    ])
    // Only Claude reports what credits cost, so only there can a budget be kept.
    const settings = {
      ...stored,
      credits: provider.startsWith('claude') && simulated === undefined ? stored.credits : null,
    }
    const windows = [...mergeWindows(readings, now), ...(simulated === undefined ? [] : [simulated])]
    const newest = readings
      .filter(r => r.spend !== undefined && now - r.updatedAt < FRESH_SPEND_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const credits = {
      spend: newest?.spend,
      estimate: estimates.reduce((sum, e) => sum + (Number.isFinite(e.usd) ? e.usd : 0), 0),
    }
    const isSaveSkipped = (stored.skipSaveUntil[provider] ?? 0) > now
    const allowances = [stored, ...(own === null || own.isAgreed === true ? [] : [shared])].map(s => s.allowances[provider] ?? {})
    const applied = isSaveSkipped ? { ...settings, saveAt: settings.stopAt } : settings
    const verdict = judge(applied, windowsFor(windows, model), credits, allowances)
    return { settings, windows, credits, isSaveSkipped, allowances, hasOwnLimits: own !== null, verdict }
  }

  return {
    look,
    loadSettings,
    saveSettings,

    /** Back to the limits every session has. */
    dropOwnLimits: () => io.remove(ownPath),

    /** @param {string} provider @param {string} source @param {Omit<Reading, 'updatedAt'> & { updatedAt?: number }} reading */
    report: async (provider, source, reading) =>
      io.write(
        `${root}/readings/${provider}/${source}.json`,
        JSON.stringify({ updatedAt: await io.now(), ...reading }),
      ),

    /** Removes readings that no longer count, so that looking stays fast. @param {string} provider */
    tidy: async provider => {
      const folder = `${root}/readings/${provider}`
      for (const name of await io.list(folder)) {
        /** @type {Reading | null} */
        const reading = parse((await io.read(`${folder}/${name}`)) ?? 'null')
        const now = await io.now()
        if (!Array.isArray(reading?.windows) || now - reading.updatedAt < SILENT_MS) continue
        const isOver = reading.windows.filter(isWindow).every(w => endOf(w, reading.updatedAt) <= now)
        if (isOver) await io.remove(`${folder}/${name}`)
      }
      for (const name of await io.list(`${root}/sessions`)) {
        const own = parse((await io.read(`${root}/sessions/${name}`)) ?? 'null')
        if (own !== null && (await io.now()) - own.setAt > SESSION_KEPT_MS) await io.remove(`${root}/sessions/${name}`)
      }
    },

    /** Milliseconds since a source last reported. @param {string} provider @param {string} source */
    ageOf: async (provider, source) => {
      const last = parse((await io.read(`${root}/readings/${provider}/${source}.json`)) ?? 'null')
      return (await io.now()) - (last?.updatedAt ?? 0)
    },

    /** Adds to what this session spent past the plan limit. @param {string} id @param {number} usd */
    addEstimate: (id, usd) => {
      const add = async () => {
        const path = `${root}/credits/${id}.json`
        const known = parse((await io.read(path)) ?? 'null')
        await io.write(path, JSON.stringify({ usd: (known?.usd ?? 0) + usd }))
      }
      const added = adding.then(add)
      adding = added.catch(() => {}) // The caller sees the error; the next addition still runs.
      return added
    },

    /** Starts a new budget from zero. @param {number | null} amount null forbids credits again @param {string} provider */
    setCredits: async (amount, provider) => {
      for (const name of await io.list(`${root}/credits`)) await io.remove(`${root}/credits/${name}`)
      const { credits } = await look(provider)
      return saveSettings({
        credits:
          amount === null
            ? DEFAULTS.credits
            : { amount, spentAtStart: credits.spend?.spent ?? null, setAt: await io.now() },
      })
    },

    /** @param {string} id @param {string} text */
    saveHandoff: async (id, text) => {
      const path = `${root}/saved/${id}.md`
      await io.write(path, `${text}\n`)
      return path
    },
  }
}

/** @typedef {ReturnType<typeof openStore>} Store */
