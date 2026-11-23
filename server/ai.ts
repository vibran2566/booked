import { guessIntent, midnight, nextDays, parseWhen, type Intent, type When } from './time.ts'

const KEY = process.env.OPENAI_API_KEY
// A small non-reasoning model: answers in well under a second.
const MODEL = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini'
export const aiName = KEY ? `OpenAI ${MODEL}` : 'off, using rules'

const time = { type: ['string', 'null'], description: '24h HH:MM, or null' }
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'day_offsets', 'at_time', 'from_time', 'to_time'],
  properties: {
    intent: { type: 'string', enum: ['book', 'move', 'cancel', 'other', 'ack'] },
    day_offsets: { type: 'array', items: { type: 'integer' }, description: 'Days from today the customer means, e.g. [0] today, [1] tomorrow. Empty if no day is mentioned.' },
    at_time: { ...time, description: 'Exact time asked for, 24h HH:MM, or null' },
    from_time: { ...time, description: 'Earliest acceptable time of day, 24h HH:MM, or null' },
    to_time: { ...time, description: 'Latest acceptable time of day, 24h HH:MM, or null' },
  },
}

const SYSTEM = `You read texts that customers send to a small appointment-based business (barber, trainer, tutor...).
Several quick messages from one customer are joined with " / ", oldest first. Read them as one conversation: the latest message wins when they change their mind ("actually nvm" means other), and a later message can fill in an earlier one ("move my appt" then "3 is good" is a move to 15:00).
intent: book (wants a new appointment), move (change the time of an existing one), cancel, ack (only thanks/ok/see you/emoji that needs no reply), or other (greetings, questions, chat, withdrawn requests).
If the customer has a booking confirmed a few minutes ago and now says "nvm", "never mind", "actually no" or similar, they are taking that booking back: cancel.
Times: customers text casually, with typos and slang: "2;30" or "2.30" mean 2:30, "tmr"/"tmrw" tomorrow, "weds" Wednesday. A bare hour from 1 to 7 means afternoon. "after 5" -> from 17:00. "after work"/"evening" -> from 17:00. "morning" -> until 12:00. "at 3"/"around 3"/"for 3" -> at_time 15:00.`

const toMin = (s: string | null) => {
  const m = s?.match(/^(\d{1,2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined
}

// Reads a customer's message(s) into an intent and a time window with OpenAI when
// a key is set; the rule parser otherwise, and on any failure, so no message is lost.
// `context` describes the customer's current booking, so "nvm" right after a
// confirmation reads as a cancel and "later" as a move.
export async function readMessage(text: string, now: number, context = ''): Promise<{ intent: Intent; when: When }> {
  const rules = { intent: guessIntent(text), when: parseWhen(text, now) }
  if (!KEY) return rules
  try {
    const today = new Date(now).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Today is ${today}, time ${new Date(now).toTimeString().slice(0, 5)}. ${context}\nMessages: ${text}` },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'reading', strict: true, schema: SCHEMA } },
      }),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error?.message ?? `HTTP ${r.status}`)
    const msg = j.choices[0].message
    if (msg.refusal || !msg.content) return rules
    const out = JSON.parse(msg.content) as { intent: Intent; day_offsets: number[]; at_time: string | null; from_time: string | null; to_time: string | null }

    const today0 = midnight(now)
    const offsets = out.day_offsets.filter(n => n >= 0 && n <= 13)
    const days = offsets.length
      ? offsets.map(n => {
          const d = new Date(today0)
          d.setDate(d.getDate() + n)
          return d.getTime()
        })
      : nextDays(now, 7)
    const atMin = toMin(out.at_time)
    const when: When = atMin !== undefined
      ? { days, atMin, fromMin: atMin - 60, toMin: atMin + 120 }
      : { days, fromMin: toMin(out.from_time), toMin: toMin(out.to_time) }
    return { intent: out.intent, when }
  } catch (e) {
    console.warn('OpenAI read failed, using rules:', (e as Error).message)
    return rules
  }
}
