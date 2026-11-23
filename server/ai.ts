import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { guessIntent, midnight, nextDays, parseWhen, type Intent, type When } from './time.ts'

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic({ timeout: 8000, maxRetries: 1 }) : null

const Reading = z.object({
  intent: z.enum(['book', 'move', 'cancel', 'other']),
  day_offsets: z.array(z.number().int().min(0).max(13)).describe('Days from today the customer means, e.g. [0] today, [1] tomorrow. Empty if no day is mentioned.'),
  at_time: z.string().nullable().describe('Exact time asked for, 24h HH:MM, or null'),
  from_time: z.string().nullable().describe('Earliest acceptable time of day, 24h HH:MM, or null'),
  to_time: z.string().nullable().describe('Latest acceptable time of day, 24h HH:MM, or null'),
})

const SYSTEM = `You read texts that customers send to a small appointment-based business (barber, trainer, tutor...).
Several quick messages from one customer are joined with " / ", oldest first. Read them as one conversation: the latest message wins when they change their mind ("actually nvm" means other), and a later message can fill in an earlier one ("move my appt" then "3 is good" is a move to 15:00).
intent: book (wants a new appointment), move (change the time of an existing one), cancel, or other (greetings, questions, chat, withdrawn requests).
Times: customers text casually, with typos and slang: "2;30" or "2.30" mean 2:30, "tmr"/"tmrw" tomorrow, "weds" Wednesday. A bare hour from 1 to 7 means afternoon. "after 5" -> from 17:00. "after work"/"evening" -> from 17:00. "morning" -> until 12:00. "at 3"/"around 3"/"for 3" -> at_time 15:00.`

const toMin = (s: string | null) => {
  const m = s?.match(/^(\d{1,2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined
}

// Reads a customer's message(s) into an intent and a time window. Claude Haiku
// when a key is set (fast enough to feel instant); the rule parser otherwise,
// and on any failure, so a message is never lost.
export async function readMessage(text: string, now: number): Promise<{ intent: Intent; when: When }> {
  const rules = { intent: guessIntent(text), when: parseWhen(text, now) }
  if (!client) return rules
  try {
    const today = new Date(now).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    const res = await client.messages.parse({
      model: 'claude-haiku-5-5',
      max_tokens: 512,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: zodOutputFormat(Reading) },
      system: SYSTEM,
      messages: [{ role: 'user', content: `Today is ${today}, time ${new Date(now).toTimeString().slice(0, 5)}.\nMessages: ${text}` }],
    })
    const r = res.parsed_output
    if (res.stop_reason === 'refusal' || !r) return rules
    const today0 = midnight(now)
    const days = r.day_offsets.length
      ? r.day_offsets.map(n => {
          const d = new Date(today0)
          d.setDate(d.getDate() + n)
          return d.getTime()
        })
      : nextDays(now, 7)
    const atMin = toMin(r.at_time)
    const when: When = atMin !== undefined
      ? { days, atMin, fromMin: atMin - 60, toMin: atMin + 120 }
      : { days, fromMin: toMin(r.from_time), toMin: toMin(r.to_time) }
    return { intent: r.intent, when }
  } catch (e) {
    console.warn('Claude read failed, using rules:', (e as Error).message)
    return rules
  }
}
