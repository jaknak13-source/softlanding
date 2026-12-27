import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULTS, SAVE_STEPS, creditsUsed, gate, judge, mergeWindows, parseSettings, windowsFor } from '../core/policy.js'

const NOW = Date.parse('2030-01-01T00:00:00Z')
const LATER = '2030-01-01T03:00:00Z'
const none = { estimate: 0 }
const five = (percentUsed, resetsAt = LATER) => ({ kind: 'five_hour', percentUsed, resetsAt })

test('stage follows the percentages exactly at the edge', () => {
  const stage = percent => judge(DEFAULTS, [five(percent)], none).stage
  assert.deepEqual([89.9, 90, 94.9, 95, 100].map(stage), ['ok', 'save', 'save', 'stop', 'stop'])
})

test('the fullest window decides', () => {
  const verdict = judge(DEFAULTS, [five(10), { kind: 'seven_day', percentUsed: 96 }], none)
  assert.deepEqual([verdict.stage, verdict.cause], ['stop', 'weekly limit'])
})

test('a per-model limit concerns only requests to that model', () => {
  const windows = [five(10), { kind: 'Weekly · Fable', percentUsed: 96 }]
  assert.equal(windowsFor(windows, 'claude-fable-5-2').length, 2)
  assert.equal(windowsFor(windows, 'claude-opus-5-6').length, 1)
  assert.equal(windowsFor(windows, undefined).length, 1)
})

test('a used-up credit budget never makes the plan limits tighter', () => {
  const settings = { ...DEFAULTS, credits: { amount: 10, spentAtStart: 0, setAt: 0 } }
  const stage = percent => judge(settings, [five(percent)], { estimate: 50 }).stage
  assert.deepEqual([89, 90, 95].map(stage), ['ok', 'save', 'stop'])
})

test('guard off never acts', () => {
  assert.equal(judge({ ...DEFAULTS, isOn: false }, [five(100)], none).stage, 'ok')
})

test('no reading does not stop anyone', () => {
  assert.equal(judge(DEFAULTS, [], none).stage, 'ok')
})

test('a credit budget lets work pass the plan limit until the budget is used', () => {
  const settings = { ...DEFAULTS, credits: { amount: 10, spentAtStart: 25, setAt: 0 } }
  const stage = spent => judge(settings, [five(100)], { spend: { spent, currency: 'EUR' }, estimate: 0 }).stage
  assert.deepEqual([25, 33.9, 34, 34.5, 40].map(stage), ['ok', 'ok', 'save', 'stop', 'stop'])
})

test('a used-up budget does not stop work that the plan still covers', () => {
  const settings = { ...DEFAULTS, credits: { amount: 10, spentAtStart: 0, setAt: 0 } }
  assert.equal(judge(settings, [five(20)], { estimate: 50 }).stage, 'ok')
})

test('credits: the higher of bill and estimate counts, and a new month starts at zero', () => {
  const budget = { amount: 10, spentAtStart: 25, setAt: 0 }
  assert.equal(creditsUsed(budget, { spent: 26, currency: 'EUR' }, 3), 3)
  assert.equal(creditsUsed(budget, { spent: 28, currency: 'EUR' }, 1), 3)
  assert.equal(creditsUsed(budget, { spent: 2, currency: 'EUR' }, 0), 2)
  assert.equal(creditsUsed(budget, undefined, 4), 4)
})

test('merge: expired windows drop out, a later reset wins, else the higher value', () => {
  const read = (windows, updatedAt = NOW) => ({ updatedAt, windows })
  assert.deepEqual(mergeWindows([read([five(99, '2029-12-31T23:59:00Z')])], NOW), [])
  assert.equal(mergeWindows([read([five(40)]), read([five(60)]), read([five(50)])], NOW)[0].percentUsed, 60)
  for (const order of [[97, 3], [3, 97]]) {
    const readings = order.map(p => read([five(p, p === 97 ? '2030-01-01T01:00:00Z' : '2030-01-01T05:00:00Z')]))
    assert.equal(mergeWindows(readings, NOW)[0].percentUsed, 3)
  }
})

test('merge: a reading without reset time counts until replaced, at most eight days', () => {
  const undated = age => mergeWindows([{ updatedAt: NOW - age, windows: [{ kind: 'x', percentUsed: 96 }] }], NOW)
  assert.equal(undated(7 * 86_400_000).length, 1)
  assert.equal(undated(9 * 86_400_000).length, 0)
})

test('merge: two undated readings of one window keep the higher value', () => {
  const read = percentUsed => ({ updatedAt: NOW, windows: [{ kind: 'x', percentUsed }] })
  for (const order of [[96, 20], [20, 96]]) assert.equal(mergeWindows(order.map(read), NOW)[0].percentUsed, 96)
})

test('gate: told once, then a bounded number of requests in that turn, then nothing', () => {
  assert.equal(gate('ok', undefined, 't1', false), 'go')
  assert.equal(gate('save', undefined, 't1', false), 'tell')
  assert.equal(gate('save', { turnId: 't1', steps: SAVE_STEPS - 1 }, 't1', false), 'go')
  assert.equal(gate('save', { turnId: 't1', steps: SAVE_STEPS }, 't1', false), 'refuse')
  assert.equal(gate('save', { turnId: 't1', steps: 1 }, 't2', false), 'refuse')
})

test('gate: continue lifts the save phase, never the hard stop', () => {
  assert.equal(gate('save', { turnId: 't1', steps: 99 }, 't2', true), 'go')
  assert.equal(gate('stop', undefined, 't1', true), 'refuse')
})

test('damaged settings keep the guard on with safe limits', () => {
  assert.deepEqual(parseSettings('{ broken'), DEFAULTS)
  assert.deepEqual(parseSettings('null'), DEFAULTS)
  const odd = parseSettings('{"saveAt":99,"stopAt":50,"credits":{"amount":-5}}')
  assert.deepEqual([odd.saveAt, odd.stopAt, odd.credits], [90, 95, null])
})

test('merge: after an early reset by the provider, an old high reading of another session does not block', () => {
  const at = (updatedAt, percentUsed) => ({ updatedAt, windows: [five(percentUsed)] })
  const old = at(NOW - 60 * 60_000, 97)
  assert.equal(mergeWindows([old, at(NOW, 1)], NOW)[0].percentUsed, 1)
  assert.equal(mergeWindows([at(NOW, 1), old], NOW)[0].percentUsed, 1)
  assert.equal(mergeWindows([at(NOW - 60_000, 97), at(NOW, 94)], NOW)[0].percentUsed, 97)
})

test('merge: a clearly newer reading counts even when its window ends sooner (another account)', () => {
  const readings = [
    { updatedAt: NOW - 3_600_000, windows: [{ kind: 'seven_day', percentUsed: 97, resetsAt: '2030-01-06T00:00:00Z' }] },
    { updatedAt: NOW, windows: [{ kind: 'seven_day', percentUsed: 5, resetsAt: '2030-01-03T00:00:00Z' }] },
  ]
  assert.equal(mergeWindows(readings, NOW)[0].percentUsed, 5)
})

test('merge: undated readings of two sessions keep the higher value although one is a little later', () => {
  const undated = (age, percentUsed) => ({ updatedAt: NOW - age, windows: [{ kind: 'spend', percentUsed }] })
  assert.equal(mergeWindows([undated(90_000, 96), undated(0, 94)], NOW)[0].percentUsed, 96)
  assert.equal(mergeWindows([undated(400_000, 96), undated(0, 4)], NOW)[0].percentUsed, 4)
})
