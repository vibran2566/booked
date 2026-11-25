import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { miniAppUser } from './tgauth.ts'

const TOKEN = '123456:TEST-token'
const now = 1_800_000_000

// Builds initData the way Telegram does.
function sign(fields: Record<string, string>, token = TOKEN): string {
  const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(check).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}
const fields = { auth_date: String(now - 60), query_id: 'AAE', user: JSON.stringify({ id: 6947053595, first_name: 'Evan' }) }

test('accepts genuine initData and returns the user id', () => {
  assert.equal(miniAppUser(sign(fields), TOKEN, now), 6947053595)
})

test('rejects tampered, foreign, stale and empty data', () => {
  const good = sign(fields)
  assert.equal(miniAppUser(good.replace('6947053595', '1'), TOKEN, now), undefined) // someone else's id
  assert.equal(miniAppUser(sign(fields, '999:other-bot'), TOKEN, now), undefined) // signed for another bot
  assert.equal(miniAppUser(sign({ ...fields, auth_date: String(now - 2 * 86400) }), TOKEN, now), undefined) // two days old
  assert.equal(miniAppUser(sign({ ...fields, auth_date: String(now - 61 * 60) }), TOKEN, now), undefined) // just over an hour
  assert.equal(miniAppUser(sign({ ...fields, auth_date: String(now - 59 * 60) }), TOKEN, now), 6947053595)
  assert.equal(miniAppUser('', TOKEN, now), undefined)
  assert.equal(miniAppUser('user=%7B%22id%22%3A1%7D', TOKEN, now), undefined) // no hash at all
})
