// What a new customer message turns into on the glasses. Shared by the server and
// the stress test (eval/stress.ts), so both run exactly the same logic.
import { readMessage, type Reply } from './ai.ts'
import { guessLang, toLang, type Lang } from './i18n.ts'
import { guessIntent, label, midnight, parseWhen, spoken, type Asked, type Interval, type Intent, type When } from './time.ts'

export type Proposal = { start: number; yes: boolean } // the customer's answer to a move we proposed
export type Plan = { full: string; intent: Intent; when: When; slots: number[]; already: boolean; gist?: string; asked?: Asked; proposal?: Proposal; lang: Lang }

// The glasses font draws Latin (with accents) and Cyrillic but not Arabic, CJK or
// most emoji (checked in the simulator), so cards fall back to the AI's English gist.
// "AR · " in front tells the owner the reply goes out in Arabic.
const strip = (s: string) => s.replace(/[\p{Extended_Pictographic}️‍]/gu, '').replace(/\s+/g, ' ').trim()
export const drawable = (s: string) => /^[ -ɏЀ-ӿ‐-‧]*$/.test(s)
// Cut at a word, so a card never ends mid-word.
const cut = (s: string, room: number) => {
  if (s.length <= room) return s
  const i = s.lastIndexOf(' ', room - 1)
  return s.slice(0, i > 0 ? i : room - 1) + '…'
}
// What the card shows of their message in `room` characters: their own words in
// quotes when they fit, else the AI's gist (never quoted: they didn't say it).
// A non-English message is tagged with its language ("AR · "): the reply goes out in it.
export function cardText(text: string, gist?: string, room = 50, lang?: string): string {
  const tag = lang && lang !== 'en' ? `${lang.toUpperCase()} · ` : ''
  room -= tag.length
  const t = strip(text)
  const g = gist && strip(gist)
  if (drawable(t) && t.length + 2 <= room) return `${tag}"${t}"`
  if (g && drawable(g)) return tag + cut(g, room)
  return tag + (drawable(t) ? `"${cut(t, room - 2)}"` : '(message in another language)')
}
// No drawable name: "Customer" plus the end of the chat id, so two such customers can be told apart.
export const cardName = (name: string, chatId?: number) => (drawable(strip(name)) && strip(name) ? strip(name) : chatId ? `Customer ${String(chatId).slice(-3)}` : 'Customer')

const MIN = 60_000

// Unmistakable one-word answers to our proposal win over the model.
// Also the yes/no of the languages Booked asks in (i18n.ts), for when the model is off.
const YES = /^(y|ya|yes|yea|yeah|yep|yup|sure|ok|okay|k|kk|works|that works|fine|deal|perfect|sounds good|cool|great|👍|👌|да|хорошо|так|добре|sí|si|oui|ja|sim|evet|نعم|أيوه|ايوه|تمام|हाँ|हां)[\s!.👍]*$/iu
const NO = /^(no|nope|nah|no sorry|sorry no|can'?t|cannot|i can'?t)\b(?!.*\b\d)|^(нет|ні|non|nein|não|hayır|لا|नहीं)[\s!.]*$/iu
const answer = (text: string): Reply | undefined => (YES.test(text.trim()) ? 'yes' : NO.test(text.trim()) ? 'no' : undefined)

type Booking = Interval & { made?: number; proposed?: { start: number; at: number } }

export async function planRequest(o: {
  text: string
  prevText?: string // the customer's still-unanswered request, if any
  now: number
  booking?: Booking // their next booking
  ai?: boolean // false: read with the rule parser only
  lang?: string // what we know of their language: earlier messages, else Telegram's app language
  slotsFor: (when: When, moving?: Interval, text?: string) => Promise<{ slots: number[]; asked?: Asked }>
  offer?: { start: number; at: number; move: boolean } // a time the owner asked them about, awaiting their answer
}): Promise<Plan | null> {
  // Follow-ups ("yo" then "can I get in at 2:30 wed") join the unanswered request.
  const full = o.prevText ? [...o.prevText.split(' / '), o.text].slice(-4).join(' / ') : o.text
  const b = o.booking
  const minsAgo = b?.made ? Math.round((o.now - b.made) / MIN) : undefined
  // A time we offered them, or a move we proposed, that is still open, whoever set it.
  const offer = o.offer && o.offer.start > o.now ? o.offer : undefined
  const p = offer ?? (b?.proposed && b.proposed.start > o.now && b.proposed.start !== b.start ? b.proposed : undefined)
  const context =
    (b ? `The customer has a booking ${spoken(b.start, o.now)}${minsAgo !== undefined ? `, confirmed ${minsAgo} min ago` : ''}.` : 'The customer has no booking.') +
    (p ? ` ${Math.max(0, Math.round((o.now - p.at) / MIN))} min ago we ${offer && !offer.move ? 'offered them' : 'asked them to move it to'} ${spoken(p.start, o.now)} and are waiting for their answer.` : '')
  let { intent, when, gist, reply, lang: read } = await readMessage(full, o.now, context, o.ai ?? true)
  // A message with no words ("5?", "👍") keeps the language the chat already has.
  const lang = read && /\p{L}/u.test(o.text) ? toLang(read) : guessLang(o.text, o.lang)
  // Nothing to move or cancel: a move is a new booking, a cancel just a message.
  if (!b && (intent === 'move' || (intent === 'other' && guessIntent(o.text) === 'move'))) intent = 'book'
  if (!b && intent === 'cancel') intent = 'other'

  if (p) {
    reply = answer(o.text) ?? reply ?? 'none'
    // The time in their answer alone: the request it joins ("wed at 3pm? / yes") names one too.
    const said = o.prevText ? parseWhen(o.text, o.now) : when
    // "yes, but 5 is better" names another time: a counter-offer, not a yes.
    if (reply === 'yes' && said.atMin !== undefined && said.atMin !== (p.start - midnight(p.start)) / MIN) reply = 'none'
    if (reply === 'yes') return { full, intent: offer && !offer.move ? 'book' : 'move', when, slots: [p.start], already: false, gist, proposal: { start: p.start, yes: true }, lang }
    // Turning down our time keeps things as they were, unless they name another time or explicitly cancel.
    const named = said.atMin !== undefined || said.fromMin !== undefined || said.toMin !== undefined
    if (reply === 'no' && !((intent === 'move' || (offer && intent === 'book')) && named) && !(intent === 'cancel' && /cancel/i.test(o.text))) intent = 'other'
    if (intent === 'ack') intent = 'other' // we're waiting for an answer: show whatever they send
  }

  // "nvm" right after we confirmed a booking takes that booking back; hours later
  // it is about something else.
  const nvm = /\b(nvm|never ?mind|forget it|changed my mind)\b/i.test(o.text)
  const fresh = minsAgo !== undefined && minsAgo < 30
  if (intent === 'other' && !p && fresh && nvm) intent = 'cancel'
  if (intent === 'cancel' && !fresh && nvm && guessIntent(o.text) !== 'cancel') intent = 'other'
  // Hiding a message is worse than an extra card: anything with a question mark,
  // a number or a request word is shown even if the model called it an ack.
  if (intent === 'ack' && (/[?\d]/.test(o.text) || guessIntent(o.text) !== 'other')) intent = guessIntent(o.text) === 'other' ? 'other' : guessIntent(o.text)
  if (intent === 'ack' && !o.prevText) return null // thanks / ok: nothing to show
  // Asking for the exact time they already hold: offer to just confirm it, whatever
  // the model called the message (it wavers between book, move and other here).
  const asking = intent === 'book' || intent === 'move' || guessIntent(o.text) === 'book' // not "running late"
  const already = !!b && asking && intent !== 'cancel' && when.atMin === (b.start - midnight(b.start)) / MIN && when.days.includes(midnight(b.start))
  if (already) intent = 'book'
  const { slots, asked } = intent === 'book' || intent === 'move' ? await o.slotsFor(when, intent === 'move' ? b : undefined, full) : { slots: [] }
  const proposal = p && reply === 'no' ? { start: p.start, yes: false } : undefined
  return { full, intent, when, slots, already, gist, asked: already ? undefined : asked, proposal, lang }
}

export type Option = { id: string; label: string }
const NOTE: Partial<Record<Asked['why'], string>> = { taken: 'is taken', break: 'is in your break', past: 'has passed', 'too soon': 'is too soon', closed: 'is outside hours' }
type CardReq = { intent: Intent; slots: number[]; when?: When; already?: boolean; asked?: Asked; proposal?: Proposal; promised?: boolean; promisedBy?: number; picked?: number; old?: boolean; text?: string; offer?: { start: number } }
// A message that only lets the owner know ("running 10 min late", "on my way"), in the reply languages: it needs
// no answer, so its card offers a thanks and no "Busy". Only for messages that aren't a booking, move or cancel.
const NOTICE = /\blate\b|running behind|on my way|\bomw\b|stuck in traffic|be there in|опазд|опоздаю|задерж|в пути|буду через|запізн|tarde|retras|en camino|llego en|retard|en route|j'arrive|atras|a caminho|chego em|verspät|unterwegs|geç kal|gecik|yoldayım|متأخر|تأخير|في الطريق|देर|लेट|रास्ते में/i
// A question (a question mark, or asking about prices): prices & info is offered.
const QUESTION = /\?|price|cost|how much|сколько|цен|стоит|cuánto|precio|combien|prix|quanto|preço|wie viel|preis|fiyat|ne kadar|كم|سعر|कितन|दाम/i
// Answers per card: with the fixed tail (Busy, Remind me, Clear) that is 5 rows, so the
// list never scrolls (scrolling is slow on the glasses). Voice is press-and-hold.
const ANSWERS = 2
const NOTE_ROOM = 56 // characters of the card's note line that fit on the glasses
const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

// One time on a card or in More times. Only the exact time they named ("at 7", on the day they
// said) is booked at once; a time picked for them from a range or a day ("after 4", "tomorrow")
// is a guess, so it is asked about first ("Does that work?").
export function timeRow(r: { intent: Intent; when?: When }, appt: Interval | undefined, t: number, now: number): Option {
  const move = r.intent === 'move' && appt
  const w = r.when
  const named = w?.atMin !== undefined && (!w.days.length || w.days.includes(midnight(t))) && (t - midnight(t)) / MIN === w.atMin
  return named ? { id: `slot:${t}`, label: `${move ? 'Move to' : 'Book'} ${label(t, now)}` } : { id: `ask:${t}`, label: `${move ? 'Ask to move to' : 'Ask for'} ${label(t, now)}` }
}

// The card's rows and a one-line note: their current booking when moving, why the
// time they asked for isn't offered, a reply they were promised.
// info: the owner has set "Prices & info" in the dashboard. busyUntil: when the current client ends.
// Cards end with Remind me and Clear, and with Busy before them when the customer is waiting
// for an answer; labels say what the customer gets.
export function card(r: CardReq, appt: Interval | undefined, now: number, info = false, busyUntil?: number): { note?: string; options: Option[] } {
  const clear = { id: 'skip', label: 'Clear (send nothing)' }
  const verb = r.intent === 'move' && appt ? 'Move to' : 'Book'
  // Past Telegram's 24 h reply window Booked can't message them, but it can still book,
  // move or cancel; the owner texts them. Nothing to ask, so the times are booked as they are.
  if (r.old) {
    const times = r.intent === 'book' || r.intent === 'move' ? r.slots.filter(t => t > now).slice(0, 3).map(t => ({ id: `slot:${t}`, label: `${verb} ${label(t, now)} (no message)` })) : []
    const cancel = r.intent === 'cancel' && appt ? [{ id: 'cancel', label: `Cancel their ${label(appt.start, now)} (no message)` }] : []
    return { note: 'Chat too old for Booked to message: text them after', options: [...times, ...cancel, clear] }
  }
  const p = r.proposal
  const notice = r.intent === 'other' && !p && NOTICE.test(r.text ?? '') // nothing to answer
  const options: Option[] = []
  const notes: string[] = []
  if (r.intent === 'move' && appt) notes.push(`Has ${label(appt.start, now)}`)
  const row = (t: number) => timeRow(r, appt, t, now)
  if (p?.yes && (appt || r.intent === 'book')) options.push({ id: `slot:${p.start}`, label: `${verb} ${label(p.start, now)} (they said yes)` })
  else {
    // A plain-bot customer tapped one of the offered times: confirming it is one tap.
    const picked = r.picked && r.picked > now && r.slots.includes(r.picked) ? r.picked : undefined
    if (picked) options.push({ id: `slot:${picked}`, label: `${verb} ${label(picked, now)} (their choice)` })
    if (p) notes.push(`Said no to ${label(p.start, now)}`)
    const a = r.asked
    const why = a && (a.start <= now ? 'has passed' : NOTE[a.why])
    // Out of hours but free: the owner may still take it.
    if (a && !why) options.push({ id: `slot:${a.start}`, label: `${verb} ${label(a.start, now)} (${a.why})` })
    else if (a) notes.push(`${label(a.start, now)} ${why}`)
    if ((r.intent === 'book' || r.intent === 'move') && !options.length && !r.slots.some(t => t > now)) notes.push('No free times found')
    const slots = r.slots.filter(t => t > now && t !== picked).slice(0, ANSWERS) // the splice below caps all answers at ANSWERS
    options.push(...slots.map(row))
    if (r.intent === 'cancel' && appt) options.push({ id: 'cancel', label: `Cancel their ${label(appt.start, now)}` })
    if (r.already && appt) options.unshift({ id: 'confirm', label: `Say they're booked ${label(appt.start, now)}` })
    else if (p && appt && r.intent !== 'cancel' && !options.length) options.push({ id: 'confirm', label: `Keep ${label(appt.start, now)}` })
    // "Running late sorry": a thanks. A question: the owner's own prices & info, if set.
    if (r.intent === 'other' && notice) options.push({ id: 'thanks', label: 'Say "Thanks, see you soon!"' })
    else if (r.intent === 'other' && info && QUESTION.test(r.text ?? '')) options.push({ id: 'info', label: 'Send prices & info' })
    // A booking or move: the best answer, then More times (any other time is a guess anyway).
    if (r.intent === 'book' || r.intent === 'move') options.splice(1, Infinity, { id: 'more', label: 'More times…' })
  }
  // Most important first: the note line is cut to fit one line on the glasses.
  if (r.promised) notes.unshift(r.promisedBy ? `Promised a reply by ${hm(r.promisedBy)}` : 'Promised a reply')
  if (r.offer && !p) notes.unshift(`Asked about ${label(r.offer.start, now)} · no answer yet`)
  // Busy messages them and brings the card back then; Remind me and Clear send nothing.
  const busy = { id: 'busy', label: `Busy: say I'll reply ${busyUntil && busyUntil > now ? `by ${hm(busyUntil)}` : 'soon'}` }
  options.splice(ANSWERS, Infinity, ...(notice ? [] : [busy]), { id: 'later', label: 'Remind me in 15 min' }, clear)
  return { note: notes.length ? cut(notes.join(' · '), NOTE_ROOM) : undefined, options }
}
