import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, normalize } from 'node:path'
import { db, save, prune, bizFor, id, langOf, type Biz, type Req, type Appt } from './store.ts'
import { askedTime, candidates, label, midnight, nextDays, pickSlots, spoken, type Asked, type Interval, type When } from './time.ts'
import { scheduleDays, moveSlots, walkInSlot, moveText, cancelText, reach, reachNote, proposalBusy, lateList, lateText, lateResult, type Reach } from './schedule.ts'
import { aiName } from './ai.ts'
import { voiceReady, transcribe, punctuate, wav, silent, words, command, MAX_DICTATION, MAX_NOTE_S, MAX_NOTE_BYTES, type Command } from './voice.ts'
import { say } from './i18n.ts'
import { planRequest, card, cardText, cardName, timeRow } from './plan.ts'
import { finishAuth, googleReady, googleBusy, googleInsert, googleMove, googleDelete } from './google.ts'
import { icsBusy } from './ics.ts'
import { admin, base, loginLink, readBody } from './admin.ts'
import { limiter, newCode, offered } from './limits.ts'

// Demo mode (npm run demo): sample data, no Telegram at all, replies are logged instead of sent.
const DEMO = process.env.DEMO === '1'
const TOKEN = process.env.TELEGRAM_BOT_TOKEN
if (!TOKEN && !DEMO) throw new Error('Set TELEGRAM_BOT_TOKEN in .env (or try npm run demo, which needs no keys)')
const PORT = Number(process.env.PORT ?? 8787)
const TG_API = process.env.TELEGRAM_API ?? 'https://api.telegram.org' // tests point this at a fake Telegram
const MIN = 60_000
const DAY = 24 * 60 * MIN

// ---------- Telegram ----------

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function tg(method: string, params: object = {}, retried = false): Promise<any> {
  const r = await fetch(`${TG_API}/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(method === 'getUpdates' ? 40_000 : 15_000), // getUpdates holds the line up to 30 s
  })
  const j = await r.json()
  // Flood control: wait as long as Telegram asks, then try once more.
  const wait = j.parameters?.retry_after
  if (r.status === 429 && wait <= 60 && !retried) return sleep(wait * 1000).then(() => tg(method, params, true))
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`)
  return j.result
}

// The demo never calls Telegram, so it runs from a fresh clone with no .env.
const botName: string = DEMO ? 'your_booked_bot' : (await tg('getMe')).username

async function send(biz: Biz, chatId: number, via: 'business' | 'bot', text: string) {
  if (!chatId) throw new Error('No Telegram chat') // manual bookings and blocked time (chatId 0) are never messaged
  if (DEMO) return console.log(`[demo] to ${chatId}: ${text}`)
  if (via === 'business' && !biz.connId) throw new Error('Telegram Business is not connected')
  if (via === 'business' && biz.rights && !biz.rights.can_reply) throw new Error('Business replies are off')
  return tg('sendMessage', via === 'business' ? { business_connection_id: biz.connId, chat_id: chatId, text } : { chat_id: chatId, text })
}

// ---------- Calendar (Booked's own list, plus Google when connected) ----------

const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })


const booked = (ownerId: number) => db.appts.filter(a => a.ownerId === ownerId && a.status === 'booked')

// Last incoming customer message per business chat, for Telegram's 24 h reply window.
// shortcut: in memory, seeded from saved requests, so after a restart a chat whose last message was a bare "thanks" counts as too old until they write again; persist it in the store if that bites.
const lastIn = new Map<string, number>()
const chatKey = (ownerId: number, chatId: number) => `${ownerId}:${chatId}`
// An owner who tapped their own booking link before that was caught is their own customer: undo it.
for (const [chat, owner] of Object.entries(db.customers)) if (Number(chat) === owner) delete db.customers[chat]
for (const r of db.reqs) if (r.via === 'business') lastIn.set(chatKey(r.ownerId, r.chatId), Math.max(r.at, lastIn.get(chatKey(r.ownerId, r.chatId)) ?? 0))
const reachOf = (a: Appt): Reach => reach(a, lastIn.get(chatKey(a.ownerId, a.chatId)), Date.now())

// Times asked about on a card ("Does that work?"), held for that customer until they answer.
const offerBusy = (biz: Biz, skipReq?: string): Interval[] =>
  db.reqs.flatMap(r => (r.ownerId === biz.ownerId && r.status === 'new' && r.offer && r.offer.start > Date.now() && r.id !== skipReq ? [{ start: r.offer.start, end: r.offer.start + biz.slotMin * MIN }] : []))

// skipReq: the request being answered, whose own held time counts as free.
async function busyTimes(biz: Biz, from: number, to: number, skipAppt?: string, skipReq?: string): Promise<Interval[]> {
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
  const linked = biz.ics?.length ? await icsBusy(biz.ics, from, to) : [] // calendar links (Apple, Outlook...)
  return [...mine, ...proposalBusy(mine, Date.now(), skip), ...offerBusy(biz, skipReq), ...google, ...linked]
}

async function slotsFor(biz: Biz, when: When, moving?: Appt, text = '', skipReq?: string): Promise<{ slots: number[]; asked?: Asked }> {
  // 8 extra days: freeSlots rolls over to the next week when the asked days are full.
  const busy = await busyTimes(biz, Math.min(...when.days), Math.max(...when.days) + 8 * DAY, moving?.id, skipReq)
  const q = { when, busy, hours: biz.hours, slotMin: biz.slotMin, now: Date.now() }
  return { slots: pickSlots({ ...q, moving, text }), asked: askedTime(q) }
}

// The customer's booking a message is about: one we asked them to move (their reply is about
// that one, even with an earlier booking), else their next one.
const upcoming = (ownerId: number, chatId: number) => {
  const mine = booked(ownerId)
    .filter(a => a.chatId === chatId && a.end > Date.now())
    .sort((a, b) => a.start - b.start)
  return mine.find(a => a.proposed && a.proposed.start > Date.now()) ?? mine[0]
}

// ---------- Incoming customer messages ----------

// Past 10 messages in 10 minutes a chat is read by the rule parser, not OpenAI.
const aiAllowed = limiter(10, 10 * MIN)

type Msgs = NonNullable<Req['msgs']>
const openReq = (ownerId: number, chatId: number) => db.reqs.find(r => r.ownerId === ownerId && r.chatId === chatId && r.status === 'new')

// Reads a chat's unanswered messages (the last one is the newest) into a card.
// lang: the language known for this chat so far (earlier messages, else Telegram's app language).
// offer: a time the owner asked them about; their "yes" to it becomes a one-tap card.
async function readChat(biz: Biz, chatId: number, msgs: Msgs, lang = langOf(biz.ownerId, chatId), offer?: Req['offer']) {
  const appt = upcoming(biz.ownerId, chatId)
  const plan = await planRequest({
    text: msgs.at(-1)!.text, prevText: msgs.slice(0, -1).map(m => m.text).join(' / ') || undefined, now: Date.now(), booking: appt, ai: aiAllowed(`${biz.ownerId}:${chatId}`), lang,
    slotsFor: (when, moving, full) => slotsFor(biz, when, moving ? appt : undefined, full),
    offer,
  })
  if (!plan) return null
  const { full, intent, slots, already, gist, asked, proposal, when } = plan
  // snooze cleared: a snoozed request they write to again is back on the glasses at once.
  return { text: full, at: Date.now(), intent, slots, when, already, gist, asked, proposal, lang: plan.lang, msgs, picked: undefined, snooze: undefined, offer: plan.proposal?.yes ? offer : undefined }
}

// asIs: a line like "(sent a photo)" with nothing to read; it joins the card and keeps any times already offered.
// tgLang: Telegram's app language for the sender, the fallback for their language.
async function onCustomer(biz: Biz, chatId: number, via: Req['via'], name: string, text: string, msgId = 0, asIs = false, tgLang?: string) {
  // A follow-up updates the customer's unanswered request in place, so its id
  // (and a card already open on the glasses) stays valid.
  const prev = openReq(biz.ownerId, chatId)
  // Telegram sends an update again if the server stopped before confirming it: don't add it twice.
  if (prev?.text.split(' / ').at(-1) === text) return
  // A plain-bot customer is talking to a bot, so it shows it is working (an AI read takes a few seconds).
  // Never in Business chats: there "typing…" would show as the owner typing.
  if (via === 'bot') tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {})
  // Requests saved before msgs existed get their earlier messages with no id (they can't be edited away).
  const before = prev ? prev.msgs ?? prev.text.split(' / ').map(t => ({ id: 0, text: t })) : []
  const msgs = [...before, { id: msgId, text }].slice(-4)
  const read = asIs
    ? { text: msgs.map(m => m.text).join(' / '), at: Date.now(), intent: prev?.intent ?? ('other' as const), slots: prev?.slots ?? [], msgs, snooze: undefined }
    : await readChat(biz, chatId, msgs, langOf(biz.ownerId, chatId) ?? tgLang, prev?.offer)
  // Customer texts stay out of the log: only what Booked made of them.
  if (!read) return console.log(`[${biz.name}] message (${text.length} chars) -> ack, not shown`)
  const fresh = !prev || String(prev.slots) !== String(read.slots)
  const r = prev ? Object.assign(prev, read) : db.reqs[db.reqs.push({ id: id(), ownerId: biz.ownerId, chatId, via, name, ...read, status: 'new' }) - 1]
  if ('lang' in read && read.lang) db.langs[biz.ownerId] = { ...db.langs[biz.ownerId], [chatId]: read.lang } // for messages the owner starts later
  save()
  console.log(`[${biz.name}] message (${text.length} chars) -> ${read.intent}, ${read.slots.length} slots`)
  if (via === 'bot' && fresh) await gotIt(biz, r)
}

// The customer edited or deleted messages behind their open card: it is read again from
// what is left, or dropped when nothing is. Edits to answered messages change nothing.
async function reread(biz: Biz, chatId: number, ids: number[], edited?: string) {
  const r = openReq(biz.ownerId, chatId)
  if (!r?.msgs?.some(m => ids.includes(m.id))) return
  const msgs = edited === undefined ? r.msgs.filter(m => !ids.includes(m.id)) : r.msgs.map(m => (ids.includes(m.id) ? { id: m.id, text: edited } : m))
  const read = msgs.length ? await readChat(biz, chatId, msgs, undefined, r.offer) : null
  const fresh = String(r.slots) !== String(read?.slots)
  if (read) Object.assign(r, read)
  else db.reqs = db.reqs.filter(x => x !== r) // gone, or now only "thanks": nothing to answer
  save()
  console.log(`[${biz.name}] message ${edited === undefined ? 'deleted' : 'edited'} -> ${read ? `${read.intent}, ${read.slots.length} slots` : 'card dropped'}`)
  if (r.via !== 'bot' || !fresh) return
  if (read) await gotIt(biz, r)
  else dropButtons(chatId, r.kb)
}

// ---------- Plain-bot customers pick a time themselves; the owner confirms it ----------

const pickable = (r: Req) => (r.intent === 'book' || r.intent === 'move' ? r.slots.filter(t => t > Date.now()) : [])
const timeButtons = (r: Req, times: number[]) => ({ inline_keyboard: times.map(t => [{ text: say({ k: 'slot', start: t }, Date.now(), r.lang), callback_data: `pick:${r.id}:${t}` }]) })
const dropButtons = (chatId: number, messageId?: number) =>
  messageId && tg('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId }).catch(e => console.warn('Removing time buttons failed:', e.message))

// Answers a plain-bot customer at once: "got it", plus the offered times as buttons.
async function gotIt(biz: Biz, r: Req) {
  const times = pickable(r)
  dropButtons(r.chatId, r.kb) // older buttons would offer times that changed
  r.kb = undefined
  const m = await tg('sendMessage', { chat_id: r.chatId, text: say({ k: times.length ? 'pickTime' : 'gotIt', biz: biz.name }, Date.now(), r.lang), ...(times.length ? { reply_markup: timeButtons(r, times) } : {}) })
  if (times.length) r.kb = m.message_id
  save()
}

// A customer tapped a time button. It never books: the card asks the owner to confirm.
async function onPick(q: any) {
  const [, reqId, at] = String(q.data).match(/^pick:(\w+):(\d+)$/) ?? []
  const chatId = q.message?.chat.id ?? q.from.id // plain-bot chats: the chat id is the user's id
  const r = db.reqs.find(x => x.id === reqId && x.chatId === chatId && x.via === 'bot')
  const biz = r && db.biz[r.ownerId]
  const reply = (popup?: string) => tg('answerCallbackQuery', { callback_query_id: q.id, ...(popup ? { text: popup } : {}) })
  const edit = (text: string, times: number[] = []) =>
    q.message && tg('editMessageText', { chat_id: chatId, message_id: q.message.message_id, text, ...(times.length ? { reply_markup: timeButtons(r!, times) } : {}) })
  if (!r || !biz || r.status !== 'new') {
    await reply(say({ k: 'pickClosed' }, Date.now(), r?.lang ?? q.from.language_code))
    return dropButtons(chatId, q.message?.message_id)
  }
  const start = Number(at)
  const moving = r.intent === 'move' ? upcoming(r.ownerId, chatId) : undefined
  const free = pickable(r).includes(start) && !(await clashes(biz, start, start + biz.slotMin * MIN, moving?.id))
  if (!free) {
    // Taken meanwhile, or the buttons are older than the card: offer what is free now.
    if (pickable(r).includes(start)) Object.assign(r, await slotsFor(biz, r.when ?? { days: [midnight(start)] }, moving, r.text), { picked: undefined })
    const times = pickable(r)
    r.kb = times.length ? q.message?.message_id : undefined
    save()
    await reply()
    return edit(say(times.length ? { k: 'gone' } : { k: 'goneNone', biz: biz.name }, Date.now(), r.lang), times)
  }
  r.picked = start
  r.kb = undefined
  save()
  console.log(`[${biz.name}] customer picked a time`)
  await reply()
  return edit(say({ k: 'picked', start, biz: biz.name }, Date.now(), r.lang))
}

// After the owner answered a card: the chat shows as read on their phone (only with
// Telegram's "mark as read" right), and the customer's time buttons go away.
function settled(r: Req) {
  if (DEMO) return
  const biz = db.biz[r.ownerId]
  const last = r.msgs?.at(-1)?.id
  if (r.via === 'business' && biz?.connId && biz.rights?.can_read_messages && last) {
    tg('readBusinessMessage', { business_connection_id: biz.connId, chat_id: r.chatId, message_id: last }).catch(e => console.warn('Mark as read failed:', e.message))
  }
  dropButtons(r.chatId, r.kb)
}

async function bizForConnection(connId: string): Promise<Biz | undefined> {
  const known = Object.values(db.biz).find(b => b.connId === connId)
  if (known) return known
  // Connected before this server first ran: look the owner up once.
  const c = await tg('getBusinessConnection', { business_connection_id: connId })
  if (!c.is_enabled) return undefined
  const biz = bizFor(c.user.id, c.user.first_name)
  biz.connId = connId
  biz.rights = c.rights ?? {}
  save()
  return biz
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// "Mon–Sat 9:00 AM–7:00 PM" or "Mon–Wed, Fri 9:00 AM–5:00 PM"; "Mon–Sat, set per day" when the hours differ by day.
function hoursText(h: Biz['hours']): string {
  const runs: number[][] = [] // consecutive open days, Monday first
  for (const d of [1, 2, 3, 4, 5, 6, 0].filter(d => h.days.includes(d))) {
    const run = runs.at(-1)
    if (run && (run.at(-1)! + 1) % 7 === d) run.push(d)
    else runs.push([d])
  }
  if (!runs.length) return 'closed every day'
  const days = runs.map(r => (r.length > 2 ? `${DAY_NAMES[r[0]]}–${DAY_NAMES[r.at(-1)!]}` : r.map(d => DAY_NAMES[d]).join(', '))).join(', ')
  const t = (m: number) => hm(new Date(2000, 0, 1).setHours(0, m))
  const spans = new Set(h.days.map(d => h.byDay?.[d] ?? h).map(s => `${t(s.open)}–${t(s.close)}`))
  return spans.size === 1 ? `${days} ${[...spans][0]}` : `${days}, set per day`
}

// Telegram lets the owner untick single bot rights in Chatbots, so say exactly which one is missing.
function businessStatus(biz: Biz): string {
  const fix = `Settings → Telegram Business → Chatbots → @${botName}`
  const add = `Settings → Telegram Business → Chatbots → add @${botName}`
  if (!biz.connId) return biz.connOff ? `turned off, so Booked doesn't see or answer your chats. To turn it back on: ${add}` : add
  if (biz.rights && !biz.rights.can_reply) return `connected, but Booked may not reply. Open ${fix} and allow "Reply to messages", or replies from your glasses won't be sent.`
  if (biz.rights && !biz.rights.can_read_messages) return `connected ✓ (Optional: in ${fix}, allow "Mark messages as read" so chats you answer from the glasses show as read.)`
  return 'connected ✓'
}

const glassesLinked = (biz: Biz) => Object.values(db.devices).includes(biz.ownerId)
// Only the next step, never the whole list: link the glasses, then set the hours (the dashboard
// says when that's done, see setupDone), then a short status. A Telegram Business connection
// that needs attention is said first, whatever the step.
function setupText(biz: Biz): string {
  const chats = biz.connId || biz.connOff ? `Telegram chats: ${businessStatus(biz)}\n\n` : ''
  if (!glassesLinked(biz)) return `${chats}${chats ? 'Next' : 'Welcome to Booked'}: open Booked on your G2 glasses and send me the 6-digit code it shows.`
  if (biz.setupNeeded) return `${chats}Next: set your opening hours, appointment length and prices ${miniApp() ? 'in the Booked dashboard.' : '(send /admin).'}`
  return `${chats}Booked for ${biz.name}: ${hoursText(biz.hours)}, ${biz.slotMin}-min appointments. ${miniApp() ? 'Tap Open Booked to change anything.' : 'Send /admin to change anything.'}`
}
// The dashboard button goes with the message once there's something to do in it.
const dashButton = (biz: Biz) => (miniApp() && glassesLinked(biz) ? { reply_markup: openBooked() } : {})

// The setup was just saved in the dashboard: the owner is done; Telegram chats are the one optional extra.
async function setupDone(biz: Biz) {
  const chats = biz.connId
    ? 'Customers who message you on Telegram now show up on your glasses.'
    : [
        'Next: connect your customers, so their Telegram messages reach your glasses.',
        '1. Telegram → Settings → Telegram Business → Chatbots (needs Telegram Premium)',
        `2. Add @${botName}`,
        '3. Exclude "My contacts" to keep friends private',
        '',
        `No Premium? Share this link instead, and customers book through me: https://t.me/${botName}?start=b${biz.ownerId}`,
      ].join('\n')
  await tg('sendMessage', { chat_id: biz.ownerId, text: `You're all set ✓ Your glasses are ready.\n\n${chats}` }).catch(e => console.warn('Setup message failed:', e.message))
}

const CODE = /^\d{6}$/ // glasses pairing code
const pairTries = limiter(5, 10 * MIN) // per Telegram user: guessing a code takes ~180,000 tries per waiting code

// /delete yes: everything Booked keeps about one owner.
function forget(ownerId: number) {
  for (const p of pending.values()) if (p.ownerId === ownerId) undo(ownerId, p.id)
  notices.delete(ownerId)
  const old = db.biz[ownerId]
  delete db.biz[ownerId]
  // Still added under Telegram Business → Chatbots: Telegram won't say so again, so start over still connected.
  if (old?.connId) Object.assign(bizFor(ownerId, old.name), { connId: old.connId, rights: old.rights })
  db.reqs = db.reqs.filter(r => r.ownerId !== ownerId)
  db.appts = db.appts.filter(a => a.ownerId !== ownerId)
  const drop = <T,>(rec: Record<string, T>, owns: (v: T) => boolean) => {
    for (const [k, v] of Object.entries(rec)) if (owns(v)) delete rec[k]
  }
  drop(db.devices, v => v === ownerId)
  drop(db.customers, v => v === ownerId)
  delete db.langs[ownerId]
  drop(db.sessions, v => v.ownerId === ownerId)
  drop(db.oauth, v => v.ownerId === ownerId)
  drop(db.pairs, v => v.ownerId === ownerId)
  save()
}

async function onBotMessage(m: any) {
  const text: string = m.text.trim()
  const reply = (t: string) => tg('sendMessage', { chat_id: m.chat.id, text: t })

  const link = text.match(/^\/start b(\d+)$/)
  if (link) {
    const biz = db.biz[link[1]]
    if (!biz) return reply('This booking link is no longer active.')
    // The owner tapping their own link (it's in their setup messages) stays the owner, not a customer.
    if (biz.ownerId === m.from.id) return reply('That’s your booking link for customers: share it with them, and they can book through me. To try it yourself, open it from another Telegram account.')
    db.customers[m.chat.id] = biz.ownerId
    save()
    return reply(`Hi! You're booking with ${biz.name}. Tell me when you'd like to come in, e.g. "Thursday after 5".`)
  }

  if (text === '/privacy') return reply(`How Booked handles your data: ${base()}/privacy`)

  const shop = db.biz[db.customers[m.chat.id]]
  const owner = db.biz[m.from.id]
  // A customer's "143000" is a message, not a pairing code (an owner testing their own link can still pair).
  if (shop && !text.startsWith('/') && !(owner && CODE.test(text))) return onCustomer(shop, m.chat.id, 'bot', m.from.first_name, text, m.message_id, false, m.from.language_code)
  if (shop && !owner && text !== '/start setup') return // customers' commands never reach the owner side

  if (CODE.test(text)) {
    if (!pairTries(String(m.from.id))) return reply('Too many tries. Wait 10 minutes, then send the code your glasses show.')
    const pair = Object.values(db.pairs).find(p => p.code === text && !p.ownerId && p.expires > Date.now())
    if (!pair) return reply("That code didn't match. Check the code on your glasses and try again.")
    bizFor(m.from.id, m.from.first_name)
    pair.ownerId = m.from.id
    pair.token = crypto.randomUUID()
    db.devices[pair.token] = m.from.id
    save()
    await reply('Glasses linked ✓')
    await ownerMenu(m.from.id) // the Booked button by the message box (gone after /delete) comes back now, not on the next /start
    // A new owner: what Booked can't guess comes first, with the dashboard one tap away.
    if (db.biz[m.from.id]?.setupNeeded) {
      const next = 'Next: set your opening hours, appointment length and prices in the Booked dashboard. Your glasses start once that is saved.'
      await (miniApp() ? tg('sendMessage', { chat_id: m.chat.id, text: next, reply_markup: openBooked() }) : reply(`${next}\n${loginLink(m.from.id)}`))
    }
    return
  }

  // Only a business connection, a glasses code or an explicit /start setup makes someone an owner.
  if (!owner && text !== '/start setup') {
    return reply("Booked helps small businesses answer bookings from their glasses. If you're a customer, message the business directly.\n\nSetting up Booked for your business? Send /start setup")
  }
  const biz = owner ?? bizFor(m.from.id, m.from.first_name)
  save()
  if (text === '/delete') {
    return reply('This deletes your Booked business: settings, requests, appointments, linked glasses and dashboard sign-ins. It cannot be undone. Send /delete yes to confirm.')
  }
  if (text === '/delete yes') {
    forget(biz.ownerId)
    if (miniApp()) await tg('setChatMenuButton', { chat_id: biz.ownerId, menu_button: { type: 'default' } }).catch(() => {})
    return reply('Deleted. Booked no longer keeps anything about your business. If Booked is still added under Settings → Telegram Business → Chatbots, remove it there too, or new customer messages will set it up again.')
  }
  if (text === '/unlink') {
    const tokens = Object.keys(db.devices).filter(t => db.devices[t] === biz.ownerId)
    for (const t of tokens) delete db.devices[t]
    save()
    return reply(tokens.length ? `Unlinked ${tokens.length} glasses. To link again, send me the code your glasses show.` : 'No glasses are linked.')
  }
  await ownerMenu(biz.ownerId)
  // "/start admin" is what the landing page's "Sign in with Telegram" button sends.
  if (text === '/admin' || text === '/start admin') {
    if (!miniApp()) return reply(`Your Booked dashboard (the link works once, for 10 minutes):\n${loginLink(biz.ownerId)}`)
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Your Booked dashboard:', reply_markup: openBooked() })
  }
  return tg('sendMessage', { chat_id: m.chat.id, text: setupText(biz), ...dashButton(biz) })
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

// What a customer message says: its text or caption, a voice note as text, or a short
// line for a photo, sticker and the like, so nothing they send goes unseen.
// asIs: nothing to read, show it as it is.
async function heard(m: any): Promise<{ text: string; asIs?: boolean } | undefined> {
  if (m.text ?? m.caption) return { text: m.text ?? m.caption }
  const a = m.voice ?? m.audio ?? m.video_note
  if (a) {
    const plain = { text: `(${m.video_note ? 'video' : 'voice'} message, ${a.duration ?? '?'} s)`, asIs: true }
    if (!voiceReady || !(a.duration <= MAX_NOTE_S) || a.file_size > MAX_NOTE_BYTES) return plain
    try {
      const f = await tg('getFile', { file_id: a.file_id })
      const r = await fetch(`${TG_API}/file/bot${TOKEN}/${f.file_path}`, { signal: AbortSignal.timeout(15_000) })
      const audio = new Uint8Array(await r.arrayBuffer())
      if (!r.ok || audio.length > MAX_NOTE_BYTES) throw new Error(`download: HTTP ${r.status}, ${audio.length} bytes`)
      const said = await transcribe(audio, f.file_path)
      if (said) return { text: `(voice) ${said}` }
    } catch (e) {
      console.warn('Voice note not transcribed:', (e as Error).message)
    }
    return plain
  }
  const kind = m.photo ? 'a photo' : m.video ? 'a video' : m.sticker ? 'a sticker' : m.animation ? 'a GIF' : m.document ? 'a file' : m.location || m.venue ? 'a location' : m.contact ? 'a contact' : m.poll ? 'a poll' : undefined
  return kind && { text: `(sent ${kind})`, asIs: true }
}

async function onUpdate(u: any) {
  if (u.business_connection) {
    const c = u.business_connection
    const biz = bizFor(c.user.id, c.user.first_name)
    biz.connId = c.is_enabled ? c.id : undefined
    biz.rights = c.is_enabled ? c.rights ?? {} : undefined // no rights object: the owner allowed none
    biz.connOff = !c.is_enabled || undefined
    save()
    await ownerMenu(biz.ownerId)
    const off = `Booked is no longer connected to your Telegram Business account (it was removed under Chatbots, or Telegram Premium ended), so it doesn't see or answer customer chats. Your bookings and settings are kept. To reconnect: Settings → Telegram Business → Chatbots → add @${botName}. Customers can still book through your link: https://t.me/${botName}?start=b${biz.ownerId}`
    await tg('sendMessage', { chat_id: c.user_chat_id, text: c.is_enabled ? setupText(biz) : off, ...(c.is_enabled ? dashButton(biz) : {}) })
    return
  }
  // Customers fix typos and take messages back: the open card follows.
  const ebm = u.edited_business_message
  if (ebm) {
    const biz = await bizForConnection(ebm.business_connection_id)
    if (biz && ebm.from?.id !== biz.ownerId && ebm.text) await reread(biz, ebm.chat.id, [ebm.message_id], ebm.text)
    return
  }
  const del = u.deleted_business_messages
  if (del) {
    const biz = await bizForConnection(del.business_connection_id)
    if (biz) await reread(biz, del.chat.id, del.message_ids)
    return
  }
  const em = u.edited_message
  if (em?.text && em.chat.type === 'private') {
    const shop = db.biz[db.customers[em.chat.id]]
    if (shop) await reread(shop, em.chat.id, [em.message_id], em.text.trim())
    return
  }
  if (u.callback_query) return onPick(u.callback_query)
  const bm = u.business_message
  if (bm) {
    const biz = await bizForConnection(bm.business_connection_id)
    if (!biz) return
    if (bm.from?.id === biz.ownerId) {
      // Booked's own replies come back here too; they never close a request ("Busy" keeps it, snoozed).
      if (bm.sender_business_bot) return
      // The owner answered in this chat: nothing left to show on the glasses.
      for (const r of db.reqs) if (r.ownerId === biz.ownerId && r.chatId === bm.chat.id && r.status === 'new') r.status = 'done'
      save()
      return
    }
    // Other bots and Telegram's own notices (777000) aren't customers: no card for them.
    if (bm.from?.is_bot || bm.from?.id === 777000) return
    lastIn.set(chatKey(biz.ownerId, bm.chat.id), bm.date * 1000)
    const said = await heard(bm)
    if (said) await onCustomer(biz, bm.chat.id, 'business', bm.chat.first_name ?? 'Customer', said.text, bm.message_id, said.asIs, bm.from?.language_code)
    return
  }
  const m = u.message
  if (m?.chat.type !== 'private') return
  if (m.text) return onBotMessage(m)
  // Anything else from a plain-bot customer: voice notes, photos and the like.
  const shop = db.biz[db.customers[m.chat.id]]
  const said = shop && (await heard(m))
  if (said) await onCustomer(shop, m.chat.id, 'bot', m.from.first_name, said.text, m.message_id, said.asIs)
}

async function poll() {
  for (;;) {
    try {
      const updates = await tg('getUpdates', {
        offset: db.offset,
        timeout: 30,
        allowed_updates: ['message', 'edited_message', 'callback_query', 'business_connection', 'business_message', 'edited_business_message', 'deleted_business_messages'],
      })
      // Chats are handled side by side, so one slow AI read doesn't hold up the others;
      // each chat's own updates stay in order.
      // shortcut: the next batch still waits for the slowest chat (an AI read is capped at 8 s); use per-chat queues if that shows.
      const chats = new Map<number, any[]>()
      for (const u of updates) {
        const chat = (u.business_message ?? u.message ?? u.edited_business_message ?? u.edited_message ?? u.deleted_business_messages ?? u.callback_query?.message)?.chat.id ?? 0
        chats.set(chat, [...(chats.get(chat) ?? []), u])
      }
      await Promise.all([...chats.values()].map(async us => {
        for (const u of us) await onUpdate(u).catch(e => console.error('Update failed:', e.message))
      }))
      // Confirmed only once handled: after a crash Telegram sends them again, and the handlers tolerate a re-run.
      if (updates.length) {
        db.offset = updates.at(-1).update_id + 1
        save()
      }
    } catch (e) {
      console.error('Polling error:', (e as Error).message)
      await sleep(5000)
    }
  }
}

// ---------- Glasses API ----------

// ---------- Undo: every action waits UNDO_MS before anything reaches the customer ----------

const UNDO_MS = 5000
type Pending = { id: string; ownerId: number; reqId?: string; label: string; sendAt: number; run: () => Promise<string>; timer?: ReturnType<typeof setTimeout> }
const pending = new Map<string, Pending>()
const notices = new Map<number, { text: string; at: number; ok?: boolean }>() // last result per owner, flashed on the glasses; ok false: it didn't go through

// Telegram only lets business bots reply in chats the customer wrote to in the last 24 h.
const tooOld = (e: unknown) => (e as Error).message.includes('BUSINESS_PEER_USAGE_MISSING')

function friendly(e: unknown): string {
  const msg = (e as Error).message
  if (tooOld(e)) return 'Chat too old for Booked. Reply on phone'
  if (/blocked by the user|user is deactivated/.test(msg)) return 'Not sent: they blocked the bot'
  if (msg.includes('Business is not connected')) return 'Not sent: Telegram Business is off'
  if (msg.includes('Business replies are off')) return 'Not sent: allow replies in Telegram'
  if (/chat not found/i.test(msg)) return 'Not sent: chat not found'
  if (msg.includes('Too Many Requests')) return 'Not sent: Telegram busy, try again'
  return 'Not sent, try again' // the raw error is in the server log
}

// shortcut: held actions live in memory, so a server restart during the 5 s drops them (nothing is sent); persist them if restarts become common.
function hold(ownerId: number, label: string, reqId: string | undefined, run: () => Promise<string>) {
  const p: Pending = { id: id(), ownerId, reqId, label, sendAt: Date.now() + UNDO_MS, run }
  // Stays in `pending` while it runs, so the glasses see the result and the end of
  // the hold together and don't move on to the next card before the result shows.
  p.timer = setTimeout(async () => {
    let text: string
    let ok = true
    try {
      text = await p.run()
      // A card that is still waiting and not snoozed afterwards wasn't answered (time taken, nothing to send).
      const r = p.reqId ? db.reqs.find(x => x.id === p.reqId) : undefined
      // Done but not messaged (chat too old) needs the owner too: shown like a failure, longer.
      ok = !(r && r.status === 'new' && !(r.snooze && r.snooze > Date.now())) && !text.includes('Not sent')
    } catch (e) {
      console.warn('Action failed:', (e as Error).message)
      text = friendly(e)
      ok = false
    }
    notices.set(ownerId, { text, at: Date.now(), ok })
    pending.delete(p.id)
    await refit(ownerId).catch(e => console.warn('Refreshing offered times failed:', e.message))
  }, UNDO_MS)
  pending.set(p.id, p)
  return { id: p.id, label, sendAt: p.sendAt }
}

function undo(ownerId: number, pendingId: string): string {
  const p = pending.get(pendingId)
  if (!p || p.ownerId !== ownerId || Date.now() >= p.sendAt) return 'Too late to undo'
  clearTimeout(p.timer)
  pending.delete(pendingId)
  return `Undone: ${p.label}`
}

// What the glasses say during the undo window.
function describe(ownerId: number, reqId: string, option: string): string | undefined {
  const req = db.reqs.find(r => r.id === reqId && r.ownerId === ownerId && r.status === 'new')
  if (!req) return undefined
  const name = cardName(req.name, req.chatId)
  if (option === 'skip') return `Clearing ${name}`
  if (option === 'later') return `Hiding ${name} for 15 min`
  if (option.startsWith('ask:')) return offered(req, Number(option.slice(4)), Date.now()) ? `Asking ${name} about ${label(Number(option.slice(4)), Date.now())}` : undefined
  if (option === 'busy') return `Busy reply to ${name}`
  if (option === 'info') return `Sending prices & info to ${name}`
  if (option === 'thanks') return `Thanking ${name}`
  if (option === 'cancel') return `Cancelling ${name}`
  if (option === 'confirm') return `Confirming ${name}`
  // say:<text>: the owner's own words (dictated, confirmed on the glasses), sent as they are.
  if (option.startsWith('say:')) return option.slice(4).trim() && option.length <= 1004 ? `Replying to ${name}` : undefined
  const start = Number(option.startsWith('slot:') && option.slice(5))
  if (offered(req, start, Date.now())) return `${req.intent === 'move' ? 'Moving' : 'Booking'} ${name} ${label(start, Date.now())}`
}

// The waiting requests as cards, in the order the glasses show them: oldest first,
// and "Later" puts one behind everything before it. Ones held for undo are left out;
// snoozed ones (after "Busy") carry `snooze`, and only the dashboard shows them.
function cards(ownerId: number, now = Date.now()) {
  const held = new Set([...pending.values()].filter(p => p.ownerId === ownerId).map(p => p.reqId))
  const info = !!db.biz[ownerId].info
  const order = (r: Req) => Math.max(r.at, r.queued ?? 0)
  const busyUntil = booked(ownerId).find(a => a.start <= now && a.end > now)?.end // what "Busy" promises, as in answer()
  return db.reqs
    .filter(r => r.ownerId === ownerId && r.status === 'new' && !held.has(r.id))
    .sort((a, b) => order(a) - order(b))
    .map(r => {
      const name = cardName(r.name, r.chatId)
      const appt = upcoming(ownerId, r.chatId)
      // Times booked (or held for a move request) since the card was made aren't offered; refit() finds new ones.
      const free = (t: number) => !taken(ownerId, t, t + db.biz[ownerId].slotMin * MIN, r.intent === 'move' ? appt : undefined, r.id)
      const asked = r.asked && !free(r.asked.start) ? { ...r.asked, why: 'taken' as const } : r.asked
      // The glasses line is "Maria · 6m: <text>", about 58 characters.
      const text = cardText(r.text, r.gist, Math.max(20, 50 - name.length), r.lang)
      const snooze = r.snooze && r.snooze > now ? r.snooze : undefined
      // Telegram lets a business bot answer only within 24 h of the customer's last message.
      const old = r.via === 'business' && now - Math.max(r.at, lastIn.get(chatKey(ownerId, r.chatId)) ?? 0) > 23 * 60 * MIN
      const due = r.promised && r.promisedBy ? hm(r.promisedBy) : undefined // Busy promised a reply by then
      return { id: r.id, name, text, full: r.text, gist: r.gist, at: r.at, intent: r.intent, snooze, old, due, ...card({ ...r, slots: r.slots.filter(free), asked, old }, appt, now, info, busyUntil) }
    })
}

// Whether [start, end) clashes with Booked's calendar or a time held for a move request.
// moving: the customer's own appointment, which doesn't block their new time.
function taken(ownerId: number, start: number, end: number, moving?: Appt, skipReq?: string) {
  const mine = booked(ownerId).filter(a => a !== moving)
  return [...mine, ...proposalBusy(mine, Date.now(), moving), ...offerBusy(db.biz[ownerId], skipReq)].some(b => b.start < end && b.end > start)
}

// Cards whose offered times got taken (by another booking, a walk-in, a move request)
// get new ones, within the days and hours the customer asked about.
async function refit(ownerId: number) {
  const biz = db.biz[ownerId]
  const now = Date.now()
  for (const r of db.reqs.filter(r => r.ownerId === ownerId && r.status === 'new' && (r.intent === 'book' || r.intent === 'move'))) {
    const moving = r.intent === 'move' ? upcoming(ownerId, r.chatId) : undefined
    if (!r.slots.some(t => t > now && taken(ownerId, t, t + biz.slotMin * MIN, moving, r.id))) continue
    // Cards made before `when` was kept: the same days, from the earliest time already offered.
    const when = r.when ?? { days: [...new Set(r.slots.map(midnight))], fromMin: Math.min(...r.slots.map(t => (t - midnight(t)) / MIN)) }
    const picked = r.picked
    Object.assign(r, await slotsFor(biz, when, moving, r.text, r.id))
    if (picked && !r.slots.includes(picked)) r.picked = undefined
  }
  save()
}

// More times for a card: up to 5 free times other than the one it shows, closest to what they
// asked first, then farther out (later that day, then the next days). They join the card's
// offered times, so picking one goes through the same checks as a card row.
async function moreTimes(ownerId: number, id: string) {
  const biz = db.biz[ownerId]
  const r = db.reqs.find(x => x.id === id && x.ownerId === ownerId && x.status === 'new')
  if (!r) return { times: [] }
  const now = Date.now()
  const appt = upcoming(ownerId, r.chatId)
  const moving = r.intent === 'move' ? appt : undefined
  const asked = r.when?.days.length ? Math.min(...r.when.days) : r.slots[0] ? midnight(r.slots[0]) : midnight(now)
  const days = nextDays(Math.max(asked, midnight(now)), 7)
  const busy = await busyTimes(biz, days[0], days[6] + DAY, moving?.id, r.id)
  const shown = Number(card(r, appt, now).options.find(o => /^(slot|ask):/.test(o.id))?.id.split(':')[1])
  const target = r.when?.atMin ?? r.when?.fromMin ?? (r.slots[0] ? (r.slots[0] - midnight(r.slots[0])) / MIN : 12 * 60)
  const far = (t: number) => (Math.abs(midnight(t) - days[0]) / DAY) * 24 * 60 + Math.abs((t - midnight(t)) / MIN - target)
  const picked: number[] = []
  for (const t of candidates({ when: { days }, busy, hours: biz.hours, slotMin: biz.slotMin, now, limit: 0 }).sort((a, b) => far(a) - far(b))) {
    if (picked.length >= 5) break
    // A slot apart from each other and from the card's own time, so the list isn't five times 15 minutes apart.
    if (t === moving?.start || [shown, ...picked].some(p => Math.abs(p - t) < biz.slotMin * MIN)) continue
    picked.push(t)
  }
  picked.sort((a, b) => a - b)
  r.slots = [...new Set([...r.slots, ...picked])]
  save()
  return { times: picked.map(t => timeRow(r, appt, t, now)) }
}

function state(ownerId: number) {
  const biz = db.biz[ownerId]
  const now = Date.now()
  const mine = booked(ownerId).sort((a, b) => a.start - b.start)
  const people = mine.filter(a => !a.kind) // blocked time isn't "with a client" or "next"
  const cur = people.find(a => a.start <= now && a.end > now)
  const next = people.find(a => a.start > now)
  const walkIn = walkInSlot([...mine, ...proposalBusy(mine, now)], biz.hours, biz.slotMin, now)
  const lateTo = lateList(mine, now).filter(a => midnight(a.start) === midnight(now)) // never tomorrow's customer
  const latest = [...pending.values()].filter(p => p.ownerId === ownerId).sort((a, b) => b.sendAt - a.sendAt)[0]
  const requests = cards(ownerId, now).filter(r => !r.snooze)
  return {
    name: biz.name,
    now: cur && { name: cardName(cur.name, cur.chatId), until: hm(cur.end) },
    next: next && { name: cardName(next.name, next.chatId), at: midnight(next.start) === midnight(now) ? hm(next.start) : label(next.start, now) },
    left: people.filter(a => a.start > now && midnight(a.start) === midnight(now)).length,
    // Exactly who "Running late" messages, so the glasses name the person who gets it.
    late: lateTo[0] ? { id: lateTo[0].id, name: cardName(lateTo[0].name, lateTo[0].chatId), reach: reachOf(lateTo[0]) } : null,
    lateAll: lateTo.filter(a => reachOf(a) === 'ok').length, // "tell everyone left today": only those Booked can text
    lateSkip: lateTo.filter(a => reachOf(a) !== 'ok').map(a => cardName(a.name, a.chatId)), // the owner texts these
    requests,
    days: scheduleDays(mine, biz.hours, now, reachOf).map(d => ({ ...d, appts: d.appts.slice(0, 20) })), // a glasses list holds 20 rows
    walkIn: walkIn && hm(walkIn),
    pending: latest && { id: latest.id, label: latest.label, sendAt: latest.sendAt, reqId: latest.reqId },
    notice: notices.get(ownerId),
    serverNow: now, // the glasses count down against this, not their own clock
    voice: voiceReady, // the glasses offer answering by voice and voice commands
    setupNeeded: !!biz.setupNeeded, // the glasses ask for the dashboard setup first
  }
}

async function act(ownerId: number, reqId: string, option: string): Promise<string> {
  const req = db.reqs.find(r => r.id === reqId && r.ownerId === ownerId)
  if (!req || req.status !== 'new') return 'Already handled'
  // Claimed before the first await, so a second run for this request stops above.
  req.status = 'done'
  try {
    const toast = await answer(req, option)
    if (req.status === 'done') settled(req)
    return toast
  } catch (e) {
    req.status = 'new' // nothing went out: the request is back on the glasses
    save()
    throw e
  }
}

// Carries out one card option. Returns the toast; paths that leave the request open reopen it.
async function answer(req: Req, option: string): Promise<string> {
  const ownerId = req.ownerId
  const biz = db.biz[ownerId]
  const appt = upcoming(ownerId, req.chatId)
  const finish = (toast: string) => {
    req.status = 'done'
    save()
    return toast
  }
  const reopen = (toast: string) => {
    req.status = 'new'
    save()
    return toast
  }

  const name = cardName(req.name, req.chatId)
  if (option === 'skip') return finish(`Cleared ${name}`)
  if (option === 'later') {
    // Off the glasses for 15 min, then behind everything older: never straight back.
    req.queued = Date.now()
    req.snooze = Date.now() + 15 * MIN
    return reopen(`${name} hidden for 15 min`)
  }

  // A time that isn't quite what they asked: ask first. The time is held for them, and the
  // card is off the glasses until they answer (their "yes" brings it back as a one-tap
  // booking), or for 2 hours.
  if (option.startsWith('ask:')) {
    const start = Number(option.slice(4))
    if (!offered(req, start, Date.now())) return reopen("That time isn't offered")
    const moving = req.intent === 'move' && appt ? appt : undefined
    if (await clashes(biz, start, start + biz.slotMin * MIN, moving?.id, req.id)) return reopen('Slot just got taken. Pick another')
    // A move names the appointment it replaces, so it can't read as a second booking.
    const text = moving ? moveText(moving.name, moving.start, start, Date.now(), req.lang) : say({ k: 'offer', start }, Date.now(), req.lang)
    await send(biz, req.chatId, req.via, text)
    Object.assign(req, { offer: { start, at: Date.now(), move: !!moving }, snooze: Date.now() + 120 * MIN, queued: Date.now() })
    return reopen(`Asked ${name} about ${label(start, Date.now())}`)
  }

  if (option.startsWith('say:')) {
    await send(biz, req.chatId, req.via, option.slice(4).trim())
    return finish(`Sent to ${name}`)
  }

  if (option === 'confirm' && appt) {
    // "Keep" after they turned down our proposed move, else "Already booked".
    await send(biz, req.chatId, req.via, say({ k: req.proposal ? 'keep' : 'already', start: appt.start }, Date.now(), req.lang))
    appt.proposed = undefined
    return finish(`Confirmed ${name} ${label(appt.start, Date.now())}`)
  }

  // The promise ("I'll get back to you by 12:10") is kept: the card comes back 5 min
  // before the current client is done (or before 30 min), so there is time to answer.
  if (option === 'busy') {
    const cur = booked(ownerId).find(a => a.start <= Date.now() && a.end > Date.now())
    await send(biz, req.chatId, req.via, say({ k: 'busy', until: cur?.end }, Date.now(), req.lang))
    const by = cur?.end ?? Date.now() + 30 * MIN
    Object.assign(req, { snooze: Math.max(Date.now() + MIN, by - 5 * MIN), promised: true, promisedBy: by })
    return reopen(`Told ${name} you'll reply by ${hm(by)}`)
  }

  // Owner-written text, sent word for word: the model never writes a reply.
  if (option === 'info') {
    if (!biz.info) return reopen('Add prices & info in the dashboard first')
    await send(biz, req.chatId, req.via, biz.info)
    return finish(`Sent prices & info to ${name}`)
  }
  if (option === 'thanks') {
    await send(biz, req.chatId, req.via, say({ k: 'thanks' }, Date.now(), req.lang))
    return finish(`Thanked ${name}`)
  }

  // Cancel messages the customer first and only then changes the calendar, so a
  // refused message never leaves a change the customer doesn't know about.
  // Past Telegram's 24 h window a booking, move or cancel still happens; the owner texts them,
  // and the bot keeps a reminder in the owner's own chat so it isn't lost when the flash goes.
  const unsent = ' · Not sent: text them yourself'
  const followUp = (what: string) =>
    tg('sendMessage', { chat_id: ownerId, text: `Follow up: ${what}. Booked couldn't message ${req.name}: Telegram allows it only within 24 h of their last message. Text them yourself.` }).catch(e => console.warn('Follow-up note failed:', e.message))
  if (option === 'cancel' && appt) {
    const sent = await send(biz, req.chatId, req.via, say({ k: 'cancelled', start: appt.start }, Date.now(), req.lang)).then(() => true, e => (tooOld(e) ? false : Promise.reject(e)))
    appt.status = 'cancelled'
    appt.proposed = undefined
    if (appt.gid && biz.google) await googleDelete(biz, appt.gid).catch(e => console.warn('Google delete failed:', e.message))
    if (!sent) await followUp(`cancelled ${req.name}'s ${spoken(appt.start, Date.now())}`)
    return finish(`Cancelled ${name}${sent ? '' : unsent}`)
  }

  const start = Number(option.startsWith('slot:') && option.slice(5))
  if (!offered(req, start, Date.now())) return reopen("That time isn't offered")
  const end = start + biz.slotMin * MIN
  const moving = req.intent === 'move' && appt ? appt : undefined
  const overlaps = (busy: Interval[]) => busy.some(b => b.start < end && b.end > start)
  // Booked's own calendar is checked again after the Google lookup, so a booking made meanwhile counts.
  if (overlaps(await busyTimes(biz, start, end, moving?.id, req.id)) || overlaps(booked(ownerId).filter(a => a !== moving))) {
    Object.assign(req, await slotsFor(biz, req.when ?? { days: [new Date(start).setHours(0, 0, 0, 0)] }, moving, req.text), { proposal: undefined })
    return reopen('Slot just got taken. Pick another')
  }

  // Booking and moving change Booked's calendar before the message, with no await
  // in between, so nothing can take the slot while Telegram answers; a refused
  // message rolls the change back. Google Calendar is only told once it went out.
  const summary = `${req.name} (Booked)`
  if (moving) {
    const was = { start: moving.start, end: moving.end, made: moving.made, proposed: moving.proposed }
    Object.assign(moving, { start, end, made: Date.now(), proposed: undefined })
    save()
    const sent = await send(biz, req.chatId, req.via, say({ k: 'moved', start }, Date.now(), req.lang)).then(() => true, e => {
      if (tooOld(e)) return false
      Object.assign(moving, was)
      throw e
    })
    if (moving.gid && biz.google) await googleMove(biz, moving.gid, summary, start, end).catch(e => console.warn('Google move failed:', e.message))
    if (!sent) await followUp(`moved ${req.name} to ${spoken(start, Date.now())}`)
    return finish(`Moved ${name} to ${label(start, Date.now())}${sent ? '' : unsent}`)
  }
  const a: Appt = { id: id(), ownerId, chatId: req.chatId, via: req.via, name: req.name, start, end, made: Date.now(), status: 'booked' }
  db.appts.push(a)
  save()
  const sent = await send(biz, req.chatId, req.via, say({ k: 'booked', start }, Date.now(), req.lang)).then(() => true, e => {
    if (tooOld(e)) return false
    db.appts.splice(db.appts.indexOf(a), 1)
    throw e
  })
  if (biz.google) a.gid = await googleInsert(biz, summary, start, end).catch(e => (console.warn('Google insert failed:', e.message), undefined))
  if (!sent) await followUp(`booked ${req.name} for ${spoken(start, Date.now())}`)
  return finish(`Booked ${name} ${label(start, Date.now())}${sent ? '' : unsent}`)
}

// One card option, picked on the glasses or in the dashboard. Anything that messages
// the customer is held UNDO_MS; the rest happens at once.
async function choose(ownerId: number, reqId: string, option: string): Promise<{ toast: string } | { pending: ReturnType<typeof hold> }> {
  // A second tap (or request) while one action for this card is held would answer the customer twice.
  if ([...pending.values()].some(p => p.ownerId === ownerId && p.reqId === reqId)) return { toast: 'Already sending' }
  if (option === 'info' && !db.biz[ownerId].info) return { toast: await act(ownerId, reqId, option) }
  // Past Telegram's reply window only what works without a message: booking, moving, cancelling (the card's rows).
  if (cards(ownerId).find(c => c.id === reqId)?.old && !/^(slot:|cancel$|skip$|later$)/.test(option)) return { toast: 'Chat too old for Booked to message: text them yourself' }
  const what = describe(ownerId, reqId, option)
  if (!what) return { toast: db.reqs.some(r => r.id === reqId && r.ownerId === ownerId && r.status === 'new') ? "That time isn't offered" : 'Already handled' }
  return { pending: hold(ownerId, what, reqId, () => act(ownerId, reqId, option)) }
}

// Tells each customer their own shifted time. Customers Booked can't message are
// skipped and named in the result, so the owner knows whom to text.
async function late(ownerId: number, minutes: number, appts: Appt[]): Promise<string> {
  const biz = db.biz[ownerId]
  const told: string[] = []
  const skipped: string[] = []
  for (const a of appts) {
    if (a.status !== 'booked') continue
    const name = cardName(a.name, a.chatId)
    if (reachOf(a) !== 'ok') {
      skipped.push(name)
      continue
    }
    try {
      await send(biz, a.chatId, a.via, lateText(a.start, minutes, langOf(a.ownerId, a.chatId)))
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

const clashes = async (biz: Biz, start: number, end: number, skip?: string, skipReq?: string) =>
  (await busyTimes(biz, start, end, skip, skipReq)).some(b => b.start < end && b.end > start)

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
  const name = cardName(a.name, a.chatId)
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
        await send(biz, a.chatId, a.via, cancelText(a.start, Date.now(), langOf(a.ownerId, a.chatId)))
        drop(biz, a)
        return `Cancelled ${name}`
      }),
    }
  }
  if (action === 'propose') {
    const start = Number(b.start)
    if (!(start > now)) return { toast: 'Pick a time' }
    // Only a time the move screen offers (free, in hours), worked out again here;
    // any: a free time the owner named in a spoken command ("push my next one 15 minutes").
    const day = midnight(a.start)
    const free = b.any ? !(await clashes(biz, start, start + (a.end - a.start), a.id)) : moveSlots(a, await busyTimes(biz, day, day + 8 * DAY, a.id), biz.hours, biz.slotMin, now).includes(start)
    if (!free) return { toast: 'Slot just got taken' }
    return {
      pending: hold(ownerId, `Asking ${name} to move to ${label(start, now)}`, undefined, async () => {
        if (a.status !== 'booked') return 'Already cancelled'
        await send(biz, a.chatId, a.via, moveText(a.name, a.start, start, Date.now(), langOf(a.ownerId, a.chatId)))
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

// A spoken command as the line the glasses confirm and the existing glasses call that
// does it on a tap, so it is checked again and held 5 s with undo like any button.
// No call: Booked can't do it, and `say` tells why.
async function commandPlan(ownerId: number, c: Command): Promise<{ say: string; call?: string; body?: object }> {
  const biz = db.biz[ownerId]
  const now = Date.now()
  const mine = booked(ownerId).filter(a => !a.kind && a.end > now).sort((a, b) => a.start - b.start)
  const isWho = (name: string) => !!c.who && cardName(name).toLowerCase().startsWith(c.who.toLowerCase().split(' ')[0])
  const at = c.date && c.time ? new Date(`${c.date}T${c.time}`).getTime() : NaN
  const minutes = Math.min(60, Math.max(1, c.minutes ?? 10))
  if (c.action === 'walkin') return { say: 'Block the next free slot for a walk-in', call: '/api/walkin', body: {} }
  if (c.action === 'late' && c.everyone) return { say: `Tell everyone left today you're ${minutes} min late`, call: '/api/late', body: { all: true, minutes } }
  if (c.action === 'book') {
    const r = db.reqs.find(r => r.ownerId === ownerId && r.status === 'new' && isWho(r.name))
    if (!r) return { say: `No open request from ${c.who ?? 'them'}. Add the booking in the dashboard` }
    if (!offered(r, at, now)) return { say: `${at ? label(at, now) : 'That time'} isn't one of the times Booked offers ${cardName(r.name)}` }
    return { say: `Book ${cardName(r.name)} ${label(at, now)}`, call: '/api/act', body: { id: r.id, option: `slot:${at}` } }
  }
  // late: whoever "Running late" would tell; cancel and move: the next one to start.
  const a = c.who ? mine.find(a => isWho(a.name)) : c.action === 'late' ? lateList(mine, now).find(a => midnight(a.start) === midnight(now)) : mine.find(a => a.start > now)
  if (c.action === 'none') return { say: "Didn't get a command. Try \"I'm running 10 late\"" }
  if (!a) return { say: c.who ? `No upcoming appointment for ${c.who}` : 'No upcoming appointment' }
  const name = cardName(a.name, a.chatId)
  const cant = c.action !== 'cancel' && reachNote(reachOf(a), name) // cancel still works: the owner tells them
  if (cant) return { say: cant }
  if (c.action === 'late') return { say: `Tell ${name} you're ${minutes} min late`, call: '/api/appt/late', body: { id: a.id, minutes } }
  if (c.action === 'cancel') return { say: `Cancel ${name} ${label(a.start, now)}`, call: '/api/appt/cancel', body: { id: a.id } }
  const to = c.shift_minutes ? a.start + c.shift_minutes * MIN : at
  if (!(to > now)) return { say: `Move ${name} to when?` }
  if (await clashes(biz, to, to + (a.end - a.start), a.id)) return { say: `${label(to, now)} isn't free` }
  return { say: `Ask ${name} to move to ${label(to, now)}`, call: '/api/appt/propose', body: { id: a.id, start: to, any: true } }
}

// Undefined when too many codes are waiting (anyone can ask for one).
function newPair() {
  const code = newCode(db.pairs, Date.now())
  if (!code) return undefined
  const pairId = crypto.randomUUID()
  db.pairs[pairId] = { code, expires: Date.now() + 10 * MIN }
  save()
  return { pairId, code, bot: botName }
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

const pairLimit = limiter(10, 10 * MIN) // new pairing codes per client address
const voiceLimit = limiter(30, 10 * MIN) // dictations per owner: each one is paid for

// Behind a local reverse proxy (Tailscale Funnel) every request comes from loopback,
// and the proxy appends the real address to X-Forwarded-For.
function clientIp(req: http.IncomingMessage): string {
  const ip = req.socket.remoteAddress ?? ''
  const fwd = req.headers['x-forwarded-for']
  return /^(::1|127\.|::ffff:127\.)/.test(ip) && typeof fwd === 'string' ? fwd.split(',').at(-1)!.trim() : ip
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
      let ownerId: number
      try {
        ownerId = await finishAuth(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '')
      } catch (e) {
        return res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end((e as Error).message)
      }
      await tg('sendMessage', { chat_id: ownerId, text: 'Google Calendar connected ✓ New bookings will show up there.' })
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h2>Google Calendar connected ✓</h2><p>You can close this tab.</p>')
    }
    if (url.pathname === '/api/bot') return json(res, 200, { bot: botName }) // public: the sign-in button needs it
    if (url.pathname === '/api/pair' && req.method === 'POST') {
      const p = pairLimit(clientIp(req)) && newPair()
      if (p) return json(res, 200, p)
      res.setHeader('Retry-After', '60')
      return json(res, 429, { error: 'Too many pairing codes right now. Try again in a minute.' })
    }
    if (url.pathname === '/api/pair') {
      // 404/410: no such code or it expired; the glasses then ask for a new one.
      const pairId = url.searchParams.get('id') ?? ''
      const p = Object.hasOwn(db.pairs, pairId) ? db.pairs[pairId] : undefined
      if (!p) return json(res, 404, { token: null })
      if (!p.token) return json(res, p.expires > Date.now() ? 200 : 410, { token: null })
      delete db.pairs[pairId] // the device token is handed out once
      save()
      return json(res, 200, { token: p.token })
    }

    if (url.pathname === '/privacy') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile('web/privacy.html'))
    if (url.pathname === '/admin' || url.pathname.startsWith('/api/admin/')) return admin(req, res, url, { busyTimes, send, hold, undo, notices, reach: reachOf, cards, choose, more: moreTimes, appt: apptAction, setupDone, bot: () => botName })
    if (!url.pathname.startsWith('/api/')) return serveApp(url.pathname, res)

    const ownerId = db.devices[(req.headers.authorization ?? '').replace(/^Bearer /, '')]
    if (!ownerId || !db.biz[ownerId]) return json(res, 401, { error: 'Not linked' })

    if (url.pathname === '/api/state') return json(res, 200, state(ownerId))
    if (url.pathname === '/api/act' && req.method === 'POST') {
      const b = await readBody(req)
      return json(res, 200, await choose(ownerId, String(b.id), String(b.option)))
    }
    // Dictation from the glasses mic (bare PCM), or a WAV file for testing by hand. ?id= is the
    // request being answered: the transcript is then tidied into a reply in the customer's language.
    // Nothing is sent here: the glasses show the text and send it with a tap, via /api/act say:.
    if (url.pathname === '/api/voice' && req.method === 'POST') {
      if (!voiceReady) return json(res, 503, { error: 'Voice needs OPENAI_API_KEY on the server' })
      if (!voiceLimit(String(ownerId))) return json(res, 429, { error: 'Too many voice replies, wait a few minutes' })
      const tooBig = () => json(res, 413, { error: 'Over 60 s of audio' })
      if (Number(req.headers['content-length']) > MAX_DICTATION + 44) return tooBig()
      const parts: Buffer[] = []
      let size = 0
      for await (const c of req) {
        // Leaving the loop drops the connection: only a client that lied about its length gets here.
        if ((size += c.length) > MAX_DICTATION + 44) return tooBig()
        parts.push(c)
      }
      const audio = Buffer.concat(parts)
      if (audio.length < 8000) return json(res, 400, { error: 'No audio' }) // under 0.25 s
      const raw = audio.subarray(0, 4).toString() !== 'RIFF'
      // Silence makes the transcriber invent text: say nothing was caught instead.
      if (raw && silent(audio)) return console.log(`[voice] ${audio.length} bytes -> silence`), json(res, 200, { text: '' })
      const said = words(await transcribe(raw ? wav(audio) : audio, 'dictation.wav'))
      console.log(`[voice] ${audio.length} bytes -> ${said ? `${said.length} chars` : 'no words'}`) // never the words themselves
      // ?cmd: a spoken command, answered with what it would do; nothing happens until the glasses make the call.
      if (url.searchParams.has('cmd')) return json(res, 200, { text: said, ...(await commandPlan(ownerId, await command(said, Date.now()))) })
      const r = db.reqs.find(x => x.id === url.searchParams.get('id') && x.ownerId === ownerId)
      return json(res, 200, { text: r ? await punctuate(said) : said }) // exactly what they said
    }
    if (url.pathname === '/api/late' && req.method === 'POST') {
      const b = await readBody(req)
      const minutes = Math.min(60, Math.max(1, Number(b.minutes) || 10))
      // The recipients are fixed now, so the undo label and who gets the message always match.
      const now = Date.now()
      const all = lateList(booked(ownerId), now).filter(a => midnight(a.start) === midnight(now)) // never tomorrow's customer
      const to = b.all ? all : all.slice(0, 1)
      const n = to.filter(a => reachOf(a) === 'ok').length
      if (!to.length) return json(res, 200, { toast: 'No upcoming appointment' })
      if (!n) return json(res, 200, { toast: b.all ? "Can't text any of them from Booked" : reachNote(reachOf(to[0]), cardName(to[0].name, to[0].chatId)) })
      const what = b.all ? `${n} client${n > 1 ? 's' : ''}` : cardName(to[0].name, to[0].chatId)
      return json(res, 200, { pending: hold(ownerId, `Telling ${what} ${minutes} min late`, undefined, () => late(ownerId, minutes, to)) })
    }
    if (url.pathname === '/api/more') return json(res, 200, await moreTimes(ownerId, String(url.searchParams.get('id'))))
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
    // 400/413 from readBody say what was wrong; anything else stays in the server log.
    const status = (e as { status?: number }).status ?? 500
    if (status === 500) console.error(req.url, e)
    json(res, status, { error: status === 500 ? 'Server error' : (e as Error).message })
  }
})

prune()
setInterval(prune, DAY)
server.listen(PORT, () => console.log(`Booked server on :${PORT} as @${botName}${DEMO ? ' (DEMO data)' : ''} (AI: ${aiName}, Google: ${googleReady ? 'ready' : 'off'})`))
if (!DEMO) {
  // Existing owners get the Booked menu button without having to message the bot first.
  for (const b of Object.values(db.biz)) await ownerMenu(b.ownerId)
  poll()
}
