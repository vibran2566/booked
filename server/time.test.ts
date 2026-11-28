import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askedTime, freeSlots, parseWhen, guessIntent, label, spoken, type Hours } from './time.ts'
import { card } from './plan.ts'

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

test('odd minutes: named times round to 5, offered times stay on the grid', () => {
  const w = parseWhen('Yo can I get a cut at 12:44 on Friday', now)
  assert.equal(w.atMin, 12 * 60 + 45)
  assert.deepEqual(freeSlots({ when: w, busy: [], hours, slotMin: 45, now, limit: 3 }), [at(27, 12, 45), at(27, 12, 30), at(27, 13)])
  const odd = parseWhen('at 12:50 friday?', now)
  assert.equal(odd.atMin, 12 * 60 + 50)
  assert.deepEqual(freeSlots({ when: odd, busy: [], hours, slotMin: 45, now, limit: 3 }), [at(27, 12, 50), at(27, 12, 45), at(27, 13)])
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

test('askedTime says why an exact time is not a normal slot', () => {
  const q = (when: { days: number[]; atMin: number }, t = now) => askedTime({ when, busy: [{ start: at(26, 14), end: at(26, 14, 45) }], hours, slotMin: 45, now: t })
  assert.equal(q({ days: [at(26, 0)], atMin: 13 * 60 }), undefined) // free, in hours
  assert.deepEqual(q({ days: [at(26, 0)], atMin: 14 * 60 + 30 }), { start: at(26, 14, 30), why: 'taken' })
  assert.deepEqual(q({ days: [at(25, 0)], atMin: 9 * 60 }), { start: at(25, 9), why: 'past' })
  assert.deepEqual(q({ days: [at(25, 0)], atMin: 10 * 60 + 5 }), { start: at(25, 10, 5), why: 'too soon' })
  // Mon 6:06 PM "change me to 7 today": last start is 6:15, so after hours but bookable.
  assert.deepEqual(q({ days: [at(23, 0)], atMin: 19 * 60 }, at(23, 18, 6)), { start: at(23, 19), why: 'after hours' })
  assert.deepEqual(q({ days: [at(26, 0)], atMin: 18 * 60 + 30 }), { start: at(26, 18, 30), why: 'after hours' })
  assert.deepEqual(q({ days: [at(27, 0)], atMin: 7 * 60 }), { start: at(27, 7), why: 'before open' })
  assert.deepEqual(q({ days: [at(29, 0)], atMin: 13 * 60 }), { start: at(29, 13), why: 'day off' })
  assert.deepEqual(q({ days: [at(26, 0)], atMin: 0 }), { start: at(26, 0), why: 'closed' })
  // No day named: the next open day whose 2 PM is still ahead (Thursday here, taken).
  assert.deepEqual(q({ days: [at(25, 0), at(26, 0), at(27, 0)], atMin: 14 * 60 }, at(25, 15)), { start: at(26, 14), why: 'taken' })
  // ...skipping the closed Sunday.
  assert.equal(q({ days: [at(28, 0), at(29, 0), at(30, 0)], atMin: 14 * 60 }, at(28, 15)), undefined)
})

test('card: asked-time row or note, proposal answers, never more than 5 rows', () => {
  const appt = { start: at(26, 15, 45), end: at(26, 16, 30) }
  const slots = [at(26, 18, 15), at(26, 18), at(26, 17, 45)]
  const labels = (c: ReturnType<typeof card>) => c.options.map(o => o.label)
  const late = card({ intent: 'move', slots, asked: { start: at(25, 19), why: 'after hours' } }, appt, now)
  assert.deepEqual(labels(late), ['Move to Today 7:00 PM (after hours)', 'More times…', "Busy: say I'll reply soon", 'Remind me in 15 min', 'Clear (send nothing)'])
  assert.equal(late.options[0].id, `slot:${at(25, 19)}`)
  assert.equal(card({ intent: 'book', slots, asked: { start: at(26, 14), why: 'taken' } }, undefined, now).note, 'Tmrw 2:00 PM is taken')
  const yes = card({ intent: 'move', slots: [at(26, 13)], proposal: { start: at(26, 13), yes: true } }, appt, now)
  assert.deepEqual(labels(yes), ['Move to Tmrw 1:00 PM (they said yes)', "Busy: say I'll reply soon", 'Remind me in 15 min', 'Clear (send nothing)'])
  const no = card({ intent: 'other', slots: [], proposal: { start: at(26, 13), yes: false } }, appt, now)
  assert.equal(no.note, 'Said no to Tmrw 1:00 PM')
  assert.deepEqual(no.options[0], { id: 'confirm', label: 'Keep Tmrw 3:45 PM' })
  assert.equal(card({ intent: 'book', slots: [] }, undefined, now).note, 'No free times found')
})

test('label and spoken add the date 6+ days out, so next week never reads as this week', () => {
  assert.equal(label(at(25, 15), now), 'Today 3:00 PM')
  assert.equal(label(at(26, 9), now), 'Tmrw 9:00 AM')
  assert.equal(label(at(30, 9), now), 'Mon 9:00 AM') // 5 days out
  assert.equal(label(new Date(2026, 11, 1, 9).getTime(), now), 'Tue Dec 1 9:00 AM') // 6 days out
  assert.equal(label(new Date(2026, 11, 4, 9).getTime(), now), 'Fri Dec 4 9:00 AM') // next Friday
  assert.equal(spoken(at(27, 9), now), 'Friday at 9:00 AM')
  assert.equal(spoken(new Date(2026, 11, 4, 9).getTime(), now), 'Friday, December 4 at 9:00 AM')
})
