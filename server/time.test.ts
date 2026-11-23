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
  assert.deepEqual(parseWhen('tomorrow morning?', now), { days: [at(26, 0)], fromMin: 0, toMin: 12 * 60, atMin: undefined })
  const w = parseWhen('free at 3pm?', now)
  assert.equal(w.days.length, 7)
  assert.equal(w.atMin, 15 * 60)
  assert.deepEqual(parseWhen('can you get me in at 2;30 tmr', now).days, [at(26, 0)])
  assert.equal(parseWhen('can you get me in at 2;30 tmr', now).atMin, 14 * 60 + 30)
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

test('freeSlots uses per-day hours when set', () => {
  const short: Hours = { ...hours, byDay: { 6: { open: 10 * 60, close: 14 * 60 } } } // Saturday 10-2
  const slots = freeSlots({ when: { days: [at(27, 0), at(28, 0)], fromMin: 13 * 60 }, busy: [], hours: short, slotMin: 45, now, limit: 4 })
  assert.deepEqual(slots, [at(27, 13), at(27, 13, 45), at(27, 14, 30), at(27, 15, 15)]) // Friday keeps 9-7
  const sat = freeSlots({ when: { days: [at(28, 0)], fromMin: 13 * 60 }, busy: [], hours: short, slotMin: 45, now, limit: 4 })
  assert.deepEqual(sat, [at(28, 13)]) // closes at 2, so one 45-min slot after 1
})

test('freeSlots never offers past times today', () => {
  const slots = freeSlots({ when: { days: [at(25, 0)] }, busy: [], hours, slotMin: 60, now, limit: 1 })
  assert.deepEqual(slots, [at(25, 10, 15)])
})

test('freeSlots honours "after" for moves to later', () => {
  const slots = freeSlots({ when: { days: [at(26, 0)] }, busy: [], hours, slotMin: 45, now, limit: 1, after: at(26, 15, 10) })
  assert.deepEqual(slots, [at(26, 15, 15)])
})

test('freeSlots puts the closest times first when an exact time is asked for', () => {
  const slots = freeSlots({ when: { days: [at(26, 0)], fromMin: 14 * 60, toMin: 17 * 60, atMin: 15 * 60 }, busy: [{ start: at(26, 15, 45), end: at(26, 16, 30) }], hours, slotMin: 45, now, limit: 3 })
  assert.deepEqual(slots, [at(26, 15), at(26, 14, 45), at(26, 14, 30)])
})

test('freeSlots offers the nearest free times when the asked window is full', () => {
  const slots = freeSlots({ when: { days: [at(26, 0)], fromMin: 13 * 60 + 30, toMin: 16 * 60 + 30, atMin: 14 * 60 + 30 }, busy: [{ start: at(26, 13), end: at(26, 17) }], hours, slotMin: 45, now, limit: 3 })
  assert.deepEqual(slots, [at(26, 12, 15), at(26, 12), at(26, 17)])
})

test('guessIntent', () => {
  assert.equal(guessIntent('can I come Thursday after 5?'), 'book')
  assert.equal(guessIntent("sorry I can't make it tomorrow"), 'cancel')
  assert.equal(guessIntent('can we move my appointment to 6?'), 'move')
  assert.equal(guessIntent('how much is a beard trim'), 'other')
  assert.equal(guessIntent('yo wsp'), 'other')
  assert.equal(guessIntent('yo wsp / can you get me in at 2:30 on wed'), 'book')
  assert.equal(guessIntent('yo wsp / can you get me in at 2:30 on wed / actually nvm sorry'), 'other')
  assert.equal(guessIntent('Can we move my stuff to later? / 3 is good'), 'move')
  assert.equal(guessIntent('Can i get an appt in at 2:30?'), 'book')
})
