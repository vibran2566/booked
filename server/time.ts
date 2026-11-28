// Free-slot search and the rule-based "when" parser. Times are epoch ms in the
// server's local zone (set TZ in .env to the business's zone).

export type Interval = { start: number; end: number }
// Minutes from midnight; days 0=Sun..6=Sat are the open days. byDay overrides
// open/close for a weekday, so each day can keep its own hours.
// breaks: daily breaks on every open day; no slot overlaps them. break: the single break stores saved before breaks were a list.
export type Hours = { open: number; close: number; days: number[]; byDay?: { [day: number]: { open: number; close: number } }; breaks?: { start: number; end: number }[]; break?: { start: number; end: number } }
// Which days the customer means, an optional daily window and an optional exact
// time ("at 2:30"), all in minutes from midnight.
export type When = { days: number[]; fromMin?: number; toMin?: number; atMin?: number }

const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000

// The daily breaks, in minutes from midnight.
export const breaksOf = (h: Hours) => h.breaks ?? (h.break ? [h.break] : [])
// Whether [start, end) overlaps one of that day's breaks.
export const inBreak = (h: Hours, start: number, end: number) => {
  const day = midnight(start)
  return breaksOf(h).some(b => start < day + b.end * MIN && end > day + b.start * MIN)
}

export function midnight(t: number): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(dayStart: number, n: number): number {
  const d = new Date(dayStart)
  d.setDate(d.getDate() + n) // DST-safe, unlike adding n * DAY
  return d.getTime()
}

export function nextDays(now: number, count: number): number[] {
  const today = midnight(now)
  return Array.from({ length: count }, (_, i) => addDays(today, i))
}

type SlotQuery = {
  when: When
  busy: Interval[]
  hours: Hours
  slotMin: number
  now: number
  limit: number
  leadMin?: number
  after?: number // no slot may start before this (e.g. "later" when moving)
}

// Every free start of `slotMin` minutes on a 15-minute grid, inside opening hours
// and the customer's window, at least `leadMin` from now.
export function candidates(o: SlotQuery): number[] {
  const out: number[] = []
  const earliest = Math.max(o.now + (o.leadMin ?? 15) * MIN, o.after ?? 0)
  for (const day of [...o.when.days].sort((a, b) => a - b)) {
    const weekday = new Date(day).getDay()
    if (!o.hours.days.includes(weekday)) continue
    const h = o.hours.byDay?.[weekday] ?? o.hours
    const toMin = Math.min(h.close, o.when.toMin ?? 24 * 60) - o.slotMin
    const from = Math.max(h.open, o.when.fromMin ?? 0)
    // The grid runs from opening, whatever minute the customer's window starts at ("at 12:44" → 12:30, 12:45);
    // the exact time they named stays bookable off the grid ("at 12:50").
    const mins: number[] = []
    for (let m = h.open + Math.ceil((from - h.open) / 15) * 15; m <= toMin; m += 15) mins.push(m)
    const named = o.when.atMin
    if (named !== undefined && named >= from && named <= toMin && !mins.includes(named)) mins.push(named), mins.sort((a, b) => a - b)
    for (const m of mins) {
      const d = new Date(day)
      d.setHours(0, m, 0, 0)
      const start = d.getTime()
      const end = start + o.slotMin * MIN
      if (start >= earliest && !inBreak(o.hours, start, end) && !o.busy.some(b => b.start < end && b.end > start)) out.push(start)
    }
  }
  return out
}

const minuteOfDay = (t: number) => (t - midnight(t)) / MIN

// Up to `limit` slots to offer. With an exact time asked for, the closest free
// times come first; otherwise the earliest, spread at least one slot apart. If
// nothing fits the customer's window, the nearest free times on those days; if
// those days are full or closed, the next open days after them.
export function freeSlots(o: SlotQuery, fellBack = false): number[] {
  const all = candidates(o)
  if (!all.length && (o.when.fromMin !== undefined || o.when.toMin !== undefined)) {
    const target = o.when.atMin ?? o.when.fromMin ?? o.when.toMin
    return freeSlots({ ...o, when: { days: o.when.days, atMin: target } }, fellBack)
  }
  if (!all.length && !fellBack && o.when.days.length) {
    const next = addDays(Math.max(...o.when.days), 1)
    return freeSlots({ ...o, when: { days: Array.from({ length: 7 }, (_, i) => addDays(next, i)), atMin: o.when.atMin } }, true)
  }
  if (o.when.atMin !== undefined) {
    // The first day with a free time within an hour of the one asked for: "at 4"
    // after 4 PM today means tomorrow at 4, not tonight at 6:15. No such day: the
    // closest times on the first day that has any.
    const target = o.when.atMin
    const gap = (t: number) => Math.abs(minuteOfDay(t) - target)
    const day = midnight(all.find(t => gap(t) <= 60) ?? all[0])
    return all
      .filter(t => midnight(t) === day)
      .sort((a, b) => gap(a) - gap(b))
      .slice(0, o.limit)
  }
  const out: number[] = []
  for (const t of all) {
    if (out.length && t < out[out.length - 1] + o.slotMin * MIN) continue
    out.push(t)
    if (out.length >= o.limit) break
  }
  return out
}

export type Asked = { start: number; why: 'taken' | 'break' | 'past' | 'too soon' | 'closed' | 'after hours' | 'before open' | 'day off' }

// The exact time a customer asked for ("at 7") when it can't be offered as a normal
// slot, so the card can say why. Up to 3 h outside opening hours (or on a day off)
// it may still be free for the owner to take; further out ("midnight") it's closed.
export function askedTime(o: Omit<SlotQuery, 'limit' | 'after'>): Asked | undefined {
  const atMin = o.when.atMin
  if (atMin === undefined || !o.when.days.length) return
  const lead = o.now + (o.leadMin ?? 15) * MIN
  const at = (day: number) => new Date(day).setHours(0, atMin, 0, 0)
  const inHours = (day: number) => candidates({ ...o, when: { days: [day] }, busy: [], now: 0, leadMin: 0, limit: 0 })
  const days = [...o.when.days].sort((a, b) => a - b)
  // "at 4" with no day named means the next open day whose 4 o'clock hasn't passed.
  const start = at(days.find(d => at(d) > o.now && inHours(d).length) ?? days.find(d => at(d) > o.now) ?? days[0])
  const end = start + o.slotMin * MIN
  if (start < lead) return { start, why: start < o.now ? 'past' : 'too soon' }
  if (o.busy.some(b => b.start < end && b.end > start)) return { start, why: 'taken' }
  if (inBreak(o.hours, start, end)) return { start, why: 'break' }
  const open = inHours(midnight(start))
  if (start >= open[0] && start <= open[open.length - 1]) return // a normal free slot
  if (!open.length) return { start, why: 'day off' }
  const margin = 3 * 60 * MIN
  if (start < open[0] - margin || start > open[open.length - 1] + margin) return { start, why: 'closed' }
  return { start, why: start < open[0] ? 'before open' : 'after hours' }
}

// Times customers name go to the nearest 5 minutes: "12:44" means 12:45.
export const round5 = (min: number) => Math.round(min / 5) * 5

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

// Hour without am/pm: 1-7 means afternoon, 8-11 morning, 12 noon.
function hourOf(h: number, ampm?: string): number {
  if (ampm) return (h % 12) + (ampm.startsWith('p') ? 12 : 0)
  return h <= 7 ? h + 12 : h
}

// Understands the common phrasings: today/tomorrow/weekdays/weekend/next week,
// after/before/at/around N, morning/afternoon/evening. Falls back to the next 7 days.
export function parseWhen(text: string, now: number): When {
  const t = text.toLowerCase()
  const today = midnight(now)
  let days: number[] | undefined

  if (/\btomorrow\b|\btmrw?\b|\btmo\b|\b2morrow\b/.test(t)) days = [addDays(today, 1)]
  else if (/\btoday\b|\btonight\b|\bthis (afternoon|evening|morning)\b/.test(t)) days = [today]
  else if (/\bweekend\b/.test(t)) days = nextDays(now, 8).filter(d => [0, 6].includes(new Date(d).getDay())).slice(0, 2)
  else if (/\bnext week\b/.test(t)) {
    const toMonday = ((8 - new Date(today).getDay()) % 7) || 7
    days = Array.from({ length: 7 }, (_, i) => addDays(today, toMonday + i))
  } else {
    const m = t.match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/)
    if (m) {
      const diff = (WEEKDAYS.indexOf(m[1]) - new Date(today).getDay() + 7) % 7
      days = [addDays(today, diff)]
    }
  }

  let fromMin: number | undefined
  let toMin: number | undefined
  let atMin: number | undefined
  // "2:30", "2;30" and "2.30" are all half past two.
  const time = (pre: string) => t.match(new RegExp(`\\b${pre}\\s*(\\d{1,2})(?:[:;.](\\d{2}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)?`))
  const mins = (m: RegExpMatchArray) => round5(hourOf(Number(m[1]), m[3]) * 60 + Number(m[2] ?? 0))

  const after = time('after')
  const before = time('before')
  const at = time('(?:at|around|about|@|for)') ?? t.match(/\b(\d{1,2})(?:[:;.](\d{2}))?\s*(am|pm)\b/) ?? t.match(/\b(\d{1,2})[:;.](\d{2})\b/)
  if (after) fromMin = mins(after)
  if (before) toMin = mins(before)
  if (!after && !before && at) {
    atMin = mins(at)
    fromMin = atMin - 60
    toMin = atMin + 120
  }
  if (fromMin === undefined && toMin === undefined) {
    if (/\bmorning\b/.test(t)) [fromMin, toMin] = [0, 12 * 60]
    else if (/\bafternoon\b|\blunch\b/.test(t)) [fromMin, toMin] = [12 * 60, 17 * 60]
    else if (/\bevening\b|\btonight\b|\bafter work\b/.test(t)) fromMin = 17 * 60
  }

  return { days: days ?? nextDays(now, 7), fromMin, toMin, atMin }
}

// ack: a thank-you or okay that needs no answer, so it never reaches the glasses.
export type Intent = 'book' | 'move' | 'cancel' | 'other' | 'ack'

// Several quick messages arrive joined by " / ". The latest one with a clear
// intent word wins ("move my appt" then "3 is good" is still a move); a bare
// day or time counts as booking only when no message says what they want.
export function guessIntent(text: string): Intent {
  const t = text.toLowerCase()
  for (const part of t.split(' / ').reverse()) {
    if (/\b(nvm|never ?mind|forget it)\b/.test(part)) return 'other'
    if (/\bcancel|can'?t make it|cannot make it|won'?t make it\b/.test(part)) return 'cancel'
    if (/\b(move|reschedule|push|change|switch)\b.*\b(appointment|appt|booking|time|slot|it|stuff|me)\b|\binstead\b/.test(part)) return 'move'
    if (/\b(book|appt|appointment|slot|spot|available|availability|free|come in|come by|can i come|get (me )?in|fit (me )?in|squeeze|any time|session|opening)\b/.test(part)) return 'book'
  }
  if (/\b(today|tonight|tomorrow|tmrw?|mon|tue|wed|thu|fri|sat|sun)/.test(t) || /\b\d{1,2}([:;.]\d{2})?\s*(am|pm)\b|\b\d{1,2}[:;.]\d{2}\b/.test(t)) return 'book'
  return 'other'
}

// Six or more days out the weekday alone could mean this week or next, so the date is added.
const far = (t: number, now: number) => Math.round((midnight(t) - midnight(now)) / DAY) >= 6

export function label(t: number, now: number): string {
  const d = new Date(t)
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const days = Math.round((midnight(t) - midnight(now)) / DAY)
  const day = days === 0 ? 'Today' : days === 1 ? 'Tmrw' : d.toLocaleDateString('en-US', far(t, now) ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short' }).replace(',', '')
  return `${day} ${time}`
}

// The slots to offer for a request. When moving, the booking's own time counts as
// free but is never offered back, and "later" only offers times after it.
export function pickSlots(o: Omit<SlotQuery, 'limit' | 'after'> & { moving?: Interval; text: string }): number[] {
  const after = o.moving && /\blater\b/i.test(o.text) ? o.moving.start + 15 * MIN : undefined
  return freeSlots({ ...o, limit: 4, after })
    .filter(t => t !== o.moving?.start)
    .slice(0, 3)
}

// "tomorrow at 5:45 PM" / "Thursday at 5:45 PM" / "Friday, December 4 at 9:00 AM", for messages to customers.
export function spoken(t: number, now: number): string {
  const days = Math.round((midnight(t) - midnight(now)) / DAY)
  const day = days === 0 ? 'today' : days === 1 ? 'tomorrow' : new Date(t).toLocaleDateString('en-US', far(t, now) ? { weekday: 'long', month: 'long', day: 'numeric' } : { weekday: 'long' })
  return `${day} at ${new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
}
