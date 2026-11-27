// npm run demo: writes sample data to data/demo.json and starts a server on :8788 that
// never touches Telegram. Open the app with ?api=http://127.0.0.1:8788&token=demo
// and the dashboard with /admin?login=demo (works once per run).
import { writeFileSync, mkdirSync } from 'node:fs'
import { freeSlots, guessIntent, parseWhen, type Hours } from './time.ts'

const MIN = 60_000
const now = Date.now()
const T = Math.floor(now / (15 * MIN)) * 15 * MIN
const ownerId = 1
// Open every day but one five days out, so the schedule shows a day off whenever the demo runs.
const hours: Hours = { open: 8 * 60, close: 21 * 60, days: [0, 1, 2, 3, 4, 5, 6].filter(d => d !== (new Date(now).getDay() + 5) % 7) }
const dayAt = (days: number, h: number, m = 0) => {
  const d = new Date(now)
  d.setDate(d.getDate() + days)
  d.setHours(h, m, 0, 0)
  return d.getTime()
}
const tomorrowAt = (h: number, m = 0) => dayAt(1, h, m)

let n = 0
const appt = (name: string, chatId: number, start: number, len = 45, extra = {}) =>
  ({ id: `a${++n}`, ownerId, chatId, via: 'business', name, start, end: start + len * MIN, status: 'booked', ...extra })
const block = (name: string, start: number, len: number) => appt(name, 0, start, len, { kind: 'block' })

const appts = [
  appt('Dan', 101, T - 20 * MIN), // in the chair now
  appt('Maria', 102, T + 30 * MIN),
  appt('Alex', 103, T + 90 * MIN), // 15-min gap before: too short for a slot
  appt('Sam', 104, T + 180 * MIN, 45, { proposed: { start: T + 135 * MIN, at: now - 10 * MIN } }), // asked to take the one free slot before; walk-ins skip it
  block('Break', T + 225 * MIN, 30),
  appt('Rosa', 0, T + 255 * MIN, 45, { via: 'bot' }), // added by hand in the dashboard: no chat
  appt('Chris', 105, tomorrowAt(10)),
  block('Lunch', tomorrowAt(13), 60),
  appt('Lee', 106, tomorrowAt(16), 45, { proposed: { start: tomorrowAt(15), at: now - 30 * MIN } }), // asked to move, no answer yet
  appt('Nina', 107, tomorrowAt(17, 30)),
  appt('Kofi', 109, dayAt(2, 9, 30)),
  appt('Lucia', 110, dayAt(2, 14)),
  appt('Ivan', 111, dayAt(3, 11)),
  appt('Ana', 112, dayAt(3, 12)),
  appt('Tom', 113, dayAt(3, 18, 15)),
  appt('Zoe', 114, dayAt(4, 10, 45)),
  appt('Ben', 115, dayAt(6, 16)),
]

const req = (name: string, chatId: number, text: string, minsAgo: number, gist?: string) => {
  const intent = guessIntent(text)
  const moving = intent === 'move' ? appts.find(a => a.chatId === chatId) : undefined
  const after = moving && /\blater\b/.test(text) ? moving.start + 15 * MIN : undefined
  const when = parseWhen(text, now) // kept, as for a real message, so new times stay in what they asked
  const slots =
    intent === 'book' || intent === 'move'
      ? freeSlots({ when, busy: appts.filter(a => a !== moving), hours, slotMin: 45, now, limit: 3, after })
      : []
  return { id: `r${chatId}`, ownerId, chatId, via: 'business', name, text, gist, at: now - minsAgo * MIN, intent, slots, when, status: 'new' }
}
// Answered messages: Telegram lets Booked write only to chats with a customer message in the last 24 h.
const wrote = (chatId: number, hoursAgo: number) => ({ ...req('', chatId, 'thanks', hoursAgo * 60), id: `w${chatId}`, status: 'done' })

const data = {
  biz: { [ownerId]: { ownerId, name: "Vibran's Barbershop", connId: 'demo', hours, slotMin: 45, info: 'Haircut $30 · Skin fade $35 · Beard trim $15 · Kids $20. 12 Main St, next to the bakery.' } },
  reqs: [
    req('Jordan', 201, 'any chance tomorrow at 4:45?', 9), // a time he named: booked at once; the other time is asked about
    req('Maria', 102, 'running behind, can we move my appointment to later today?', 6, 'Move to later today?'), // the gist the AI would write
    req('Chris', 105, "so sorry, can't make it tomorrow, need to cancel", 4),
    req('Priya', 202, 'how much is a beard trim?', 2),
    req('Alex', 103, 'running 10 min late sorry', 1),
    req('Leo', 204, '(voice) hey, any chance you could fit me in tomorrow morning?', 1), // a voice note, transcribed
    // Read as its English twin (the demo has no model), shown and answered in Arabic.
    // 5:30 tomorrow is Nina's: the free times nearest it aren't what he asked, so the card asks first.
    { ...req('Omar', 203, 'tomorrow at 5:30?', 1), text: 'ممكن موعد بكرة الساعة 5:30؟', gist: 'Tomorrow at 5:30?', lang: 'ar' },
    ...[101, 104, 106, 109, 110, 111, 112, 113, 114].map(c => wrote(c, 3)), // Nina (107) and Ben (115) wrote days ago
  ],
  appts,
  devices: { demo: ownerId },
  pairs: {},
  customers: {},
  langs: { [ownerId]: { 111: 'ru', 203: 'ar' } }, // Ivan texts in Russian: running late, cancel and move reach him in Russian
  oauth: {},
  sessions: { demo: { ownerId, expires: now + 24 * 60 * MIN, login: true } },
  offset: 0,
}

mkdirSync('data', { recursive: true })
writeFileSync('data/demo.json', JSON.stringify(data, null, 1))
process.env.STORE = 'data/demo.json'
process.env.DEMO = '1'
process.env.PORT ??= '8788'
await import('./main.ts')
