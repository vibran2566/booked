// Owner dashboard at /admin: business settings, the schedule and blocked time.
// The owner signs in with a one-time link the bot sends for /admin; after that a
// cookie session, scoped to their own business.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { db, save, id, langOf, type Biz, type Appt } from './store.ts'
import { breaksOf, candidates, label, midnight, nextDays, type Interval } from './time.ts'
import type { Reach } from './schedule.ts'
import { authUrl, googleReady, googleInsert, googleMove, googleDelete } from './google.ts'
import { icsUrl, icsCheck } from './ics.ts'
import { miniAppUser } from './tgauth.ts'
import { say } from './i18n.ts'

// What the dashboard borrows from main.ts (calendar lookup, Telegram, the undo window).
type Deps = {
  busyTimes: (biz: Biz, from: number, to: number, skipAppt?: string) => Promise<Interval[]>
  send: (biz: Biz, chatId: number, via: Appt['via'], text: string) => Promise<unknown>
  hold: (ownerId: number, label: string, reqId: string | undefined, run: () => Promise<string>) => { id: string; label: string; sendAt: number }
  undo: (ownerId: number, pendingId: string) => string
  notices: Map<number, { text: string; at: number }>
  reach: (a: Appt) => Reach // whether Booked can message this booking's customer now
  cards: (ownerId: number) => object[] // the waiting requests with the glasses card's options
  choose: (ownerId: number, reqId: string, option: string) => Promise<object> // picks one, as the glasses do
  more: (ownerId: number, reqId: string) => Promise<object> // More times for a card, as on the glasses
  appt: (ownerId: number, action: string, b: object) => Promise<object> // the glasses' schedule actions: propose (ask to move), late
  setupDone: (biz: Biz) => Promise<void> // the bot's "You're all set" after the first save
  bot: () => string // the bot's @username
}

const MIN = 60_000
const LOGIN_MS = 10 * MIN
const SESSION_MS = 30 * 24 * 60 * MIN
const MINI_APP_MS = 24 * 60 * MIN

// The phone is usually on the same Wi-Fi, so a private LAN address beats e.g. Tailscale's 100.x.
const ips = () => Object.values(networkInterfaces()).flat().flatMap(i => (i && i.family === 'IPv4' && !i.internal ? [i.address] : []))
const lanIp = () => ips().find(a => /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a)) ?? ips()[0] ?? 'localhost'
export const base = () => process.env.PUBLIC_URL?.replace(/\/$/, '') ?? `http://${lanIp()}:${process.env.PORT ?? 8787}`

const dropExpired = (now = Date.now()) => {
  for (const [k, s] of Object.entries(db.sessions)) if (s.expires < now) delete db.sessions[k]
}

export function loginLink(ownerId: number): string {
  const now = Date.now()
  dropExpired(now)
  const token = crypto.randomUUID()
  db.sessions[token] = { ownerId, expires: now + LOGIN_MS, login: true }
  save()
  return `${base()}/admin?login=${token}`
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
}
const fail = (status: number, message: string) => Object.assign(new Error(message), { status })

export async function readBody(req: http.IncomingMessage): Promise<any> {
  let s = ''
  for await (const chunk of req) {
    s += chunk
    if (s.length > 10_000) throw fail(413, 'Body too large')
  }
  try {
    return s ? JSON.parse(s) : {}
  } catch {
    throw fail(400, 'Bad JSON')
  }
}

const int = (v: unknown, min: number, max: number, what: string): number => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw fail(400, `Check the ${what}`)
  return v as number
}
const str = (v: unknown, max: number, what: string): string => {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > max) throw fail(400, `Check the ${what}`)
  return s
}

// A start time from a business-local day (its midnight, as the dashboard got it) and minutes into it.
function startAt(day: unknown, min: unknown): number {
  if (!Number.isInteger(day) || midnight(day as number) !== day) throw fail(400, 'Bad day')
  // Today up to a year ahead: nothing in 1970 or the year 3000.
  if ((day as number) < midnight(Date.now()) || (day as number) > Date.now() + 366 * 24 * 60 * MIN) throw fail(400, 'Pick a day from today to a year ahead')
  return new Date(day as number).setHours(0, int(min, 0, 24 * 60 - 1, 'time'), 0, 0)
}

const minuteOfDay = (t: number) => new Date(t).getHours() * 60 + new Date(t).getMinutes()

// Opening hours as seven entries, Sunday first: null on days off.
const week = (biz: Biz) =>
  Array.from({ length: 7 }, (_, d) => (biz.hours.days.includes(d) ? biz.hours.byDay?.[d] ?? { open: biz.hours.open, close: biz.hours.close } : null))

// Inside Telegram the page may run in an iframe (Telegram Web) where cookies are
// blocked, so the Mini App sends its session id in a header instead.
function cookieSession(req: http.IncomingMessage) {
  const header = req.headers['x-booked-session']
  const sid = (typeof header === 'string' ? header : req.headers.cookie?.match(/(?:^|;\s*)booked_admin=([\w-]+)/)?.[1]) ?? ''
  const s = Object.hasOwn(db.sessions, sid) ? db.sessions[sid] : undefined
  return s && !s.login && s.expires > Date.now() && db.biz[s.ownerId] ? { sid, ownerId: s.ownerId } : undefined
}

const cookie = (sid: string, maxAge: number) =>
  `booked_admin=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${base().startsWith('https:') ? '; Secure' : ''}`

export async function admin(req: http.IncomingMessage, res: http.ServerResponse, url: URL, deps: Deps) {
  res.removeHeader('Access-Control-Allow-Origin') // cookie-signed routes are for this page only, never other sites
  try {
    await route(req, res, url, deps)
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500
    if (status === 500) console.error(req.url, e)
    json(res, status, { error: (e as Error).message })
  }
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, url: URL, deps: Deps) {
  const path = url.pathname
  const post = req.method === 'POST'
  if (path === '/admin') {
    const page = await readFile('web/admin.html')
    // Framing only by Telegram Web (the Mini App runs in an iframe there) and Booked's own phone
    // screen in the Even app (served by this server, or by the Even app from 127.0.0.1).
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "frame-ancestors 'self' https://web.telegram.org http://127.0.0.1:* http://localhost:*" }).end(page)
  }

  // Opened as a Telegram Mini App: Telegram's signed user data is the sign-in.
  if (path === '/api/admin/tg' && post) {
    const userId = miniAppUser(String((await readBody(req)).initData ?? ''), process.env.TELEGRAM_BOT_TOKEN ?? '')
    if (!userId) return json(res, 401, { error: 'Telegram sign-in failed. Close and reopen Booked from the bot.' })
    if (!db.biz[userId]) return json(res, 403, { error: 'This Telegram account has no Booked business yet. Send /start setup to the bot.' })
    // Every open of the Mini App signs in afresh, so its sessions only need to outlast one open.
    dropExpired()
    const sid = crypto.randomUUID()
    db.sessions[sid] = { ownerId: userId, expires: Date.now() + MINI_APP_MS }
    save()
    return json(res, 200, { sid })
  }

  // Opened from Booked in the Even app: the glasses' link to Booked signs the owner in, no
  // Telegram round trip. It already allows everything the glasses do, so this adds no access.
  if (path === '/api/admin/device' && post) {
    const token = String((await readBody(req)).token ?? '')
    const ownerId = Object.hasOwn(db.devices, token) ? db.devices[token] : undefined
    if (!ownerId || !db.biz[ownerId]) return json(res, 401, { error: 'These glasses are no longer linked. Open Booked on your glasses to link them again.' })
    dropExpired()
    const sid = crypto.randomUUID()
    db.sessions[sid] = { ownerId, expires: Date.now() + SESSION_MS }
    save()
    res.setHeader('Set-Cookie', cookie(sid, SESSION_MS / 1000))
    return json(res, 200, { sid })
  }

  // Exchanged by the page with a POST, so a link preview fetching the URL can't use it up.
  if (path === '/api/admin/login' && post) {
    const token = String((await readBody(req)).token)
    const t = Object.hasOwn(db.sessions, token) ? db.sessions[token] : undefined
    if (!t?.login || t.expires < Date.now()) return json(res, 401, { error: 'This sign-in link has expired or was already used. Send /admin to the bot for a new one.' })
    delete db.sessions[token]
    const sid = crypto.randomUUID()
    db.sessions[sid] = { ownerId: t.ownerId, expires: Date.now() + SESSION_MS }
    save()
    res.setHeader('Set-Cookie', cookie(sid, SESSION_MS / 1000))
    return json(res, 200, { ok: true })
  }

  const session = cookieSession(req)
  if (!session) return json(res, 401, { error: 'Signed out' })
  const { ownerId } = session
  const biz = db.biz[ownerId]
  const now = Date.now()
  const b = post ? await readBody(req) : {}

  const mine = (apptId: unknown): Appt => {
    const a = db.appts.find(a => a.id === apptId && a.ownerId === ownerId && a.status === 'booked')
    if (!a) throw fail(404, 'That booking was already changed. Refresh to see the latest.')
    return a
  }
  const clashes = async (start: number, end: number, skip?: string) =>
    (await deps.busyTimes(biz, start, end, skip)).some(x => x.start < end && x.end > start)
  const summary = (a: Appt) => `${a.name} (Booked)`
  // Only Telegram customers Booked can still reach get messages: manual bookings and blocked
  // time have no chat, and Telegram closes a business chat 24 h after the customer's last message.
  const messages = (a: Appt) => !!b.notify && deps.reach(a) === 'ok'

  if (path === '/api/admin/logout' && post) {
    delete db.sessions[session.sid]
    save()
    res.setHeader('Set-Cookie', cookie('', 0))
    return json(res, 200, { ok: true })
  }

  if (path === '/api/admin/state') {
    const days = nextDays(now, 15) // 14 days plus the end of the last one
    return json(res, 200, {
      name: biz.name,
      slotMin: biz.slotMin,
      week: week(biz),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now,
      days: days.map(t => ({ t, wd: new Date(t).getDay() })),
      appts: db.appts
        .filter(a => a.ownerId === ownerId && a.status === 'booked' && a.end > days[0] && a.start < days[14])
        .sort((x, y) => x.start - y.start)
        .map(a => ({ id: a.id, name: a.name, start: a.start, end: a.end, block: a.kind === 'block', chat: !!a.chatId, reach: deps.reach(a), asked: a.proposed && a.proposed.start > now ? a.proposed.start : undefined })),
      reqs: deps.cards(ownerId),
      info: biz.info ?? '',
      notice: deps.notices.get(ownerId),
      setupNeeded: !!biz.setupNeeded,
      glasses: Object.values(db.devices).includes(ownerId), // a pair of glasses is linked
      breaks: breaksOf(biz.hours), // daily breaks
      google: !!biz.google,
      googleReady, // this server can connect Google Calendar
      ics: biz.ics ?? [],
      // Customer messages: Telegram Business connected (and allowed to reply), or the booking link instead.
      // viaLink: a customer has already come in through the booking link, so messages do reach Booked.
      chats: { connected: !!biz.connId, viaLink: Object.values(db.customers).includes(ownerId), canReply: biz.rights?.can_reply !== false, bot: deps.bot(), link: `https://t.me/${deps.bot()}?start=b${ownerId}` },
    })
  }

  // Calendars. Google: two-way (busy times in, bookings out), through Google's sign-in page.
  if (path === '/api/admin/google' && post) {
    if (!googleReady) throw fail(400, 'Google Calendar is not set up on this server')
    return json(res, 200, { url: authUrl(ownerId) })
  }
  if (path === '/api/admin/google/off' && post) {
    delete biz.google
    save()
    return json(res, 200, { toast: 'Google Calendar disconnected' })
  }
  // An iCal link (Apple, Outlook, booking apps): read only. Checked before it's kept.
  if (path === '/api/admin/ics' && post) {
    let link: string
    try {
      link = icsUrl(b.url)
    } catch (e) {
      throw fail(400, (e as Error).message)
    }
    if ((biz.ics ?? []).includes(link)) throw fail(400, 'That calendar is already linked')
    if ((biz.ics ?? []).length >= 5) throw fail(400, 'Up to 5 calendar links')
    let n: number
    try {
      n = await icsCheck(link)
    } catch (e) {
      throw fail(400, (e as Error).message)
    }
    biz.ics = [...(biz.ics ?? []), link]
    save()
    return json(res, 200, { toast: `Calendar linked: ${n} busy time${n === 1 ? '' : 's'} in the next 2 weeks` })
  }
  if (path === '/api/admin/ics/remove' && post) {
    biz.ics = (biz.ics ?? []).filter(u => u !== b.url)
    if (!biz.ics.length) delete biz.ics
    save()
    return json(res, 200, { toast: 'Calendar link removed' })
  }

  if (path === '/api/admin/act' && post) return json(res, 200, await deps.choose(ownerId, String(b.id), String(b.option)))
  if (path === '/api/admin/more') return json(res, 200, await deps.more(ownerId, String(url.searchParams.get('id'))))
  // Ask a customer to move (they answer yes or another time), or tell them you're running late: as on the glasses.
  if (path === '/api/admin/ask' && post) return json(res, 200, await deps.appt(ownerId, 'propose', { id: b.id, start: startAt(b.day, b.min), any: true }))
  if (path === '/api/admin/late' && post) return json(res, 200, await deps.appt(ownerId, 'late', { id: b.id, minutes: b.minutes }))

  if (path === '/api/admin/settings' && post) {
    const name = str(b.name, 60, 'name')
    const slotMin = int(b.slotMin, 5, 8 * 60, 'appointment length')
    if (!Array.isArray(b.week) || b.week.length !== 7) throw fail(400, 'Bad hours')
    const hours = b.week.map((h: any) => {
      if (h === null) return null
      const open = int(h?.open, 0, 24 * 60, 'opening time')
      const close = int(h?.close, 0, 24 * 60, 'closing time')
      if (close < open + slotMin) throw fail(400, 'Each open day needs room for at least one appointment')
      return { open, close }
    }) as ({ open: number; close: number } | null)[]
    const open = hours.flatMap((h, d) => (h ? [{ d, ...h }] : []))
    // Daily breaks, the same on every open day.
    if (b.breaks !== undefined && (!Array.isArray(b.breaks) || b.breaks.length > 6)) throw fail(400, 'Up to 6 breaks')
    const breaks = ((b.breaks ?? []) as any[])
      .map(x => ({ start: int(x?.start, 0, 24 * 60, 'break start'), end: int(x?.end, 0, 24 * 60, 'break end') }))
      .sort((x, y) => x.start - y.start)
    if (breaks.some(x => x.end < x.start + 5)) throw fail(400, 'Each break must end after it starts')
    const info = typeof b.info === 'string' ? b.info.trim() : ''
    if (info.length > 600) throw fail(400, 'Keep prices & info under 600 characters')
    biz.info = info || undefined
    biz.name = name
    const first = !!biz.setupNeeded
    delete biz.setupNeeded // hours, length and prices are the owner's now, not guesses
    biz.slotMin = slotMin
    // open/close stay the widest span so anything that ignores byDay still sees sensible hours.
    biz.hours = {
      open: open.length ? Math.min(...open.map(h => h.open)) : biz.hours.open,
      close: open.length ? Math.max(...open.map(h => h.close)) : biz.hours.close,
      days: open.map(h => h.d),
      byDay: Object.fromEntries(open.map(h => [h.d, { open: h.open, close: h.close }])),
      ...(breaks.length ? { breaks } : {}),
    }
    save()
    if (first) void deps.setupDone(biz) // the bot says what's next, in the chat they set up from
    return json(res, 200, { toast: 'Saved' })
  }

  // Free starts (minutes into the day) for the slot picker: opening hours minus everything busy.
  if (path === '/api/admin/slots') {
    const day = Number(url.searchParams.get('day'))
    const len = Number(url.searchParams.get('len') || biz.slotMin)
    startAt(day, 0)
    int(len, 5, 8 * 60, 'length')
    const busy = await deps.busyTimes(biz, day, nextDays(day, 2)[1], url.searchParams.get('skip') ?? undefined)
    const free = candidates({ when: { days: [day] }, busy, hours: biz.hours, slotMin: len, now, leadMin: 0, limit: 0 })
    return json(res, 200, { slots: free.map(minuteOfDay) })
  }

  // Adds a booking with no Telegram chat (walk-in, phone call), or blocked time.
  if (path === '/api/admin/appt' && post) {
    const block = !!b.block
    const name = block ? (typeof b.name === 'string' && b.name.trim().slice(0, 60)) || 'Break' : str(b.name, 60, 'name')
    const start = startAt(b.day, b.min)
    const end = start + int(b.len, 5, 24 * 60, 'length') * MIN
    // Blocked time may overlap bookings: a day off is blocked first, then its bookings are cancelled.
    if (!block && (await clashes(start, end))) throw fail(409, 'That time overlaps another booking')
    const a: Appt = { id: id(), ownerId, chatId: 0, via: 'bot', name, start, end, made: now, status: 'booked', ...(block ? { kind: 'block' as const } : {}) }
    db.appts.push(a)
    save()
    if (biz.google) {
      a.gid = await googleInsert(biz, summary(a), start, end).catch(e => (console.warn('Google insert failed:', e.message), undefined))
      save()
    }
    return json(res, 200, { toast: block ? `Blocked ${hm(start)}` : `Added ${name} ${hm(start)}` })
  }

  if (path === '/api/admin/cancel' && post) {
    const a = mine(b.id)
    const cancel = async () => {
      a.status = 'cancelled'
      a.proposed = undefined // a pending ask-to-move dies with the booking
      save()
      if (a.gid && biz.google) await googleDelete(biz, a.gid).catch(e => console.warn('Google delete failed:', e.message))
      return a.kind ? `Removed ${a.name}` : `Cancelled ${a.name}`
    }
    if (!messages(a)) return json(res, 200, { toast: await cancel() })
    return json(res, 200, {
      pending: deps.hold(ownerId, `Cancelling ${a.name}`, undefined, async () => {
        if (a.status !== 'booked') return `${a.name} was already cancelled`
        // Message first, as in act(): a refused message never leaves a change the customer doesn't know about.
        await deps.send(biz, a.chatId, a.via, say({ k: 'ownerCancel', start: a.start }, Date.now(), langOf(a.ownerId, a.chatId)))
        return cancel()
      }),
    })
  }

  if (path === '/api/admin/move' && post) {
    const a = mine(b.id)
    const start = startAt(b.day, b.min)
    const end = start + (a.end - a.start)
    if (messages(a) && start <= now) throw fail(400, 'Pick a time that has not passed')
    if (!a.kind && (await clashes(start, end, a.id))) throw fail(409, 'That time overlaps another booking')
    const move = async () => {
      Object.assign(a, { start, end, made: Date.now(), proposed: undefined }) // the move answers any pending ask-to-move
      save()
      if (a.gid && biz.google) await googleMove(biz, a.gid, summary(a), start, end).catch(e => console.warn('Google move failed:', e.message))
      return `Moved ${a.name} to ${hm(start)}`
    }
    if (!messages(a)) return json(res, 200, { toast: await move() })
    return json(res, 200, {
      pending: deps.hold(ownerId, `Moving ${a.name} to ${hm(start)}`, undefined, async () => {
        if (a.status !== 'booked') return `${a.name} was cancelled meanwhile`
        if (await clashes(start, end, a.id)) return 'That time just got taken. Pick another'
        await deps.send(biz, a.chatId, a.via, say({ k: 'ownerMove', start }, Date.now(), langOf(a.ownerId, a.chatId)))
        return move()
      }),
    })
  }

  if (path === '/api/admin/undo' && post) return json(res, 200, { toast: deps.undo(ownerId, String(b.id)) })

  json(res, 404, { error: 'Not found' })
}

const hm = (t: number) => label(t, Date.now()) // carries the date when the weekday alone could mean next week
