import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freeSlots, parseWhen, guessIntent, type Hours } from './time.ts'

// Wed 2026-11-25 10:00 local
const now = new Date(2026, 10, 25, 10, 0).getTime()
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime()
const hours: Hours = { open: 9 * 60, close: 19 * 60, days: [1, 2, 3, 4, 5, 6] }

test('parseWhen: weekday + after', () => {
  const w = parseWhen('can I come Thursday after 5?', now)
  assert.deepEqual(w.days, [at(26, 0)])
  assert.equal(w.fromMin, 17 * 60)
})

test('parseWhen: tomorrow morning, at 3pm, default week', () => {
  assert.deepEqual(parseWhen('tomorrow morning?', now), { days: [at(26, 0)], fromMin: 0, toMin: 12 * 60 })
  const w = parseWhen('free at 3pm?', now)
  assert.equal(w.days.length, 7)
  assert.equal(w.fromMin, 14 * 60 + 30)
  assert.equal(parseWhen('saturday', now).days[0], at(28, 0))
})

test('freeSlots skips busy time and respects hours', () => {
  const slots = freeSlots({
    when: { days: [at(26, 0)], fromMin: 17 * 60 },
    busy: [{ start: at(26, 17), end: at(26, 17, 45) }],
    hours, slotMin: 45, now, limit: 3,
  })
  assert.deepEqual(slots, [at(26, 17, 45)]) // 18:30 + 45 min would run past the 19:00 close
})

test('freeSlots rolls to next open day and skips Sunday', () => {
  const slots = freeSlots({
    when: { days: [at(28, 0), at(29, 0), at(30, 0)], fromMin: 18 * 60 },
    busy: [], hours, slotMin: 45, now, limit: 3,
  })
  assert.deepEqual(slots, [at(28, 18), at(30, 18)]) // Sat, (Sun closed), Mon
})

test('freeSlots never offers past times today', () => {
  const slots = freeSlots({ when: { days: [at(25, 0)] }, busy: [], hours, slotMin: 60, now, limit: 1 })
  assert.deepEqual(slots, [at(25, 10, 15)])
})

test('freeSlots honours "after" for moves to later', () => {
  const slots = freeSlots({ when: { days: [at(26, 0)] }, busy: [], hours, slotMin: 45, now, limit: 1, after: at(26, 15, 10) })
  assert.deepEqual(slots, [at(26, 15, 15)])
})

test('guessIntent', () => {
  assert.equal(guessIntent('can I come Thursday after 5?'), 'book')
  assert.equal(guessIntent("sorry I can't make it tomorrow"), 'cancel')
  assert.equal(guessIntent('can we move my appointment to 6?'), 'move')
  assert.equal(guessIntent('how much is a beard trim'), 'other')
})
