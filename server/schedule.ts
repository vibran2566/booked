// The glasses' schedule browser (day -> appointments) and the messages for
// changes the owner starts from it. Pure, so it is unit-tested.
import type { Appt } from './store.ts'
import { freeSlots, label, midnight, nextDays, pickSlots, spoken, type Hours, type Interval } from './time.ts'
import { cardName } from './plan.ts'

const MIN = 60_000
const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

export type Row = { id: string; name: string; when: string; row: string; block: boolean; late: boolean }
export type Day = { label: string; appts: Row[] }

// The next 7 days. `mine`: the owner's booked appointments and blocks, sorted by start.
// Today lists only what hasn't ended; "N left" counts customers still to come.
export function scheduleDays(mine: Appt[], hours: Hours, now: number): Day[] {
  const people = mine.filter(a => !a.kind)
  const cur = people.find(a => a.start <= now && a.end > now)
  const next = people.find(a => a.start > now)
  return nextDays(now, 7).map((day, i) => {
    const appts = mine.filter(a => midnight(a.start) === day && a.end > now)
    const n = appts.filter(a => !a.kind && a.start > now).length
    const d = new Date(day)
    const name = i === 0 ? 'Today' : i === 1 ? 'Tmrw' : `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${d.getDate()}`
    const count = !appts.length && !hours.days.includes(d.getDay()) ? 'closed' : i === 0 ? `${n} left` : `${n} booked`
    return {
      label: `${name} · ${count}`,
      appts: appts.map(a => {
        const who = cardName(a.name)
        const p = a.proposed?.start
        const asked = p ? ` · asked ${midnight(p) === day ? hm(p) : label(p, now)}` : ''
        return { id: a.id, name: who, when: label(a.start, now), row: `${a === cur ? 'Now' : hm(a.start)}  ${who}${asked}`, block: !!a.kind, late: a === cur || a === next }
      }),
    }
  })
}

// Three times to ask a customer to move to: the closest free times to their current
// one on the same day first, then the closest on the next days.
export function moveSlots(a: Appt, busy: Interval[], hours: Hours, slotMin: number, now: number): number[] {
  const day = midnight(a.start)
  const near = (days: number[]) => pickSlots({ when: { days, atMin: (a.start - day) / MIN }, busy, hours, slotMin, now, moving: a, text: '' })
  return [...new Set([...near([day]), ...near(nextDays(day, 8).slice(1))])].slice(0, 3)
}

// The next free slot today, for a walk-in to take. Undefined when today is full or closed.
export const walkInSlot = (busy: Interval[], hours: Hours, slotMin: number, now: number): number | undefined =>
  freeSlots({ when: { days: [midnight(now)] }, busy, hours, slotMin, now, limit: 1, leadMin: 0 }).find(t => midnight(t) === midnight(now))

export const moveText = (name: string, from: number, to: number, now: number) =>
  `Hi ${name}, could we move your appointment from ${spoken(from, now)} to ${midnight(from) === midnight(to) ? hm(to) : spoken(to, now)}? Reply yes, or tell me a time that works.`

export function cancelText(start: number, now: number) {
  const when = spoken(start, now)
  return `Sorry, I need to cancel your appointment ${/^to/.test(when) ? '' : 'on '}${when}. Message me anytime to rebook.`
}
