// Free-slot search and the rule-based "when" parser. Times are epoch ms in the
// server's local zone (set TZ in .env to the business's zone).

export type Interval = { start: number; end: number }
export type Hours = { open: number; close: number; days: number[] } // minutes from midnight; days 0=Sun..6=Sat
// Which days the customer means, and an optional daily window in minutes from midnight.
export type When = { days: number[]; fromMin?: number; toMin?: number }

const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000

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

// First `limit` free starts of `slotMin` minutes inside opening hours and the
// customer's window, on a 15-minute grid, at least `leadMin` from now.
export function freeSlots(o: {
  when: When
  busy: Interval[]
  hours: Hours
  slotMin: number
  now: number
  limit: number
  leadMin?: number
  after?: number // no slot may start before this (e.g. "later" when moving)
}): number[] {
  const out: number[] = []
  const lead = (o.leadMin ?? 15) * MIN
  for (const day of [...o.when.days].sort((a, b) => a - b)) {
    if (!o.hours.days.includes(new Date(day).getDay())) continue
    const fromMin = Math.max(o.hours.open, o.when.fromMin ?? 0)
    const toMin = Math.min(o.hours.close, o.when.toMin ?? 24 * 60)
    const at = (m: number) => {
      const d = new Date(day)
      d.setHours(0, m, 0, 0)
      return d.getTime()
    }
    let start = at(fromMin)
    const earliest = Math.max(o.now + lead, o.after ?? 0)
    if (start < earliest) start = at(Math.ceil((earliest - day) / (15 * MIN)) * 15)
    const last = at(toMin)
    while (start + o.slotMin * MIN <= last) {
      const end = start + o.slotMin * MIN
      const clash = o.busy.find(b => b.start < end && b.end > start)
      if (!clash) {
        out.push(start)
        if (out.length >= o.limit) return out
        start = end
      } else {
        start = Math.ceil(clash.end / (15 * MIN)) * 15 * MIN
      }
    }
  }
  return out
}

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

  if (/\btomorrow\b|\btmrw?\b/.test(t)) days = [addDays(today, 1)]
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
  const time = (pre: string) => t.match(new RegExp(`\\b${pre}\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)?`))
  const mins = (m: RegExpMatchArray) => hourOf(Number(m[1]), m[3]) * 60 + Number(m[2] ?? 0)

  const after = time('after')
  const before = time('before')
  const at = time('(?:at|around|about|@)') ?? t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/)
  if (after) fromMin = mins(after)
  if (before) toMin = mins(before)
  if (!after && !before && at) {
    fromMin = mins(at) - 30
    toMin = mins(at) + 90
  }
  if (fromMin === undefined && toMin === undefined) {
    if (/\bmorning\b/.test(t)) [fromMin, toMin] = [0, 12 * 60]
    else if (/\bafternoon\b|\blunch\b/.test(t)) [fromMin, toMin] = [12 * 60, 17 * 60]
    else if (/\bevening\b|\btonight\b|\bafter work\b/.test(t)) fromMin = 17 * 60
  }

  return { days: days ?? nextDays(now, 7), fromMin, toMin }
}

export type Intent = 'book' | 'move' | 'cancel' | 'other'

export function guessIntent(text: string): Intent {
  const t = text.toLowerCase()
  if (/\bcancel|can'?t make it|cannot make it|won'?t make it\b/.test(t)) return 'cancel'
  if (/\b(move|reschedule|push|change)\b.*\b(appointment|booking|time|slot|it)\b|\binstead\b/.test(t)) return 'move'
  if (/\b(book|appointment|slot|available|availability|free|come in|come by|can i come|any time|haircut|cut|session|opening)\b/.test(t) || /\b(today|tomorrow|mon|tue|wed|thu|fri|sat|sun)/.test(t)) return 'book'
  return 'other'
}

export function label(t: number, now: number): string {
  const d = new Date(t)
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const days = Math.round((midnight(t) - midnight(now)) / DAY)
  const day = days === 0 ? 'Today' : days === 1 ? 'Tmrw' : d.toLocaleDateString('en-US', { weekday: 'short' })
  return `${day} ${time}`
}
