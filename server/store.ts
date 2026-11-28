import { readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Asked, Hours, Intent, When } from './time.ts'

export type Biz = {
  ownerId: number
  name: string
  connId?: string // Telegram Business connection; absent = plain-bot mode only
  rights?: { can_reply?: boolean; can_read_messages?: boolean } // Telegram's BusinessBotRights; absent on connections made before Booked read them
  connOff?: boolean // the owner removed Booked from Telegram Business (or Premium ended)
  google?: { refresh: string; calendarId: string }
  ics?: string[] // calendars shared as iCal links (Apple, Outlook, booking apps): read only
  hours: Hours
  slotMin: number
  info?: string // "Prices & info": the owner's own text, sent word for word to questions
  setupNeeded?: boolean // new, hasn't saved settings in the dashboard yet: the glasses ask for that first
}
export type Req = {
  id: string
  ownerId: number
  chatId: number
  via: 'business' | 'bot'
  name: string
  text: string
  at: number
  intent: Intent
  slots: number[]
  when?: When // the days and hours they asked about, so new times keep to them
  already?: boolean // they asked for the exact time they're already booked at
  gist?: string // short English summary, shown when the glasses can't draw the text
  lang?: string // language Booked replies in (ISO 639-1), see i18n.ts
  asked?: Asked // the exact time they asked for, when it isn't a normal free slot
  proposal?: { start: number; yes: boolean } // their answer to a move the owner proposed
  queued?: number // when the owner tapped "Later": it waits behind everything that came before
  snooze?: number // hidden from the glasses until then (after "Busy, reply later")
  promised?: boolean // the customer was told the owner will get back to them
  promisedBy?: number // the time Busy promised a reply by
  offer?: { start: number; at: number; move: boolean } // a time asked about ("Does that work?"), held for them until they answer
  msgs?: { id: number; text: string }[] // the Telegram messages behind `text`, so an edit or delete can re-read it
  picked?: number // the time a plain-bot customer tapped; the owner still confirms it
  kb?: number // the bot message holding the customer's time buttons
  status: 'new' | 'done'
}
export type Appt = {
  id: string
  ownerId: number
  chatId: number
  via: 'business' | 'bot'
  name: string
  start: number
  end: number
  gid?: string // Google Calendar event id
  made?: number // when it was booked or last moved
  status: 'booked' | 'cancelled'
  kind?: 'block' // time the owner blocked off (break, day off); no customer, chatId 0
  proposed?: { start: number; at: number } // owner asked the customer to move to `start`, at time `at`; awaiting their reply
}

type Data = {
  biz: Record<string, Biz>
  reqs: Req[]
  appts: Appt[]
  devices: Record<string, number> // device token -> ownerId
  pairs: Record<string, { code: string; ownerId?: number; token?: string; expires: number }>
  customers: Record<string, number> // plain-bot customer chat -> ownerId
  langs: Record<string, Record<string, string>> // ownerId -> customer chat -> their language, for messages the owner starts
  oauth: Record<string, { ownerId: number; expires: number }> // OAuth state nonce
  sessions: Record<string, { ownerId: number; expires: number; login?: boolean }> // dashboard: one-time login tokens and signed-in sessions
  offset: number // Telegram getUpdates offset
}

const FILE = process.env.STORE ?? 'data/store.json'

// shortcut: one JSON file rewritten on every change; move to SQLite if more than a few businesses use it.
// Starts empty only when there is no file yet. Any other read or parse error
// crashes the server: starting empty would overwrite the real data on the next save.
export function load(file = FILE): Data {
  let s: string
  try {
    s = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return { biz: {}, reqs: [], appts: [], devices: {}, pairs: {}, customers: {}, langs: {}, oauth: {}, sessions: {}, offset: 0 }
  }
  return JSON.parse(s.replace(/^\uFEFF/, '')) // a BOM, e.g. after editing the file in Notepad
}

export const db = load()
db.sessions ??= {} // stores written before the dashboard existed
db.langs ??= {}
export const langOf = (ownerId: number, chatId: number): string | undefined => db.langs[ownerId]?.[chatId]

export function save() {
  mkdirSync(dirname(FILE), { recursive: true })
  writeFileSync(FILE + '.tmp', JSON.stringify(db, null, 1))
  try {
    copyFileSync(FILE, FILE + '.bak') // the previous version, in case a bad write slips through
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  // Atomic replace so a crash never leaves half a file. Windows refuses it while another
  // process (antivirus, backup, a reader) has the file open, so retry for up to ~0.5 s.
  for (let i = 0; ; i++) {
    try {
      return renameSync(FILE + '.tmp', FILE)
    } catch (e) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

const DAY = 24 * 60 * 60_000

// Retention: handled requests (customer texts) go after 7 days; expired sign-ins,
// sessions and pairing codes as soon as they expire.
export function prune(now = Date.now()) {
  db.reqs = db.reqs.filter(r => r.status === 'new' || r.at > now - 7 * DAY)
  for (const [k, s] of Object.entries(db.sessions)) if (s.expires < now) delete db.sessions[k]
  for (const [k, p] of Object.entries(db.pairs)) if (p.expires < now) delete db.pairs[k]
  // Older stores kept a bare owner id with no expiry: those links are dropped too.
  for (const [k, o] of Object.entries(db.oauth)) if (typeof o !== 'object' || o.expires < now) delete db.oauth[k]
  save()
}

export const DEFAULT_HOURS: Hours = { open: 9 * 60, close: 19 * 60, days: [1, 2, 3, 4, 5, 6] }

export function bizFor(ownerId: number, name: string): Biz {
  return (db.biz[ownerId] ??= { ownerId, name, hours: DEFAULT_HOURS, slotMin: 45, setupNeeded: true })
}

export const id = () => Math.random().toString(36).slice(2, 10)
