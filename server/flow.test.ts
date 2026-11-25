// Acting on requests: card rows and text (pure), and against the real server with a
// fake Telegram: queue order, "Later", "Busy" snoozing, quick replies, the dashboard path.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { card, cardText } from './plan.ts'
import { fakeTelegram, boot, empty } from './testkit.ts'

const MIN = 60_000
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('card', () => {
  const now = new Date(2026, 10, 24, 10, 0).getTime()
  const ids = (c: ReturnType<typeof card>) => c.options.map(o => o.id)

  test('at most 4 rows (the 5th is for voice): two answers, Busy, Later', () => {
    const slots = [1, 2, 3, 4].map(h => now + h * 60 * MIN)
    assert.deepEqual(ids(card({ intent: 'book', slots }, undefined, now)), [`slot:${slots[0]}`, `slot:${slots[1]}`, 'busy', 'later'])
    assert.deepEqual(ids(card({ intent: 'book', slots: [] }, undefined, now)), ['busy', 'later', 'skip']) // nothing to answer: Dismiss
    // Past Telegram's 24 h reply window: only clear it away.
    const old = card({ intent: 'book', slots, old: true }, undefined, now)
    assert.deepEqual(ids(old), ['skip', 'later'])
    assert.match(old.note!, /Too old for Booked to reply/)
  })

  test('questions get prices & info and thanks; without info text the row says where to add it', () => {
    const q = { intent: 'other' as const, slots: [] }
    assert.deepEqual(card(q, undefined, now, true).options.map(o => o.label), ['Send prices & info', 'Thanks, see you!', 'Busy, reply later', 'Later, no message'])
    assert.equal(card(q, undefined, now).options[0].label, 'Add prices in dashboard')
  })

  test('moves show the current booking; a promised reply is marked', () => {
    const appt = { start: now + 2 * 60 * MIN, end: now + 165 * MIN }
    assert.equal(card({ intent: 'move', slots: [] }, appt, now).note, 'Has Today 12:00 PM · No free times found')
    assert.equal(card({ intent: 'other', slots: [], promised: true }, undefined, now).note, 'Promised a reply')
  })

  test('their words in quotes when they fit, else the gist unquoted, never cut mid-word', () => {
    assert.equal(cardText('any chance tmrw after 4?', 'Tomorrow after 4?'), '"any chance tmrw after 4?"')
    const long = 'running behind, can we move my appointment to later today?'
    assert.equal(cardText(long, 'Move to later today?'), 'Move to later today?')
    assert.equal(cardText(long, undefined, 40), '"running behind, can we move my…"')
    assert.equal(cardText('مرحبا، هل يمكنني الحجز غدا؟', 'Book tomorrow?'), 'Book tomorrow?')
    assert.equal(cardText('مرحبا'), '(message in another language)')
  })
})

describe('server', () => {
  let tg: Awaited<ReturnType<typeof fakeTelegram>>
  let s: Awaited<ReturnType<typeof boot>>
  const INFO = 'Fade $35 · Beard $15. 12 Main St.'
  before(async () => {
    tg = await fakeTelegram()
    const now = Date.now()
    const r = (id: string, chatId: number, intent: string, minsAgo: number, extra = {}) =>
      ({ id, ownerId: 5, chatId, via: 'bot', name: `C${chatId}`, text: 'hi', at: now - minsAgo * MIN, intent, slots: [], status: 'new', ...extra })
    s = await boot({
      ...empty(),
      biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 0, close: 1440, days: [0, 1, 2, 3, 4, 5, 6] }, slotMin: 45, info: INFO } },
      devices: { dev: 5 },
      sessions: { sid: { ownerId: 5, expires: now + 60 * MIN } },
      reqs: [
        r('r1', 901, 'book', 10),
        r('r2', 902, 'other', 5),
        r('r3', 903, 'other', 1),
        r('asleep', 904, 'other', 30, { snooze: now + 20 * MIN, promised: true }),
        r('awake', 905, 'other', 40, { snooze: now - MIN, promised: true }), // its snooze ran out
      ],
    }, tg.url)
  })
  after(() => {
    s.stop()
    tg.close()
  })
  const post = (path: string, body: object, headers: Record<string, string> = { Authorization: 'Bearer dev' }) =>
    s.api(path, { method: 'POST', headers, body: JSON.stringify(body) }).then(r => r.json())
  const queue = async () => (await (await s.api('/api/state', { headers: { Authorization: 'Bearer dev' } })).json()).requests.map((r: any) => r.id)
  const sentTo = (chat: number) => tg.sent.filter(m => m.chat_id === chat).map(m => m.text)

  test('queue: oldest first, snoozed hidden until due, Later hides a card 15 min without a message', async () => {
    assert.deepEqual(await queue(), ['awake', 'r1', 'r2', 'r3'])
    assert.match((await post('/api/act', { id: 'awake', option: 'later' })).toast, /back in 15 min/)
    assert.deepEqual(await queue(), ['r1', 'r2', 'r3']) // never straight back: a lone card can't loop
    assert.deepEqual(sentTo(905), [])
  })

  test('Busy messages them and snoozes the card 30 min; prices & info go word for word; thanks; dashboard acts too', async () => {
    assert.ok((await post('/api/act', { id: 'r1', option: 'busy' })).pending)
    assert.ok((await post('/api/act', { id: 'r2', option: 'info' })).pending)
    const dash = await post('/api/admin/act', { id: 'r3', option: 'thanks' }, { 'X-Booked-Session': 'sid' })
    assert.equal(dash.pending.label, 'Thanking C903')
    assert.deepEqual(await queue(), []) // held ones are off the glasses (and 'awake' is snoozed by Later)
    await sleep(5800)
    assert.deepEqual(sentTo(901), ["Busy right now, I'll get back to you soon."])
    assert.deepEqual(sentTo(902), [INFO])
    assert.deepEqual(sentTo(903), ['Thanks, see you soon!'])
    const r1 = JSON.parse(readFileSync(s.store, 'utf8')).reqs.find((r: any) => r.id === 'r1')
    assert.equal(r1.status, 'new')
    assert.equal(r1.promised, true)
    assert.ok(Math.abs(r1.snooze - (Date.now() + 30 * MIN)) < 10_000)
    assert.deepEqual(await queue(), [])
    const board = (await (await s.api('/api/admin/state', { headers: { 'X-Booked-Session': 'sid' } })).json()).reqs
    assert.deepEqual(board.map((r: any) => [r.id, !!r.snooze]), [['asleep', true], ['r1', true], ['awake', true]])
    assert.match(board[1].note, /Promised a reply$/)
  })

  test('no prices & info set: the row sends nothing; over 600 characters is refused', async () => {
    const week = Array(7).fill({ open: 540, close: 1140 })
    const settings = (info: string) => s.api('/api/admin/settings', { method: 'POST', headers: { 'X-Booked-Session': 'sid' }, body: JSON.stringify({ name: 'Shop', slotMin: 45, week, info }) })
    assert.equal((await settings('x'.repeat(601))).status, 400)
    assert.equal((await settings('  ')).status, 200)
    assert.equal((await post('/api/act', { id: 'awake', option: 'info' })).toast, 'Add prices & info in the dashboard first')
    await sleep(300)
    assert.deepEqual(sentTo(905), [])
    assert.deepEqual(await queue(), [])
  })
})
