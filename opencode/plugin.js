// OpenCode does not report plan limits, so the guard counts what each answer costs against the
// daily budget you set with: softlanding budget 5

import { gate, refusal, saveNote } from '../core/policy.js'
import { openStore, parse } from '../core/store.js'
import { nodeIo, root } from '../cli/node-io.js'

const PROVIDER = 'opencode'
const HELP = 'Raise it with: softlanding budget 10, or run: softlanding continue (until the hard stop).'

const today = () => {
  const now = new Date()
  const reset = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return { day: `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`, resetsAt: reset.toISOString() }
}

/** @param {{ client: any }} input */
export const Softlanding = async ({ client }) => {
  const store = openStore(nodeIo, root())
  /** @type {Map<string, { day: string, usd: number }>} cost of each answer; OpenCode reports it many times */
  const costs = new Map()
  /** @type {Map<string, import('../core/policy.js').Loop>} */
  const loops = new Map()
  const file = `${root()}/spent/${PROVIDER}-${process.pid}-${Date.now()}.json`

  const spentToday = async () => {
    const { day } = today()
    let usd = 0
    for (const name of await nodeIo.list(`${root()}/spent`)) {
      const path = `${root()}/spent/${name}`
      if (!name.endsWith('.json')) continue
      const entry = parse((await nodeIo.read(path)) ?? 'null')
      if (entry?.day === day) usd += entry.usd
      else if (path !== file) await nodeIo.remove(path)
    }
    return usd
  }

  const look = async () => {
    const { dailyBudgetUsd } = await store.loadSettings()
    const windows =
      dailyBudgetUsd === null
        ? []
        : [{ kind: 'daily budget', percentUsed: ((await spentToday()) / dailyBudgetUsd) * 100, resetsAt: today().resetsAt }]
    await store.report(PROVIDER, 'budget', { windows })
    return (await store.look(PROVIDER)).verdict
  }

  /** @type {import('../core/policy.js').Verdict} */
  let last = { stage: 'ok', cause: 'no limit near', percentUsed: 0 }

  /** If the guard's own files fail, a stopped session stays stopped and any other goes on. */
  const lookOrLast = async () => {
    try {
      last = await look()
    } catch (error) {
      await client.app.log({
        body: { service: 'softlanding', level: 'error', message: `Could not check the budget: ${error}` },
      })
    }
    return last
  }

  return {
    /** @param {{ event: any }} input */
    event: async ({ event }) => {
      if (event.type !== 'message.updated' || event.properties.info.role !== 'assistant') return
      const { id, cost } = event.properties.info
      const { day } = today()
      if (!(cost > 0) || costs.get(id)?.usd === cost) return
      costs.set(id, { day: costs.get(id)?.day ?? day, usd: cost })
      const usd = [...costs.values()].filter(c => c.day === day).reduce((sum, c) => sum + c.usd, 0)
      await nodeIo.write(file, JSON.stringify({ day, usd }))
    },

    // Runs right before every model request. An error here means the request is never sent.
    /** @param {{ sessionID: string, message: { id: string } }} input */
    'chat.params': async ({ sessionID, message }) => {
      const verdict = await lookOrLast()
      const loop = loops.get(sessionID)
      if (verdict.stage === 'ok') loops.delete(sessionID)
      const answer = gate(verdict.stage, loop, message.id, false)
      if (answer === 'refuse') throw new Error(refusal(verdict, HELP))
      if (answer === 'tell') loops.set(sessionID, { turnId: message.id, steps: 1 })
      else if (verdict.stage === 'save' && loop !== undefined) loop.steps++
    },

    /** @param {{ sessionID?: string }} input @param {{ system: string[] }} output */
    'experimental.chat.system.transform': async ({ sessionID }, output) => {
      if (sessionID === undefined) return
      const verdict = await lookOrLast()
      if (verdict.stage === 'save') output.system.push(saveNote(verdict))
    },
  }
}

export default Softlanding
