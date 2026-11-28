// Busy times from calendars shared as an iCal link (Apple iCloud, Outlook, booking apps).
// Read only: Booked skips these times but never writes to them.
import ical from 'node-ical'
import type { Interval } from './time.ts'

const TTL = 5 * 60_000 // a calendar link is fetched at most every 5 min
const cache = new Map<string, { at: number; data: Record<string, any> }>()

// The owner's link, as https. The server fetches it, so links into a private network are refused.
export function icsUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(String(raw).trim().replace(/^webcals?:\/\//i, 'https://'))
  } catch {
    throw new Error("That isn't a link")
  }
  if (u.protocol !== 'https:') throw new Error('Use the calendar’s https:// or webcal:// link')
  const h = u.hostname.toLowerCase()
  if (/^(localhost|0\.|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[)/.test(h) || /\.(local|internal|ts\.net)$/.test(h))
    throw new Error('That link points inside a private network')
  return u.toString()
}

async function load(url: string): Promise<Record<string, any>> {
  const hit = cache.get(url)
  if (hit && Date.now() - hit.at < TTL) return hit.data
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { Accept: 'text/calendar' } })
  if (!r.ok) throw new Error(`The calendar link answered ${r.status}`)
  const text = await r.text()
  if (text.length > 5_000_000) throw new Error('That calendar is too large')
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error("That link isn't an iCal calendar")
  const data = ical.sync.parseICS(text) as Record<string, any>
  cache.set(url, { at: Date.now(), data })
  return data
}

// Timed events between from and to, recurring ones expanded. All-day entries (holidays,
// reminders) don't block times, as with Google; neither do events marked free or cancelled.
export function busyIn(data: Record<string, any>, from: number, to: number): Interval[] {
  const out: Interval[] = []
  for (const ev of Object.values(data)) {
    if (ev?.type !== 'VEVENT' || ev.transparency === 'TRANSPARENT' || ev.status === 'CANCELLED') continue
    for (const i of ical.expandRecurringEvent(ev, { from: new Date(from), to: new Date(to), expandOngoing: true })) {
      if (i.isFullDay || !i.start || !i.end) continue
      const start = +i.start
      const end = +i.end
      if (end > from && start < to) out.push({ start, end })
    }
  }
  return out
}

// All the owner's links; one that fails is skipped (and logged), the rest still count.
export async function icsBusy(urls: string[], from: number, to: number): Promise<Interval[]> {
  const all = await Promise.all(
    urls.map(u => load(u).then(d => busyIn(d, from, to)).catch(e => (console.warn('Calendar link failed:', (e as Error).message), []))),
  )
  return all.flat()
}

// Checks a new link: it loads, and says how many busy times it has in the next two weeks.
export async function icsCheck(url: string): Promise<number> {
  cache.delete(url)
  const now = Date.now()
  return busyIn(await load(url), now, now + 14 * 24 * 60 * 60_000).length
}
