import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { guessIntent, midnight, nextDays, parseWhen, type Intent, type When } from './time.ts'

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null

const Reading = z.object({
  intent: z.enum(['book', 'move', 'cancel', 'other']),
  day_offsets: z.array(z.number().int().min(0).max(13)).describe('Days from today the customer means, e.g. [0] today, [1] tomorrow. Empty if no day is mentioned.'),
  from_time: z.string().nullable().describe('Earliest time of day they can do, 24h HH:MM, or null'),
  to_time: z.string().nullable().describe('Latest time of day, 24h HH:MM, or null'),
})

const toMin = (s: string | null) => {
  const m = s?.match(/^(\d{1,2}):(\d{2})$/)
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined
}

// Reads a customer's message into an intent and a time window. Uses Claude when
// a key is set; the rule parser covers the common phrasings otherwise or on any failure.
export async function readMessage(text: string, now: number): Promise<{ intent: Intent; when: When }> {
  const rules = { intent: guessIntent(text), when: parseWhen(text, now) }
  if (!client) return rules
  try {
    const today = new Date(now).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    const res = await client.messages.parse({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      output_config: { effort: 'low', format: zodOutputFormat(Reading) },
      system:
        'You read messages a customer sent to a small appointment-based business (barber, trainer, tutor...). ' +
        'Classify the intent: book a new appointment, move an existing one, cancel one, or other (questions, chat). ' +
        'Extract when they want to come as day offsets from today plus an optional daily time window. ' +
        '"after 5" with no am/pm means 17:00. "after work" means from 17:00. "morning" is until 12:00.',
      messages: [{ role: 'user', content: `Today is ${today}, time ${new Date(now).toTimeString().slice(0, 5)}.\nMessage: ${text}` }],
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
    return { intent: r.intent, when: { days, fromMin: toMin(r.from_time), toMin: toMin(r.to_time) } }
  } catch (e) {
    console.warn('Claude read failed, using rules:', (e as Error).message)
    return rules
  }
}
