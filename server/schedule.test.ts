import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scheduleDays, moveSlots, walkInSlot, moveText, cancelText } from './schedule.ts'
import type { Appt } from './store.ts'
import type { Hours } from './time.ts'

// Wed 2026-11-25 10:00 local
const now = new Date(2026, 10, 25, 10, 0).getTime()
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime()
const hours: Hours = { open: 9 * 60, close: 19 * 60, days: [1, 2, 3, 4, 5, 6] }
const appt = (id: string, name: string, start: number, extra: Partial<Appt> = {}): Appt =>
  ({ id, ownerId: 1, chatId: 1, via: 'business', name, start, end: start + 45 * 60_000, status: 'booked', ...extra })

test('scheduleDays: days, counts, closed Sunday, now/next and blocks', () => {
  const mine = [
    appt('past', 'Old', at(25, 9)),
    appt('cur', 'Dan', at(25, 9, 30)),
    appt('brk', 'Break', at(25, 13), { kind: 'block', chatId: 0 }),
    appt('m', 'Maria', at(25, 15, 45), { proposed: { start: at(25, 16, 30), at: now } }),
    appt('t', 'Chris', at(26, 10), { proposed: { start: at(27, 11), at: now } }),
  ]
  const days = scheduleDays(mine, hours, now)
  assert.deepEqual(days.map(d => d.label), ['Today · 1 left', 'Tmrw · 1 booked', 'Fri 27 · 0 booked', 'Sat 28 · 0 booked', 'Sun 29 · closed', 'Mon 30 · 0 booked', 'Tue 1 · 0 booked'])
  assert.deepEqual(days[0].appts.map(a => a.row), ['Now  Dan', '1:00 PM  Break', '3:45 PM  Maria · asked 4:30 PM'])
  assert.deepEqual(days[0].appts.map(a => [a.block, a.late]), [[false, true], [true, false], [false, true]])
  assert.equal(days[1].appts[0].row, '10:00 AM  Chris · asked Fri 11:00 AM')
  assert.equal(days[1].appts[0].late, false)
})

test('moveSlots: closest free times on the same day, never the current one', () => {
  const a = appt('m', 'Maria', at(25, 15, 45))
  const busy = [appt('x', 'X', at(25, 16, 45))] // the server leaves `a` itself out of busy
  assert.deepEqual(moveSlots(a, busy, hours, 45, now), [at(25, 15, 30), at(25, 16), at(25, 15, 15)])
})

test('moveSlots: tops up from the next day when the same day has few free times', () => {
  const a = appt('m', 'Maria', at(25, 17, 45))
  const busy = [{ start: at(25, 9), end: at(25, 17, 45) }, { start: at(26, 17, 30), end: at(26, 18, 30) }]
  assert.deepEqual(moveSlots(a, busy, hours, 45, now), [at(25, 18), at(25, 18, 15), at(26, 16, 45)])
})

test('moveSlots: a full day rolls to the next open day', () => {
  const a = appt('m', 'Maria', at(28, 15)) // Saturday
  const busy = [{ start: at(28, 9), end: at(28, 19) }]
  assert.deepEqual(moveSlots(a, busy, hours, 45, now), [at(30, 15), at(30, 14, 45), at(30, 15, 15)]) // Monday, Sunday closed
})

test('walkInSlot: next free start today, none when full', () => {
  assert.equal(walkInSlot([{ start: at(25, 9), end: at(25, 10, 20) }], hours, 45, now), at(25, 10, 30))
  assert.equal(walkInSlot([{ start: at(25, 9), end: at(25, 19) }], hours, 45, now), undefined)
})

test('messages to the customer', () => {
  assert.equal(moveText('Maria', at(27, 15, 45), at(27, 16, 30), now), 'Hi Maria, could we move your appointment from Friday at 3:45 PM to 4:30 PM? Reply yes, or tell me a time that works.')
  assert.equal(moveText('Maria', at(25, 15, 45), at(26, 9), now), 'Hi Maria, could we move your appointment from today at 3:45 PM to tomorrow at 9:00 AM? Reply yes, or tell me a time that works.')
  assert.equal(cancelText(at(27, 15, 45), now), 'Sorry, I need to cancel your appointment on Friday at 3:45 PM. Message me anytime to rebook.')
  assert.equal(cancelText(at(26, 10), now), 'Sorry, I need to cancel your appointment tomorrow at 10:00 AM. Message me anytime to rebook.')
})
