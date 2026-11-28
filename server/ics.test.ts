// Calendar links (iCal) and the daily break.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ical from 'node-ical'
import { busyIn, icsUrl } from './ics.ts'
import { askedTime, candidates, type Hours } from './time.ts'

const MIN = 60_000
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime() // November 2026, local time
const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')

test('calendar link: timed and weekly events are busy; all-day, free and cancelled ones are not', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:a', `DTSTART:${stamp(at(30, 10))}`, `DTEND:${stamp(at(30, 11))}`, 'SUMMARY:Dentist', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:b', `DTSTART:${stamp(at(23, 15))}`, `DTEND:${stamp(at(23, 16))}`, 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:School run', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:c', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261202', 'SUMMARY:Holiday', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:d', `DTSTART:${stamp(at(30, 12))}`, `DTEND:${stamp(at(30, 13))}`, 'TRANSP:TRANSPARENT', 'SUMMARY:Free', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:e', `DTSTART:${stamp(at(30, 14))}`, `DTEND:${stamp(at(30, 15))}`, 'STATUS:CANCELLED', 'SUMMARY:Off', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const busy = busyIn(ical.sync.parseICS(ics), at(28, 0), at(31, 0)) // Sat 28 .. Mon 30
  assert.deepEqual(busy.map(b => [b.start, b.end]).sort((x, y) => x[0] - y[0]), [[at(30, 10), at(30, 11)], [at(30, 15), at(30, 16)]])
})

test('calendar link: https or webcal only, never into a private network', () => {
  assert.equal(icsUrl('webcal://p01-caldav.icloud.com/published/2/abc'), 'https://p01-caldav.icloud.com/published/2/abc')
  for (const bad of ['http://example.com/a.ics', 'https://localhost/a.ics', 'https://127.0.0.1/a.ics', 'https://192.168.1.5/a.ics', 'https://100.101.106.15/a.ics', 'https://vibran.tail50386a.ts.net/a.ics', 'not a link'])
    assert.throws(() => icsUrl(bad), bad)
})

test('daily breaks: no slot overlaps one, and a time asked for inside one says so', () => {
  const hours: Hours = { open: 9 * 60, close: 18 * 60, days: [1], breaks: [{ start: 12 * 60, end: 13 * 60 }, { start: 15 * 60, end: 15 * 60 + 15 }] }
  const day = new Date(at(30, 0)).getTime() // Monday
  const slots = candidates({ when: { days: [day] }, busy: [], hours, slotMin: 45, now: at(29, 12), limit: 0 })
  assert.ok(slots.length > 0)
  assert.ok(slots.every(t => t + 45 * MIN <= at(30, 12) || t >= at(30, 13)), 'nothing between 11:15 and 1 PM')
  assert.ok(slots.includes(at(30, 11, 15)) && slots.includes(at(30, 13)))
  assert.ok(slots.every(t => t + 45 * MIN <= at(30, 15) || t >= at(30, 15, 15)), 'nothing over the 3:00 break')
  // A store from before breaks were a list keeps its one break.
  assert.ok(!candidates({ when: { days: [day] }, busy: [], hours: { open: 540, close: 1080, days: [1], break: { start: 720, end: 780 } }, slotMin: 45, now: at(29, 12), limit: 0 }).includes(at(30, 12)))
  assert.equal(askedTime({ when: { days: [day], atMin: 12 * 60 + 30 }, busy: [], hours, slotMin: 45, now: at(29, 12) })?.why, 'break')
})
