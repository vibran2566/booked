// Every message Booked sends to a customer, in one place. Replies are fixed text
// (never model-written), so a customer can't make Booked say anything. Times are
// passed as timestamps and formatted here, so each language can format its own.
import { midnight, spoken } from './time.ts'

export type Msg =
  | { k: 'booked'; start: number } // owner picked a time for a new booking
  | { k: 'moved'; start: number } // owner moved them, at their request
  | { k: 'already'; start: number } // they asked for the time they already hold
  | { k: 'keep'; start: number } // they turned down a move the owner proposed
  | { k: 'busy'; until?: number } // owner is busy; until = when the current client finishes
  | { k: 'cancelled'; start: number } // cancelled at their request
  | { k: 'ownerCancel'; start: number } // the owner has to cancel
  | { k: 'ownerMove'; start: number } // the owner moved them (dashboard, already agreed)
  | { k: 'ask'; name: string; from: number; to: number } // owner asks them to move
  | { k: 'late'; start: number; minutes: number } // owner is running late
  | { k: 'thanks' } // acknowledges a message that needs no answer ("running 10 min late sorry")
  // Plain-bot customers only (the bot speaks as itself, never as the owner):
  | { k: 'gotIt'; biz: string } // instant answer to a message that isn't a booking
  | { k: 'pickTime'; biz: string } // instant answer to a booking request, above the time buttons
  | { k: 'slot'; start: number } // one time button
  | { k: 'picked'; start: number; biz: string } // they tapped a time; the owner still confirms it
  | { k: 'gone' } // the time they tapped was taken meanwhile, above fresh buttons
  | { k: 'goneNone'; biz: string } // ...and no other time is free that day
  | { k: 'pickClosed' } // they tapped a button of a request the owner already answered (popup, max 200 chars)

const MIN = 60_000
const hm = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

export function say(m: Msg, now = Date.now()): string {
  const when = (t: number) => spoken(t, now)
  switch (m.k) {
    case 'booked': return `Booked you ${when(m.start)} ✓ See you then!`
    case 'moved': return `Moved you to ${when(m.start)} ✓`
    case 'already': return `You're already booked ${when(m.start)} ✓ See you then!`
    case 'keep': return `No problem, keeping you ${when(m.start)} ✓`
    case 'busy': return m.until ? `With a client right now, I'll get back to you by ${hm(m.until)}.` : "Busy right now, I'll get back to you soon."
    case 'cancelled': return `Cancelled your appointment ${when(m.start)}. Message me anytime to rebook.`
    case 'ownerCancel': {
      const w = when(m.start)
      return `Sorry, I need to cancel your appointment ${/^to/.test(w) ? '' : 'on '}${w}. Message me anytime to rebook.`
    }
    case 'ownerMove': return `I've moved your appointment to ${when(m.start)}. Reply here if that doesn't work for you.`
    case 'ask': {
      const to = midnight(m.from) === midnight(m.to) ? hm(m.to) : when(m.to)
      return `Hi ${m.name}, could we move your appointment from ${when(m.from)} to ${to}? Reply yes, or tell me a time that works.`
    }
    case 'late': return `Running about ${m.minutes} min late, sorry! See you around ${hm(m.start + m.minutes * MIN)}.`
    case 'thanks': return 'Thanks, see you soon!'
    case 'gotIt': return `Got it — ${m.biz} will reply shortly.`
    case 'pickTime': return `Got it — ${m.biz} will confirm shortly. Or tap a time that suits you:`
    case 'slot': return when(m.start).replace(/^./, c => c.toUpperCase())
    case 'picked': return `You picked ${when(m.start)}. ${m.biz} will confirm shortly.`
    case 'gone': return 'That time just went. Here are others:'
    case 'goneNone': return `That time just went, and nothing else is free that day. ${m.biz} will reply with other times.`
    case 'pickClosed': return 'This request was already answered.'
  }
}
