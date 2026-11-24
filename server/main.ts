import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, normalize } from 'node:path'
import { db, save, bizFor, id, type Biz, type Req, type Appt } from './store.ts'
import { askedTime, label, midnight, pickSlots, spoken as spokenAt, type Asked, type Interval, type When } from './time.ts'
import { scheduleDays, moveSlots, walkInSlot, moveText, cancelText, reach, reachNote, proposalBusy, lateList, lateText, lateResult, type Reach } from './schedule.ts'
import { aiName } from './ai.ts'
import { planRequest, card, cardText, cardName } from './plan.ts'
import { authUrl, finishAuth, googleReady, googleBusy, googleInsert, googleMove, googleDelete } from './google.ts'
import { admin, base, loginLink } from './admin.ts'

const TOKEN = process.env.TELEGRAM_BOT_TOKEN
if (!TOKEN) throw new Error('Set TELEGRAM_BOT_TOKEN in .env')
const PORT = Number(process.env.PORT ?? 8787)
// Demo mode (npm run demo): sample data, no Telegram polling, replies are logged instead of sent.
const DEMO = process.env.DEMO === '1'
const MIN = 60_000
const DAY = 24 * 60 * MIN

// ---------- Telegram ----------

async function tg(method: string, params: object = {}): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const j = await r.json()
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`)
  return j.result
}

const botName: string = (await tg('getMe')).username

async function send(biz: Biz, chatId: number, via: 'business' | 'bot', text: string) {
  if (!chatId) throw new Error('No Telegram chat') // manual bookings and blocked time (chatId 0) are never messaged
  if (DEMO) return console.log(`[demo] to ${chatId}: ${text}`)
  if (via === 'business' && !biz.connId) throw new Error('Telegram Business is not connected')
  return tg('sendMessage', via === 'business' ? { business_connection_id: biz.connId, chat_id: chatId, text } : { chat_id: chatId, text })
}

// ---------- Calendar (Booked's own list, plus Google when connected) ----------

const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

const spoken = (t: number) => spokenAt(t, Date.now())

const booked = (ownerId: number) => db.appts.filter(a => a.ownerId === ownerId && a.status === 'booked')

// Last incoming customer message per business chat, for Telegram's 24 h reply window.
// shortcut: in memory, seeded from saved requests, so after a restart a chat whose last message was a bare "thanks" counts as too old until they write again; persist it in the store if that bites.
const lastIn = new Map<string, number>()
const chatKey = (ownerId: number, chatId: number) => `${ownerId}:${chatId}`
for (const r of db.reqs) if (r.via === 'business') lastIn.set(chatKey(r.ownerId, r.chatId), Math.max(r.at, lastIn.get(chatKey(r.ownerId, r.chatId)) ?? 0))
const reachOf = (a: Appt): Reach => reach(a, lastIn.get(chatKey(a.ownerId, a.chatId)), Date.now())

async function busyTimes(biz: Biz, from: number, to: number, skipAppt?: string): Promise<Interval[]> {
  // skipAppt: the appointment being moved, so its own time counts as free.
  const skip = db.appts.find(a => a.id === skipAppt)
  const mine = booked(biz.ownerId).filter(a => a !== skip)
  let google: Interval[] = []
  if (biz.google) {
    try {
      google = (await googleBusy(biz, from, to)).filter(b => !(skip && b.start === skip.start && b.end === skip.end))
    } catch (e) {
      console.warn('Google busy lookup failed, using Booked calendar only:', (e as Error).message)
    }
  }
  return [...mine, ...proposalBusy(mine, Date.now(), skip), ...google]
}

async function slotsFor(biz: Biz, when: When, moving?: Appt, text = ''): Promise<{ slots: number[]; asked?: Asked }> {
  // 8 extra days: freeSlots rolls over to the next week when the asked days are full.
  const busy = await busyTimes(biz, Math.min(...when.days), Math.max(...when.days) + 8 * DAY, moving?.id)
  const q = { when, busy, hours: biz.hours, slotMin: biz.slotMin, now: Date.now() }
  return { slots: pickSlots({ ...q, moving, text }), asked: askedTime(q) }
}

const upcoming = (ownerId: number, chatId: number) =>
  booked(ownerId)
    .filter(a => a.chatId === chatId && a.end > Date.now())
    .sort((a, b) => a.start - b.start)[0]

// ---------- Incoming customer messages ----------

async function onCustomer(biz: Biz, chatId: number, via: Req['via'], name: string, text: string) {
  // A follow-up updates the customer's unanswered request in place, so its id
  // (and a card already open on the glasses) stays valid.
  const prev = db.reqs.find(r => r.ownerId === biz.ownerId && r.chatId === chatId && r.status === 'new')
  const appt = upcoming(biz.ownerId, chatId)
  const plan = await planRequest({
    text, prevText: prev?.text, now: Date.now(), booking: appt,
    slotsFor: (when, moving, full) => slotsFor(biz, when, moving ? appt : undefined, full),
  })
  if (!plan) return console.log(`[${biz.name}] ${name}: "${text}" -> ack, not shown`)
  const { full, intent, slots, already, gist, asked, proposal } = plan
  if (prev) Object.assign(prev, { text: full, at: Date.now(), intent, slots, already, gist, asked, proposal })
  else db.reqs.push({ id: id(), ownerId: biz.ownerId, chatId, via, name, text: full, at: Date.now(), intent, slots, already, gist, asked, proposal, status: 'new' })
  save()
  console.log(`[${biz.name}] ${name}: "${full}" -> ${intent}, ${slots.length} slots`)
}

async function bizForConnection(connId: string): Promise<Biz | undefined> {
  const known = Object.values(db.biz).find(b => b.connId === connId)
  if (known) return known
  // Connected before this server first ran: look the owner up once.
  const c = await tg('getBusinessConnection', { business_connection_id: connId })
  if (!c.is_enabled) return undefined
  const biz = bizFor(c.user.id, c.user.first_name)
  biz.connId = connId
  save()
  return biz
}

function setupText(biz: Biz): string {
  const days = biz.hours.days.length === 6 && !biz.hours.days.includes(0) ? 'Mon–Sat' : 'open days'
  const t = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`
  return [
    `Booked setup for ${biz.name}`,
    '',
    `1. Telegram Business: ${biz.connId ? 'connected ✓' : `Settings → Telegram Business → Chatbots → add @${botName}`}`,
    `2. Calendar: ${biz.google ? 'Google Calendar connected ✓' : googleReady ? `Booked keeps your calendar. To use Google Calendar instead, open:\n${authUrl(biz.ownerId)}` : 'Booked keeps your calendar.'}`,
    '3. Glasses: open Booked on your G2 and send me the 4-digit code it shows.',
    '',
    `Hours: ${biz.hours.byDay ? 'set per day' : `${days} ${t(biz.hours.open)}–${t(biz.hours.close)}`}, ${biz.slotMin}-min appointments.`,
    'Dashboard (hours, schedule, blocked time): send /admin for a sign-in link.',
    `No Telegram Business? Customers can book through: https://t.me/${botName}?start=b${biz.ownerId}`,
  ].join('\n')
}

async function onBotMessage(m: any) {
  const text: string = m.text.trim()
  const reply = (t: string) => tg('sendMessage', { chat_id: m.chat.id, text: t })

  const link = text.match(/^\/start b(\d+)$/)
  if (link) {
    const biz = db.biz[link[1]]
    if (!biz) return reply('This booking link is no longer active.')
    db.customers[m.chat.id] = biz.ownerId
    save()
    return reply(`Hi! You're booking with ${biz.name}. Tell me when you'd like to come in, e.g. "Thursday after 5".`)
  }

  if (/^\d{4}$/.test(text)) {
    const pair = Object.values(db.pairs).find(p => p.code === text && !p.ownerId && p.expires > Date.now())
    if (!pair) return reply("That code didn't match. Check the code on your glasses and try again.")
    bizFor(m.from.id, m.from.first_name)
    pair.ownerId = m.from.id
    pair.token = crypto.randomUUID()
    db.devices[pair.token] = m.from.id
    save()
    return reply('Glasses linked ✓')
  }

  const owner = db.customers[m.chat.id]
  if (owner && db.biz[owner] && !text.startsWith('/')) return onCustomer(db.biz[owner], m.chat.id, 'bot', m.from.first_name, text)

  const biz = bizFor(m.from.id, m.from.first_name)
  save()
  await ownerMenu(biz.ownerId)
  // "/start admin" is what the landing page's "Sign in with Telegram" button sends.
  if (text === '/admin' || text === '/start admin') {
    if (!miniApp()) return reply(`Your Booked dashboard (the link works once, for 10 minutes):\n${loginLink(biz.ownerId)}`)
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Your Booked dashboard:', reply_markup: openBooked() })
  }
  return tg('sendMessage', { chat_id: m.chat.id, text: setupText(biz), ...(miniApp() ? { reply_markup: openBooked() } : {}) })
}

// The dashboard opens as a Telegram Mini App, signed in by Telegram itself. Mini
// Apps need https, so this only kicks in once PUBLIC_URL is an https address.
const miniApp = () => base().startsWith('https:')
const openBooked = () => ({ inline_keyboard: [[{ text: 'Open Booked', web_app: { url: `${base()}/admin` } }]] })
// Per-chat menu button: only owners see "Booked" next to the message box, customers never do.
async function ownerMenu(ownerId: number) {
  if (!miniApp()) return
  await tg('setChatMenuButton', { chat_id: ownerId, menu_button: { type: 'web_app', text: 'Booked', web_app: { url: `${base()}/admin` } } })
    .catch(e => console.warn('Menu button failed:', e.message))
}

async function onUpdate(u: any) {
  if (u.business_connection) {
    const c = u.business_connection
    const biz = bizFor(c.user.id, c.user.first_name)
    biz.connId = c.is_enabled ? c.id : undefined
    save()
    await ownerMenu(biz.ownerId)
    await tg('sendMessage', { chat_id: c.user_chat_id, text: c.is_enabled ? setupText(biz) : 'Booked is disconnected from your Telegram Business account.', ...(c.is_enabled && miniApp() ? { reply_markup: openBooked() } : {}) })
    return
  }
  const bm = u.business_message
  if (bm) {
    const biz = await bizForConnection(bm.business_connection_id)
    if (!biz) return
    if (bm.from?.id === biz.ownerId) {
      // The owner (or Booked as the owner) answered in this chat: nothing left to show on the glasses.
      for (const r of db.reqs) if (r.ownerId === biz.ownerId && r.chatId === bm.chat.id && r.status === 'new') r.status = 'done'
      save()
      return
    }
    lastIn.set(chatKey(biz.ownerId, bm.chat.id), bm.date * 1000)
    if (bm.text) await onCustomer(biz, bm.chat.id, 'business', bm.chat.first_name ?? 'Customer', bm.text)
    return
  }
  if (u.message?.text && u.message.chat.type === 'private') await onBotMessage(u.message)
}

async function poll() {
  for (;;) {
    try {
      const updates = await tg('getUpdates', {
        offset: db.offset,
        timeout: 30,
        allowed_updates: ['message', 'business_connection', 'business_message'],
      })
      for (const u of updates) {
        db.offset = u.update_id + 1
        save()
        await onUpdate(u).catch(e => console.error('Update failed:', e.message))
      }
    } catch (e) {
      console.error('Polling error:', (e as Error).message)
      await new Promise(r => setTimeout(r, 5000))
    }
  }
}

// ---------- Glasses API ----------

// ---------- Undo: every action waits UNDO_MS before anything reaches the customer ----------

const UNDO_MS = 5000
type Pending = { id: string; ownerId: number; reqId?: string; label: string; sendAt: number; run: () => Promise<string>; timer?: ReturnType<typeof setTimeout> }
const pending = new Map<string, Pending>()
const notices = new Map<number, { text: string; at: number }>() // last result per owner, flashed on the glasses

function friendly(e: unknown): string {
  const msg = (e as Error).message
  // Telegram only lets business bots reply in chats the customer wrote to recently.
  if (msg.includes('BUSINESS_PEER_USAGE_MISSING')) return 'Chat too old for Booked. Reply on phone'
  if (/blocked by the user|user is deactivated/.test(msg)) return 'Not sent: they blocked the bot'
  if (msg.includes('Business is not connected')) return 'Not sent: Telegram Business is off'
  if (/chat not found/i.test(msg)) return 'Not sent: chat not found'
  if (msg.includes('Too Many Requests')) return 'Not sent: Telegram busy, try again'
  return 'Not sent, try again' // the raw error is in the server log
}

// shortcut: held actions live in memory, so a server restart during the 5 s drops them (nothing is sent); persist them if restarts become common.
function hold(ownerId: number, label: string, reqId: string | undefined, run: () => Promise<string>) {
  const p: Pending = { id: id(), ownerId, reqId, label, sendAt: Date.now() + UNDO_MS, run }
  p.timer = setTimeout(async () => {
    pending.delete(p.id)
    let text: string
    try {
      text = await p.run()
    } catch (e) {
      console.warn('Action failed:', (e as Error).message)
      text = friendly(e)
    }
    notices.set(ownerId, { text, at: Date.now() })
  }, UNDO_MS)
  pending.set(p.id, p)
  return { id: p.id, label, sendAt: p.sendAt }
}

function undo(ownerId: number, pendingId: string): string {
  const p = pending.get(pendingId)
  if (!p || p.ownerId !== ownerId) return 'Too late to undo'
  clearTimeout(p.timer)
  pending.delete(pendingId)
  return 'Undone'
}

// What the glasses say during the undo window.
function describe(ownerId: number, reqId: string, option: string): string | undefined {
  const req = db.reqs.find(r => r.id === reqId && r.ownerId === ownerId && r.status === 'new')
  if (!req) return undefined
  const name = cardName(req.name)
  if (option === 'busy') return `Busy reply to ${name}`
  if (option === 'cancel') return `Cancelling ${name}`
  if (option === 'confirm') return `Confirming ${name}`
  const start = Number(option.startsWith('slot:') && option.slice(5))
  if (start) return `${req.intent === 'move' ? 'Moving' : 'Booking'} ${name} ${label(start, Date.now())}`
}

function state(ownerId: number) {
  const biz = db.biz[ownerId]
  const now = Date.now()
  const mine = booked(ownerId).sort((a, b) => a.start - b.start)
  const people = mine.filter(a => !a.kind) // blocked time isn't "with a client" or "next"
  const cur = people.find(a => a.start <= now && a.end > now)
  const next = people.find(a => a.start > now)
  const walkIn = walkInSlot([...mine, ...proposalBusy(mine, now)], biz.hours, biz.slotMin, now)
  const lateTo = lateList(mine, now)
  const held = [...pending.values()].filter(p => p.ownerId === ownerId)
  const heldReqs = new Set(held.map(p => p.reqId))
  const latest = held.sort((a, b) => b.sendAt - a.sendAt)[0]
  const requests = db.reqs
    .filter(r => r.ownerId === ownerId && r.status === 'new' && !heldReqs.has(r.id))
    .sort((a, b) => a.at - b.at)
    .map(r => ({ id: r.id, name: cardName(r.name), text: cardText(r.text, r.gist), intent: r.intent, ...card(r, upcoming(ownerId, r.chatId), now) }))
  return {
    name: biz.name,
    now: cur && { name: cardName(cur.name), until: hm(cur.end) },
    next: next && { name: cardName(next.name), at: midnight(next.start) === midnight(now) ? hm(next.start) : label(next.start, now) },
    left: people.filter(a => a.start > now && midnight(a.start) === midnight(now)).length,
    // Exactly who "Running late" messages, so the glasses name the person who gets it.
    late: lateTo[0] ? { id: lateTo[0].id, name: cardName(lateTo[0].name), reach: reachOf(lateTo[0]) } : null,
    lateAll: lateTo.filter(a => midnight(a.start) === midnight(now)).length, // "tell everyone left today"
    requests,
    days: scheduleDays(mine, biz.hours, now, reachOf).map(d => ({ ...d, appts: d.appts.slice(0, 20) })), // a glasses list holds 20 rows
    walkIn: walkIn && hm(walkIn),
    pending: latest && { id: latest.id, label: latest.label, sendAt: latest.sendAt },
    notice: notices.get(ownerId),
    serverNow: now, // the glasses count down against this, not their own clock
  }
}

async function act(ownerId: number, reqId: string, option: string): Promise<string> {
  const req = db.reqs.find(r => r.id === reqId && r.ownerId === ownerId)
  if (!req || req.status !== 'new') return 'Already handled'
  const biz = db.biz[ownerId]
  const appt = upcoming(ownerId, req.chatId)
  const finish = (toast: string) => {
    req.status = 'done'
    save()
    return toast
  }

  if (option === 'skip') return finish('Skipped')

  if (option === 'confirm' && appt) {
    // "Keep" after they turned down our proposed move, else "Already booked".
    await send(biz, req.chatId, req.via, req.proposal ? `No problem, keeping you ${spoken(appt.start)} ✓` : `You're already booked ${spoken(appt.start)} ✓ See you then!`)
    appt.proposed = undefined
    return finish(`Confirmed ${req.name} ${label(appt.start, Date.now())}`)
  }

  if (option === 'busy') {
    const cur = booked(ownerId).find(a => a.start <= Date.now() && a.end > Date.now())
    await send(biz, req.chatId, req.via, cur ? `With a client right now, I'll get back to you by ${hm(cur.end)}.` : "Busy right now, I'll get back to you soon.")
    return finish('Sent: busy')
  }

  // Every branch messages the customer first and only then changes the calendar,
  // so a refused message never leaves a booking the customer doesn't know about.
  if (option === 'cancel' && appt) {
    await send(biz, req.chatId, req.via, `Cancelled your appointment ${spoken(appt.start)}. Message me anytime to rebook.`)
    appt.status = 'cancelled'
    appt.proposed = undefined
    if (appt.gid && biz.google) await googleDelete(biz, appt.gid).catch(e => console.warn('Google delete failed:', e.message))
    return finish(`Cancelled ${req.name}`)
  }

  const start = Number(option.startsWith('slot:') && option.slice(5))
  if (!start) return 'Unknown option'
  const end = start + biz.slotMin * MIN
  const moving = req.intent === 'move' && appt ? appt : undefined
  const clash = (await busyTimes(biz, start, end, moving?.id)).some(b => b.start < end && b.end > start)
  if (clash) {
    Object.assign(req, await slotsFor(biz, { days: [new Date(start).setHours(0, 0, 0, 0)] }, moving, req.text), { proposal: undefined })
    save()
    return 'Slot just got taken. Pick another'
  }

  const summary = `${req.name} (Booked)`
  if (moving) {
    await send(biz, req.chatId, req.via, `Moved you to ${spoken(start)} ✓`)
    moving.start = start
    moving.end = end
    moving.made = Date.now()
    moving.proposed = undefined
    if (moving.gid && biz.google) await googleMove(biz, moving.gid, summary, start, end).catch(e => console.warn('Google move failed:', e.message))
    return finish(`Moved ${req.name} to ${label(start, Date.now())}`)
  }
  await send(biz, req.chatId, req.via, `Booked you ${spoken(start)} ✓ See you then!`)
  const a: Appt = { id: id(), ownerId, chatId: req.chatId, via: req.via, name: req.name, start, end, made: Date.now(), status: 'booked' }
  db.appts.push(a)
  save()
  if (biz.google) a.gid = await googleInsert(biz, summary, start, end).catch(e => (console.warn('Google insert failed:', e.message), undefined))
  return finish(`Booked ${req.name} ${label(start, Date.now())}`)
}

// Tells each customer their own shifted time. Customers Booked can't message are
// skipped and named in the result, so the owner knows whom to text.
async function late(ownerId: number, minutes: number, appts: Appt[]): Promise<string> {
  const biz = db.biz[ownerId]
  const told: string[] = []
  const skipped: string[] = []
  for (const a of appts) {
    if (a.status !== 'booked') continue
    const name = cardName(a.name)
    if (reachOf(a) !== 'ok') {
      skipped.push(name)
      continue
    }
    try {
      await send(biz, a.chatId, a.via, lateText(a.start, minutes))
      told.push(name)
    } catch (e) {
      console.warn(`Late message to ${name} not sent:`, (e as Error).message)
      skipped.push(name)
    }
  }
  return lateResult(told, skipped, minutes)
}

// ---------- Owner-started changes from the glasses schedule ----------
// Like act(), every one that reaches a customer is held UNDO_MS, and messages them
// before the calendar changes.

const clashes = async (biz: Biz, start: number, end: number, skip?: string) =>
  (await busyTimes(biz, start, end, skip)).some(b => b.start < end && b.end > start)

function drop(biz: Biz, a: Appt) {
  a.status = 'cancelled'
  a.proposed = undefined // a pending ask-to-move dies with the booking
  save()
  if (a.gid && biz.google) googleDelete(biz, a.gid).catch(e => console.warn('Google delete failed:', e.message))
}

async function apptAction(ownerId: number, action: string, b: any) {
  const biz = db.biz[ownerId]
  const a = db.appts.find(x => x.id === String(b.id) && x.ownerId === ownerId && x.status === 'booked')
  if (!a) return { toast: 'Appointment not found' }
  const name = cardName(a.name)
  const now = Date.now()

  if (action === 'slots') {
    const day = midnight(a.start)
    const busy = await busyTimes(biz, day, day + 8 * DAY, a.id) // the same day, or the week after when it's full
    return { slots: moveSlots(a, busy, biz.hours, biz.slotMin, now).map(t => ({ start: t, label: label(t, now) })) }
  }
  if (a.kind) {
    if (action !== 'cancel') return { toast: 'Blocked time has no customer' }
    return { pending: hold(ownerId, `Removing ${name} ${hm(a.start)}`, undefined, async () => (drop(biz, a), `Removed ${name}`)) }
  }
  const r = reachOf(a)
  if (r !== 'ok') {
    // No chat, or outside Telegram's 24 h window: do the change, the owner tells them.
    if (action !== 'cancel') return { toast: reachNote(r, name) }
    return {
      pending: hold(ownerId, `Cancelling ${name} ${label(a.start, now)} (no message)`, undefined, async () => {
        if (a.status !== 'booked') return 'Already cancelled'
        drop(biz, a)
        return r === 'old' ? `Cancelled ${name}, text them yourself` : `Cancelled ${name}`
      }),
    }
  }
  if (action === 'cancel') {
    return {
      pending: hold(ownerId, `Cancelling ${name} ${label(a.start, now)}`, undefined, async () => {
        if (a.status !== 'booked') return 'Already cancelled'
        await send(biz, a.chatId, a.via, cancelText(a.start, Date.now()))
        drop(biz, a)
        return `Cancelled ${name}`
      }),
    }
  }
  if (action === 'propose') {
    const start = Number(b.start)
    if (!(start > now)) return { toast: 'Pick a time' }
    if (await clashes(biz, start, start + biz.slotMin * MIN, a.id)) return { toast: 'Slot just got taken' }
    return {
      pending: hold(ownerId, `Asking ${name} to move to ${label(start, now)}`, undefined, async () => {
        if (a.status !== 'booked') return 'Already cancelled'
        await send(biz, a.chatId, a.via, moveText(a.name, a.start, start, Date.now()))
        // The booking stays put until they answer; their reply arrives as a normal request.
        a.proposed = { start, at: Date.now() }
        save()
        return `Asked ${name} to move`
      }),
    }
  }
  const minutes = Math.min(60, Math.max(1, Number(b.minutes) || 10))
  return { pending: hold(ownerId, `Telling ${name} ${minutes} min late`, undefined, () => late(ownerId, minutes, [a])) }
}

// A walk-in takes the next free slot today, so Booked stops offering it.
async function walkIn(ownerId: number) {
  const biz = db.biz[ownerId]
  const now = Date.now()
  const start = walkInSlot(await busyTimes(biz, midnight(now), midnight(now) + DAY), biz.hours, biz.slotMin, now)
  if (!start) return { toast: 'No free slot left today' }
  const end = start + biz.slotMin * MIN
  return {
    pending: hold(ownerId, `Blocking ${hm(start)} for a walk-in`, undefined, async () => {
      if (await clashes(biz, start, end)) return 'Slot just got taken'
      const a: Appt = { id: id(), ownerId, chatId: 0, via: 'bot', name: 'Walk-in', start, end, made: Date.now(), status: 'booked', kind: 'block' }
      db.appts.push(a)
      if (biz.google) a.gid = await googleInsert(biz, 'Walk-in (Booked)', start, end).catch(e => (console.warn('Google insert failed:', e.message), undefined))
      save()
      return `Walk-in blocked ${hm(start)}`
    }),
  }
}

function newPair() {
  const active = new Set(Object.values(db.pairs).filter(p => p.expires > Date.now()).map(p => p.code))
  let code: string
  do code = String(1000 + Math.floor(Math.random() * 9000))
  while (active.has(code))
  const pairId = crypto.randomUUID()
  db.pairs[pairId] = { code, expires: Date.now() + 10 * MIN }
  save()
  return { pairId, code, bot: botName }
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  let s = ''
  for await (const chunk of req) {
    s += chunk
    if (s.length > 10_000) throw new Error('Body too large')
  }
  return s ? JSON.parse(s) : {}
}

// Serves the built glasses app (npm run build -> dist/), so phone and simulator need only this server.
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' }
async function serveApp(path: string, res: http.ServerResponse) {
  const file = normalize(path === '/' ? '/index.html' : path)
  if (file.includes('..')) return json(res, 400, { error: 'Bad path' })
  try {
    const body = await readFile(`dist${file}`)
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' }).end(body)
  } catch {
    json(res, 404, { error: 'Not found (run npm run build?)' })
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS') return res.writeHead(204).end()
  const url = new URL(req.url ?? '/', 'http://x')
  try {
    if (url.pathname === '/oauth/callback') {
      const ownerId = await finishAuth(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '')
      await tg('sendMessage', { chat_id: ownerId, text: 'Google Calendar connected ✓ New bookings will show up there.' })
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h2>Google Calendar connected ✓</h2><p>You can close this tab.</p>')
    }
    if (url.pathname === '/api/bot') return json(res, 200, { bot: botName }) // public: the sign-in button needs it
    if (url.pathname === '/api/pair' && req.method === 'POST') return json(res, 200, newPair())
    if (url.pathname === '/api/pair') {
      const p = db.pairs[url.searchParams.get('id') ?? '']
      return json(res, p ? 200 : 404, { token: p?.token ?? null })
    }

    if (url.pathname === '/admin' || url.pathname.startsWith('/api/admin/')) return admin(req, res, url, { busyTimes, send, hold, undo, notices, reach: reachOf })
    if (!url.pathname.startsWith('/api/')) return serveApp(url.pathname, res)

    const ownerId = db.devices[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    if (!ownerId || !db.biz[ownerId]) return json(res, 401, { error: 'Not linked' })

    if (url.pathname === '/api/state') return json(res, 200, state(ownerId))
    if (url.pathname === '/api/act' && req.method === 'POST') {
      const b = await readBody(req)
      const [reqId, option] = [String(b.id), String(b.option)]
      if (option === 'skip') return json(res, 200, { toast: await act(ownerId, reqId, option) }) // sends nothing
      const what = describe(ownerId, reqId, option)
      if (!what) return json(res, 200, { toast: 'Already handled' })
      return json(res, 200, { pending: hold(ownerId, what, reqId, () => act(ownerId, reqId, option)) })
    }
    if (url.pathname === '/api/late' && req.method === 'POST') {
      const b = await readBody(req)
      const minutes = Math.min(60, Math.max(1, Number(b.minutes) || 10))
      // The recipients are fixed now, so the undo label and who gets the message always match.
      const now = Date.now()
      const all = lateList(booked(ownerId), now)
      const to = b.all ? all.filter(a => midnight(a.start) === midnight(now)) : all.slice(0, 1)
      const n = to.filter(a => reachOf(a) === 'ok').length
      if (!to.length) return json(res, 200, { toast: 'No upcoming appointment' })
      if (!n) return json(res, 200, { toast: b.all ? "Can't text any of them from Booked" : reachNote(reachOf(to[0]), cardName(to[0].name)) })
      const what = b.all ? `${n} client${n > 1 ? 's' : ''}` : cardName(to[0].name)
      return json(res, 200, { pending: hold(ownerId, `Telling ${what} ${minutes} min late`, undefined, () => late(ownerId, minutes, to)) })
    }
    if (url.pathname === '/api/appt/slots') return json(res, 200, await apptAction(ownerId, 'slots', { id: url.searchParams.get('id') }))
    const appt = req.method === 'POST' && url.pathname.match(/^\/api\/appt\/(cancel|propose|late)$/)
    if (appt) return json(res, 200, await apptAction(ownerId, appt[1], await readBody(req)))
    if (url.pathname === '/api/walkin' && req.method === 'POST') return json(res, 200, await walkIn(ownerId))
    if (url.pathname === '/api/undo' && req.method === 'POST') {
      const b = await readBody(req)
      return json(res, 200, { toast: undo(ownerId, String(b.id)) })
    }
    json(res, 404, { error: 'Not found' })
  } catch (e) {
    console.error(req.url, e)
    json(res, 500, { error: (e as Error).message })
  }
})

server.listen(PORT, () => console.log(`Booked server on :${PORT} as @${botName}${DEMO ? ' (DEMO data)' : ''} (AI: ${aiName}, Google: ${googleReady ? 'ready' : 'off'})`))
if (!DEMO) {
  // Existing owners get the Booked menu button without having to message the bot first.
  for (const b of Object.values(db.biz)) await ownerMenu(b.ownerId)
  poll()
}
