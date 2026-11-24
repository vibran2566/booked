// Abuse limits and checks on values the glasses send. Pure, so it is unit-tested.
import { randomInt } from 'node:crypto'

// Allows `max` calls per key in any `windowMs`; returns false once a key is over.
export function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>()
  return (key: string, now = Date.now()) => {
    if (hits.size > 10_000) hits.clear() // shortcut: a flood of distinct keys resets everyone; fine for one small server
    const recent = (hits.get(key) ?? []).filter(t => t > now - windowMs)
    const ok = recent.length < max
    if (ok) recent.push(now)
    hits.set(key, recent)
    return ok
  }
}

export type Pair = { code: string; ownerId?: number; token?: string; expires: number }
export const MAX_PAIRS = 50

// Drops expired pairing codes, then returns a new 6-digit code unused by the
// waiting ones, or undefined when MAX_PAIRS are already waiting.
export function newCode(pairs: Record<string, Pair>, now: number): string | undefined {
  for (const [k, p] of Object.entries(pairs)) if (p.expires <= now) delete pairs[k]
  if (Object.keys(pairs).length >= MAX_PAIRS) return undefined
  const used = new Set(Object.values(pairs).map(p => p.code))
  // At most 50 of 900,000 codes are taken, so this all but never retries; still bounded.
  for (let i = 0; i < 20; i++) {
    const code = String(randomInt(100_000, 1_000_000))
    if (!used.has(code)) return code
  }
}

// A time the owner picked on a request card: only one Booked offered, still ahead.
export type Offered = { slots: number[]; asked?: { start: number }; proposal?: { start: number; yes: boolean } }
export const offered = (r: Offered, start: number, now: number) =>
  start > now && (r.slots.includes(start) || r.asked?.start === start || (!!r.proposal?.yes && r.proposal.start === start))
