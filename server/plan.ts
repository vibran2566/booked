// What a new customer message turns into on the glasses. Shared by the server and
// the stress test (eval/stress.ts), so both run exactly the same logic.
import { readMessage } from './ai.ts'
import { guessIntent, midnight, spoken, type Interval, type Intent, type When } from './time.ts'

export type Plan = { full: string; intent: Intent; when: When; slots: number[]; already: boolean; gist?: string }

// The glasses font draws Latin (with accents) and Cyrillic but not Arabic, CJK or
// most emoji (checked in the simulator), so cards fall back to the AI's English gist.
const strip = (s: string) => s.replace(/[\p{Extended_Pictographic}️‍]/gu, '').replace(/\s+/g, ' ').trim()
const drawable = (s: string) => /^[ -ɏЀ-ӿ‐-‧]*$/.test(s)
export const cardText = (text: string, gist?: string) => (drawable(strip(text)) ? strip(text) : gist ?? '(message in another language)')
export const cardName = (name: string) => (drawable(strip(name)) && strip(name) ? strip(name) : 'Customer')

const MIN = 60_000

export async function planRequest(o: {
  text: string
  prevText?: string // the customer's still-unanswered request, if any
  now: number
  booking?: Interval & { made?: number } // their next booking
  slotsFor: (when: When, moving?: Interval, text?: string) => Promise<number[]>
}): Promise<Plan | null> {
  // Follow-ups ("yo" then "can I get in at 2:30 wed") join the unanswered request.
  const full = o.prevText ? [...o.prevText.split(' / '), o.text].slice(-4).join(' / ') : o.text
  const b = o.booking
  const minsAgo = b?.made ? Math.round((o.now - b.made) / MIN) : undefined
  const context = b
    ? `The customer has a booking ${spoken(b.start, o.now)}${minsAgo !== undefined ? `, confirmed ${minsAgo} min ago` : ''}.`
    : 'The customer has no booking.'
  let { intent, when, gist } = await readMessage(full, o.now, context)
  // "nvm" right after we confirmed a booking takes that booking back.
  if (intent === 'other' && minsAgo !== undefined && minsAgo < 30 && /\b(nvm|never ?mind|forget it|changed my mind)\b/i.test(o.text)) intent = 'cancel'
  // Hiding a message is worse than an extra card: anything with a question mark,
  // a number or a request word is shown even if the model called it an ack.
  if (intent === 'ack' && (/[?\d]/.test(o.text) || guessIntent(o.text) !== 'other')) intent = guessIntent(o.text) === 'other' ? 'other' : guessIntent(o.text)
  if (intent === 'ack' && !o.prevText) return null // thanks / ok: nothing to show
  // Asking for the exact time they already hold: offer to just confirm it, whatever
  // the model called the message (it wavers between book, move and other here).
  const asking = intent === 'book' || intent === 'move' || guessIntent(o.text) === 'book' // not "running late"
  const already = !!b && asking && intent !== 'cancel' && when.atMin === (b.start - midnight(b.start)) / MIN && when.days.includes(midnight(b.start))
  if (already) intent = 'book'
  const slots = intent === 'book' || intent === 'move' ? await o.slotsFor(when, intent === 'move' ? b : undefined, full) : []
  return { full, intent, when, slots, already, gist }
}
