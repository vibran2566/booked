// Telegram Mini App sign-in: Telegram signs the user data it hands the page
// (initData) with a key derived from the bot token, so the server can trust it.
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
import { createHmac, timingSafeEqual } from 'node:crypto'

// The page swaps initData for a session as soon as it opens, so a leaked copy is only good briefly.
const MAX_AGE_S = 60 * 60

// The Telegram user id in a genuine, recent initData string; undefined otherwise.
export function miniAppUser(initData: string, botToken: string, nowS = Date.now() / 1000): number | undefined {
  const p = new URLSearchParams(initData)
  const hash = p.get('hash') ?? ''
  p.delete('hash')
  const check = [...p.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(check).digest('hex')
  if (hash.length !== expected.length || !timingSafeEqual(Buffer.from(hash), Buffer.from(expected))) return undefined
  if (!(nowS - Number(p.get('auth_date')) < MAX_AGE_S)) return undefined
  try {
    const id = JSON.parse(p.get('user') ?? '').id
    return Number.isSafeInteger(id) ? id : undefined
  } catch {
    return undefined
  }
}
