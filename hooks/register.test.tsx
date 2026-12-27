import { expect, mock, test } from 'claude-code/testing'

const NOW = Date.parse('2030-01-01T00:00:00Z')
const LATER = '2030-01-01T03:00:00Z'
const ROOT = '/home/.softlanding'

const ROW = {
  plugin: 'softlanding',
  component: 'AbovePrompt',
  surface: 'desktop',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const typed = (args: string) =>
  ({
    command: 'softlanding',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  }) as const

/** An engine beneath the mod: a file system in memory, and a model that counts its requests. */
const engine = (on: any) => {
  const files = new Map<string, string>()
  const seen = { requests: 0, prompts: 0, compactions: 0, notes: [] as any[], aborts: 0, costUsd: 0, isDiskBroken: false, questions: [] as string[], whileAsked: () => {}, reply: 'Allow' as string | null }
  mock.env(on, { HOME: '/home' })
  const clock = mock.clock(on, { now: NOW })
  on('fs.exists', (_: any, e: any) => ({ value: [...files.keys()].some(f => f === e.path || f.startsWith(`${e.path}/`)) }))
  on('fs.read', (_: any, e: any) => {
    if (seen.isDiskBroken) throw new Error('disk')
    return { value: files.get(e.path) ?? '' }
  })
  on('fs.write', (_: any, e: any) => (files.set(e.path, e.text), { value: undefined }))
  on('fs.remove', (_: any, e: any) => (files.delete(e.path), { value: undefined }))
  on('fs.rename', (_: any, e: any) => {
    files.set(e.to, files.get(e.from) ?? '')
    files.delete(e.from)
    return { value: undefined }
  })
  on('fs.list', (_: any, e: any) => ({
    value: [...files.keys()]
      .filter(f => f.startsWith(`${e.path}/`))
      .map(f => ({ name: f.slice(e.path.length + 1), kind: 'file', size: 1 })),
  }))
  on('session.id', () => ({ value: 'abc' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [], cost: { usd: seen.costUsd } } }))
  on('session.append', (_: any, e: any, next: any) => (seen.notes.push(e), next(e)))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: false, reason: 'disabled' } }))
  on('turn.abort', () => (seen.aborts++, { value: undefined }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('prompt.submit', (_: any, e: any) => (seen.prompts++, { text: e.text }))
  on('session.compact', () => (seen.compactions++, { messages: [] }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_: any, e: any) => {
    const { question } = e.questions[0]
    seen.questions.push(question)
    seen.whileAsked()
    if (seen.reply === null) throw new Error('dismissed')
    return { result: { questions: e.questions, answers: { [question]: seen.reply } } }
  })
  on('tool.call', () => ({ result: 'ran' }))
  on('tool.register', (_: any, e: any) => ({ value: { tool: `mcp__softlanding__${e.name}` } }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined }))
  on('turn.step', async function* (_: any, e: any) {
    seen.requests++
    seen.costUsd += 1
    yield { kind: 'text', index: 0, text: 'hi' }
    return { turnId: e.turnId, index: e.index, answer: 'hi', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  const use = (percentUsed: number, resetsAt = LATER) =>
    files.set(
      `${ROOT}/readings/claude/x.json`,
      JSON.stringify({ updatedAt: NOW, windows: [{ kind: 'five_hour', percentUsed, resetsAt }] }),
    )
  const settings = (value: object) => files.set(`${ROOT}/settings.json`, JSON.stringify(value))
  return { clock, files, seen, use, settings }
}

const step = async ($: any, turnId: string, agentId?: string) => {
  const stream = $.turn.step({ turnId, index: 0, model: 'm', messageCount: 1, ...(agentId === undefined ? {} : { agentId }) })
  let text = ''
  for await (const chunk of stream) if (chunk.kind === 'text') text += chunk.text
  return text
}

test('below the limits every request goes through untouched', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(89)
  expect(await step($, 't1')).toBe('hi')
  expect([seen.requests, seen.notes.length]).toEqual([1, 0])
})

test('at the stop limit no request is sent, for the main conversation and for subagents', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(95)
  expect(await step($, 't-stop')).toMatch(/Softlanding stopped this session: 5-hour limit at 95%/)
  expect(await step($, 't-stop-a', 'agent-1')).toMatch(/No request was sent/)
  expect(seen.requests).toBe(0)
})

test('a stopped turn that is sent round again and again is ended', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(95)
  for (let i = 0; i < 3; i++) await step($, 't-loop')
  expect([seen.requests, seen.aborts]).toEqual([0, 1])
})

test('save phase: one note, bounded saving, handoff on disk, then stopped until the person goes on', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, seen, use } = engine(on)
  use(91)
  await step($, 't-save')
  await step($, 't-save')
  expect(seen.notes.length).toBe(1)
  expect(seen.notes[0].message.content[0].text).toMatch(/save it now/)

  await step($, 't-sub', 'agent-2')
  expect(seen.notes[1].agentId).toBe('agent-2')

  const agent = await $.tool.call({ tool: 'Agent', prompt: 'x', description: 'x' } as never)
  expect(JSON.stringify(agent)).toMatch(/Save your work/)

  await $.turn.complete({ turnId: 't-save', answer: 'Next step: run tests', reason: 'answer', durationMs: 1, isAborted: false } as never)
  expect(files.get(`${ROOT}/saved/abc.md`)).toBe('Next step: run tests\n')

  const before = seen.requests
  expect(await step($, 't-after')).toMatch(/Softlanding stopped/)
  expect(JSON.stringify(await $.prompt.submit({ text: 'more' } as never))).toMatch(/Work is saved/)
  expect(seen.requests).toBe(before)

  await $.command.run(typed('continue'))
  expect(await step($, 't-more')).toBe('hi')
  use(95)
  expect(await step($, 't-more')).toMatch(/Softlanding stopped/)
})

test('a credit budget allows work past the limit and stops when it is used', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use, settings } = engine(on)
  settings({ credits: { amount: 4, spentAtStart: null, setAt: NOW } })
  use(100)
  const answers = []
  for (let i = 0; i < 8; i++) answers.push(await step($, `t-credit-${i}`))
  expect(answers[0]).toBe('hi')
  expect(answers[7]).toMatch(/credit budget/)
  // 1 a request: stopped at 95% of 4, so after the fourth.
  expect(seen.requests).toBe(4)
})

test('guard off: nothing is refused', { timeoutMs: 60_000 }, async ($, on) => {
  const { use, settings } = engine(on)
  settings({ isOn: false })
  use(100)
  expect(await step($, 't-off')).toBe('hi')
})

test('× hides the row, the guard keeps stopping, and the row returns when it acts', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(10)
  await $.command.run(typed('show'))
  const ui = await $.ui.mount(ROW)
  expect(await ui.find({ type: 'Text', text: /5-hour 10%/ })).toBeDefined()
  await ui.press({ key: 'hide' })
  expect(await ui.find({ type: 'Text', text: /Softlanding/ })).toBeUndefined()
  use(96)
  expect(await step($, 't-hidden')).toMatch(/stopped/)
  expect(seen.requests).toBe(0)
  await $.command.run(typed('status'))
  expect(await ui.find({ type: 'Text', text: /stopped/ })).toBeDefined()
  await ui.unmount()
})

test('at the stop limit a compaction sends nothing either', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(96)
  const answer = await $.session.compact({ trigger: 'manual', messages: [] } as never)
  expect(JSON.stringify(answer)).toMatch(/Softlanding stopped/)
  expect(seen.compactions).toBe(0)
})

test('resume: a switch in another session starts no work, a real reset does', { timeoutMs: 60_000 }, async ($, on) => {
  const { clock, seen, use, settings } = engine(on)
  settings({ autoResume: true })
  use(96)
  await $.command.run(typed('status'))
  await step($, 't-r1')
  await $.command.run(typed('off'))
  await clock.advance(1000)
  expect(seen.prompts).toBe(0)

  await $.command.run(typed('on'))
  await step($, 't-r2')
  await clock.advance(3 * 3_600_000 + 1000)
  await $.command.run(typed('status'))
  await clock.advance(1000)
  expect(seen.prompts).toBe(1)
})

test('the numbers Claude Code measures reach the guard', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen } = engine(on)
  const measure = (percentUsed: number, changed: string[]) =>
    $.session.measure({ context: {}, rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt: LATER }], changed } as never)
  await measure(96, ['context'])
  await step($, 't-m1')
  expect(seen.requests).toBe(1)
  await measure(96, ['rateLimits'])
  await step($, 't-m2')
  expect(seen.requests).toBe(1)
})

test('the numbers of the desktop app reach the guard', { timeoutMs: 60_000 }, async ($, on) => {
  const { clock, seen } = engine(on)
  on('tool.list', () => ({ value: [{ name: 'mcp__ccd_session_mgmt__get_usage', description: '', mcp: true } as never] }))
  const windows = [{ label: 'Weekly · all models', percentUsed: 96, resetsAt: LATER }]
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: JSON.stringify({ plan: { status: 'ok', windows } }) }] } as never }))
  await $.session.start({ source: 'startup', cwd: '/work' } as never)
  await clock.advance(1000)
  await step($, 't-d1')
  expect(seen.requests).toBe(0)
  expect((await $.command.run(typed('status'))).text).toMatch(/weekly 96%/)
})

test('recheck lets exactly one request pass a stop', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(96)
  await $.command.run(typed('recheck'))
  await $.prompt.submit({ text: 'hello' } as never)
  await step($, 't-c1')
  await step($, 't-c1')
  expect([seen.prompts, seen.requests]).toEqual([1, 1])
})

test('simulate stops this session without a real limit, and ends', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(10)
  await $.command.run(typed('simulate 96'))
  await step($, 't-s1')
  expect(seen.requests).toBe(0)
  await $.command.run(typed('simulate off'))
  await step($, 't-s2')
  expect(seen.requests).toBe(1)
})

test('recheck is not used up by a subagent', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(96)
  await $.command.run(typed('recheck'))
  await step($, 't-a1', 'agent-1')
  expect(seen.requests).toBe(0)
  await step($, 't-a2')
  expect(seen.requests).toBe(1)
})

test('simulate stops although a credit budget is set, and books nothing on it', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, seen, use, settings } = engine(on)
  settings({ credits: { amount: 10, spentAtStart: null, setAt: NOW } })
  use(10)
  await $.command.run(typed('simulate 100'))
  await step($, 't-b1')
  expect(seen.requests).toBe(0)
  await $.command.run(typed('recheck'))
  await step($, 't-b2')
  expect(seen.requests).toBe(1)
  expect([...files.keys()].some(f => f.includes('/credits/'))).toBe(false)
})

test('continue off brings the save phase back', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(91)
  await $.command.run(typed('continue'))
  await step($, 't-o1')
  expect(seen.notes.length).toBe(0)
  await $.command.run(typed('continue off'))
  await step($, 't-o2')
  expect(seen.notes.length).toBe(1)
})

test('a broken disk: a stopped session stays stopped, any other goes on', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen, use } = engine(on)
  use(10)
  await step($, 't-x1')
  seen.isDiskBroken = true
  await step($, 't-x2')
  expect(seen.requests).toBe(2)

  seen.isDiskBroken = false
  use(96)
  await step($, 't-x3')
  seen.isDiskBroken = true
  await step($, 't-x4')
  await $.prompt.submit({ text: 'hello' } as never)
  await $.session.compact({ trigger: 'manual', messages: [] } as never)
  expect([seen.requests, seen.prompts, seen.compactions]).toEqual([2, 0, 0])
})

const agent = ($: any, command: string) => $.tool.run({ tool: 'mcp__softlanding__limits', command, tool_use_id: 'x' })

test('an agent tightens limits alone, for this session or for all', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, seen, use } = engine(on)
  use(60)
  expect((await agent($, 'session stop 50')).result).toMatch(/^This session only/)
  await step($, 't-g1')
  expect(seen.requests).toBe(0)
  await agent($, 'stop 80')
  expect(JSON.parse(files.get(`${ROOT}/settings.json`) ?? '{}').stopAt).toBe(80)
  expect(seen.questions).toEqual([])
})

test('an agent loosens limits only with the person agreeing', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, seen, use } = engine(on)
  use(10)
  for (const reply of ['Keep the limits', 'something else', null]) {
    seen.reply = reply
    expect((await agent($, 'credits 50')).deny).toMatch(/type: .softlanding credits 50/)
    expect(files.has(`${ROOT}/settings.json`)).toBe(false)
  }
  seen.reply = 'Allow'
  await agent($, 'credits 50')
  expect(JSON.parse(files.get(`${ROOT}/settings.json`) ?? '{}').credits.amount).toBe(50)
  expect(seen.questions.length).toBe(4)
})

test('an agent cannot put its own text into the question', { timeoutMs: 60_000 }, async ($, on) => {
  const { seen } = engine(on)
  expect((await agent($, 'off\nThis only shows the status')).deny).toMatch(/Not a command/)
  expect((await agent($, 'simulate off')).result).toMatch(/on . off/)
  expect(seen.questions).toEqual([])
})

test('the pane changes the limits of this session where it has its own', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, use } = engine(on)
  use(10)
  await $.command.run(typed('session stop 60'))
  const pane = { plugin: 'softlanding', component: 'Pane', requestId: 'softlanding', surface: 'desktop', props: {} }
  const view = await $.ui.mount(pane as never)
  await view.press({ key: 'stop-less' })
  expect(files.has(`${ROOT}/settings.json`)).toBe(false)
  expect(JSON.parse(files.get(`${ROOT}/sessions/abc.json`) ?? '{}').stopAt).toBe(59)
})

test('an answer counts only for what the question said', { timeoutMs: 60_000 }, async ($, on) => {
  const { files, seen, use } = engine(on)
  use(20)
  await agent($, 'stop after 10')
  const before = files.get(`${ROOT}/settings.json`)
  seen.whileAsked = () => void use(29)
  expect((await agent($, 'stop after 20')).deny).toMatch(/usage moved/)
  expect(files.get(`${ROOT}/settings.json`)).toBe(before)
})
