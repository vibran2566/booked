import { readFileSync } from 'node:fs'
import { db, save, type Biz } from './store.ts'
import type { Interval } from './time.ts'

const SCOPE = 'https://www.googleapis.com/auth/calendar.events'
const API = 'https://www.googleapis.com/calendar/v3/calendars'

const client = (() => {
  try {
    return JSON.parse(readFileSync('google-client.json', 'utf8')).web as {
      client_id: string
      client_secret: string
      redirect_uris: string[]
    }
  } catch {
    return null
  }
})()

export const googleReady = !!client
// Back to this server's public address, so it works from a phone; the client file's first URI
// (often localhost) only when there is no public address. Must be listed on the Google OAuth client.
const redirectUri = () => process.env.GOOGLE_REDIRECT_URI ?? (process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/$/, '')}/oauth/callback` : client!.redirect_uris[0])

export function authUrl(ownerId: number): string {
  const state = crypto.randomUUID()
  db.oauth[state] = { ownerId, expires: Date.now() + 60 * 60_000 }
  save()
  const q = new URLSearchParams({
    client_id: client!.client_id,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent', // always returns a refresh token
    state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`
}

async function token(body: Record<string, string>) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: client!.client_id, client_secret: client!.client_secret, ...body }),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`Google token error: ${j.error_description ?? j.error}`)
  return j as { access_token: string; refresh_token?: string; expires_in: number }
}

// Returns the business owner the sign-in belonged to.
export async function finishAuth(code: string, state: string): Promise<number> {
  const s = Object.hasOwn(db.oauth, state) ? db.oauth[state] : undefined
  const ownerId = s && s.expires > Date.now() && db.biz[s.ownerId] ? s.ownerId : undefined
  if (!ownerId) throw new Error('Unknown or expired sign-in link. Send /start to the bot for a new one.')
  delete db.oauth[state]
  const t = await token({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() })
  if (!t.refresh_token) throw new Error('Google did not return a refresh token. Try the link again.')
  db.biz[ownerId].google = { refresh: t.refresh_token, calendarId: 'primary' }
  save()
  return ownerId
}

const access = new Map<number, { token: string; expires: number }>()

async function call(biz: Biz, path: string, init: RequestInit = {}) {
  let a = access.get(biz.ownerId)
  if (!a || a.expires < Date.now() + 60_000) {
    const t = await token({ refresh_token: biz.google!.refresh, grant_type: 'refresh_token' })
    a = { token: t.access_token, expires: Date.now() + t.expires_in * 1000 }
    access.set(biz.ownerId, a)
  }
  const r = await fetch(`${API}/${encodeURIComponent(biz.google!.calendarId)}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
  })
  if (r.status === 204) return null
  const j = await r.json()
  if (!r.ok) throw new Error(`Google Calendar ${r.status}: ${j.error?.message}`)
  return j
}

// Busy times from the owner's Google Calendar (all timed events they haven't marked "free").
export async function googleBusy(biz: Biz, from: number, to: number): Promise<Interval[]> {
  const q = new URLSearchParams({
    timeMin: new Date(from).toISOString(),
    timeMax: new Date(to).toISOString(),
    singleEvents: 'true',
    maxResults: '250',
  })
  const j = await call(biz, `/events?${q}`)
  return (j.items ?? [])
    .filter((e: any) => e.start?.dateTime && e.transparency !== 'transparent' && e.status !== 'cancelled')
    .map((e: any) => ({ start: Date.parse(e.start.dateTime), end: Date.parse(e.end.dateTime) }))
}

const body = (summary: string, start: number, end: number) =>
  JSON.stringify({
    summary,
    description: 'Booked from Telegram with Booked',
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(end).toISOString() },
  })

export async function googleInsert(biz: Biz, summary: string, start: number, end: number): Promise<string> {
  return (await call(biz, '/events', { method: 'POST', body: body(summary, start, end) })).id
}
export async function googleMove(biz: Biz, gid: string, summary: string, start: number, end: number) {
  await call(biz, `/events/${gid}`, { method: 'PATCH', body: body(summary, start, end) })
}
export async function googleDelete(biz: Biz, gid: string) {
  await call(biz, `/events/${gid}`, { method: 'DELETE' })
}
