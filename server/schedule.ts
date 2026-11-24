// The glasses' schedule browser (day -> appointments) and the messages for
// changes the owner starts from it. Pure, so it is unit-tested.
import type { Appt } from './store.ts'
import { freeSlots, label, midnight, nextDays, pickSlots, spoken, type Hours, type Interval } from './time.ts'
import { cardName } from './plan.ts'

const MIN = 60_000
const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// Whether Booked can message an appointment's customer. none: added by hand or
// blocked time, no chat. old: Telegram lets a business bot write only to chats with
// an incoming message in the last 24 h (23 h here, so a held message still makes it).
export type Reach = 'ok' | 'none' | 'old'
export function reach(a: Pick<Appt, 'chatId' | 'via' | 'kind'>, lastIn: number | undefined, now: number): Reach {
  if (!a.chatId || a.kind) return 'none'
  return a.via === 'business' && !(now - (lastIn ?? 0) < 23 * 60 * MIN) ? 'old' : 'ok'
}
// One line for the owner on why Booked won't message them.
export const reachNote = (r: Reach, name: string) =>
  r === 'none' ? `${name} has no Telegram chat (added by you)` : r === 'old' ? `Can't text ${name} from Booked (no message in 24 h)` : undefined

// A time the owner asked a customer to move to stays theirs until they answer,
// so nobody else is offered it. `skip`: the appointment being moved, whose own ask doesn't count.
export const proposalBusy = (appts: Appt[], now: number, skip?: Appt): Interval[] =>
  appts.flatMap(a => (a !== skip && a.status === 'booked' && a.proposed && a.proposed.start > now ? [{ start: a.proposed.start, end: a.proposed.start + (a.end - a.start) }] : []))

// Who "running late" reaches: customers in the chair up to 15 min, or still to come, soonest first.
export const lateList = (mine: Appt[], now: number) =>
  mine.filter(a => !a.kind && a.status === 'booked' && a.start > now - 15 * MIN && a.end > now).sort((a, b) => a.start - b.start)

export type Row = { id: string; name: string; when: string; row: string; block: boolean; late: boolean; reach: Reach }
export type Day = { label: string; appts: Row[] }

// The next 7 days. `mine`: the owner's booked appointments and blocks, sorted by start.
// Today lists only what hasn't ended; "N left" counts customers still to come.
export function scheduleDays(mine: Appt[], hours: Hours, now: number, reachOf: (a: Appt) => Reach = () => 'ok'): Day[] {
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
        const row = `${a === cur ? 'Now' : hm(a.start)}  ${a.kind ? `— ${who} —` : who}${asked}`
        return { id: a.id, name: who, when: label(a.start, now), row, block: !!a.kind, late: a === cur || a === next, reach: reachOf(a) }
      }),
    }
  })
}

// Three times to ask a customer to move to: the closest free times to their current
// one on the same day first, then the closest on the next days; listed in time order.
export function moveSlots(a: Appt, busy: Interval[], hours: Hours, slotMin: number, now: number): number[] {
  const day = midnight(a.start)
  const near = (days: number[]) => pickSlots({ when: { days, atMin: (a.start - day) / MIN }, busy, hours, slotMin, now, moving: a, text: '' })
  return [...new Set([...near([day]), ...near(nextDays(day, 8).slice(1))])].slice(0, 3).sort((x, y) => x - y)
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

export const lateText = (start: number, minutes: number) => `Running about ${minutes} min late, sorry! See you around ${hm(start + minutes * MIN)}.`

// The result line after telling several customers: who got it, who the owner must text.
export function lateResult(told: string[], skipped: string[], minutes: number): string {
  const rest = skipped.length ? `text ${skipped.join(', ')} yourself` : ''
  if (!told.length) return rest ? `Not sent: ${rest}` : 'Nobody left to tell'
  const head = told.length === 1 ? `Told ${told[0]}` : `Told ${told.length}`
  return rest ? `${head}, ${rest}` : `${head}: ${minutes} min late`
}
