// Acting on requests: card rows and text (pure), and against the real server with a
// fake Telegram: queue order, "Later", "Busy" snoozing, quick replies, the dashboard path.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { card, cardText, timeRow } from './plan.ts'
import { moveText } from './schedule.ts'
import { fakeTelegram, boot, empty } from './testkit.ts'

const MIN = 60_000
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('card', () => {
  const now = new Date(2026, 10, 24, 10, 0).getTime()
  const ids = (c: ReturnType<typeof card>) => c.options.map(o => o.id)

  test('at most 5 rows: two answers, then always Busy, Remind me, Clear', () => {
    const slots = [1, 2, 3, 4].map(h => now + h * 60 * MIN)
    const c = card({ intent: 'book', slots, when: { days: [], atMin: 11 * 60 } }, undefined, now) // they asked for 11
    assert.deepEqual(ids(c), [`slot:${slots[0]}`, 'more', 'busy', 'later', 'skip'])
    assert.deepEqual(c.options.map(o => o.label).slice(2), ["Busy: say I'll reply soon", 'Remind me in 15 min', 'Clear (send nothing)'])
    assert.match(c.options[0].label, /^Book Today 11:00 AM$/)
    assert.deepEqual(ids(card({ intent: 'book', slots: [] }, undefined, now)), ['more', 'busy', 'later', 'skip'])
    // With a client now: Busy says when the reply comes, as the message does.
    assert.equal(card({ intent: 'book', slots }, undefined, now, false, now + 40 * MIN).options[2].label, "Busy: say I'll reply by 10:40 AM")
    // Past Telegram's 24 h reply window: still bookable, with no message; the owner texts them.
    const old = card({ intent: 'book', slots, old: true }, undefined, now)
    assert.deepEqual(ids(old), [...slots.slice(0, 3).map(t => `slot:${t}`), 'skip'])
    assert.match(old.options[0].label, /^Book Today 11:00 AM \(no message\)$/)
    assert.match(old.note!, /too old for Booked to message/)
    assert.deepEqual(ids(card({ intent: 'other', slots: [], old: true }, undefined, now)), ['skip'])
  })

  test('rows fit the message: a notice gets a thanks and no Busy; a question gets prices & info (when set) and Busy', () => {
    const labels = (text: string, info: boolean) => card({ intent: 'other', slots: [], text }, undefined, now, info).options.map(o => o.label)
    const tail = ['Remind me in 15 min', 'Clear (send nothing)']
    assert.deepEqual(labels('running 10 min late sorry', true), ['Say "Thanks, see you soon!"', ...tail])
    assert.deepEqual(labels('опаздываю на 10 минут', true), ['Say "Thanks, see you soon!"', ...tail])
    assert.deepEqual(labels('how much is a beard trim?', true), ['Send prices & info', "Busy: say I'll reply soon", ...tail])
    assert.deepEqual(labels('how much is a beard trim?', false), ["Busy: say I'll reply soon", ...tail])
    assert.deepEqual(labels('can I bring my son too', true), ["Busy: say I'll reply soon", ...tail])
    // A long note is cut to one line, the promise first.
    const note = card({ intent: 'move', slots: [], promised: true, promisedBy: now + 40 * MIN, proposal: { start: now + 3 * 60 * MIN, yes: false } }, { start: now + 60 * MIN, end: now + 105 * MIN }, now).note!
    assert.ok(note.startsWith('Promised a reply by 10:40 AM · Has Today 11:00 AM') && note.length <= 56, note)
  })

  test('a time that fits what they asked is booked; any other is asked about first', () => {
    const day = new Date(now).setHours(0, 0, 0, 0)
    const at = (h: number, m = 0) => day + (h * 60 + m) * MIN
    const rows = (when: object, slots: number[]) => slots.map(t => timeRow({ intent: 'book', when: { days: [day], ...when } }, undefined, t, now))
    // "at 7": 7:00 is what they asked; 7:15 is already a guess.
    assert.deepEqual(rows({ atMin: 19 * 60 }, [at(19), at(19, 15)]), [
      { id: `slot:${at(19)}`, label: 'Book Today 7:00 PM' },
      { id: `ask:${at(19, 15)}`, label: 'Ask for Today 7:15 PM' },
    ])
    // "after 4" or just a day: any time picked for them is a guess, so it is asked about.
    assert.deepEqual(rows({ fromMin: 16 * 60 }, [at(16, 45), at(18)]).map(o => o.label), ['Ask for Today 4:45 PM', 'Ask for Today 6:00 PM'])
    assert.equal(rows({}, [at(16, 45)])[0].label, 'Ask for Today 4:45 PM')
    // Waiting for their answer: said on the card; their yes is one tap.
    assert.equal(card({ intent: 'book', slots: [at(19, 30)], offer: { start: at(19, 30) } }, undefined, now).note, 'Asked about Today 7:30 PM · no answer yet')
    assert.equal(card({ intent: 'book', slots: [at(19, 30)], proposal: { start: at(19, 30), yes: true } }, undefined, now).options[0].label, 'Book Today 7:30 PM (they said yes)')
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
    assert.equal((await post('/api/act', { id: 'awake', option: 'later' })).pending.label, 'Hiding C905 for 15 min') // held 5 s with undo, like every answer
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
    // Back 5 min before the promised reply is due.
    assert.ok(Math.abs(r1.promisedBy - (Date.now() + 30 * MIN)) < 10_000)
    assert.ok(Math.abs(r1.snooze - (Date.now() + 25 * MIN)) < 10_000)
    assert.deepEqual(await queue(), [])
    const board = (await (await s.api('/api/admin/state', { headers: { 'X-Booked-Session': 'sid' } })).json()).reqs
    assert.deepEqual(board.map((r: any) => [r.id, !!r.snooze]), [['asleep', true], ['r1', true], ['awake', true]])
    assert.match(board[1].note, /^Promised a reply by /)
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

describe('offered times stay free', () => {
  test('a booking takes its time off other cards, which get new times in the hours they asked for; late never reaches tomorrow', async () => {
    const tg = await fakeTelegram()
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(0, 0, 0, 0)
    const at = (h: number, m = 0) => d.getTime() + (h * 60 + m) * MIN
    const when = { days: [d.getTime()], fromMin: 16 * 60 } // "tomorrow after 4"
    const r = (id: string, chatId: number) => ({ id, ownerId: 5, chatId, via: 'bot', name: `C${chatId}`, text: 'tomorrow after 4?', at: Date.now(), intent: 'book', slots: [at(16, 45), at(17, 30)], when, status: 'new' })
    const s = await boot({
      ...empty(),
      biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 8 * 60, close: 21 * 60, days: [0, 1, 2, 3, 4, 5, 6] }, slotMin: 45 } },
      devices: { dev: 5 },
      reqs: [r('a', 901), r('b', 902)],
      appts: [{ id: 't', ownerId: 5, chatId: 903, via: 'business', name: 'Tom', start: at(10), end: at(10, 45), status: 'booked' }], // tomorrow only
    }, tg.url)
    try {
      const auth = { Authorization: 'Bearer dev' }
      const state = async () => (await s.api('/api/state', { headers: auth })).json()
      assert.ok((await (await s.api('/api/act', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'a', option: `slot:${at(16, 45)}` }) })).json()).pending)
      await sleep(5800)
      const b = (await state()).requests.find((q: any) => q.id === 'b')
      const times = b.options.filter((o: any) => /^(slot|ask):/.test(o.id)).map((o: any) => Number(o.id.split(':')[1]))
      assert.equal(times.length, 1) // the card shows one time; More times lists the rest
      assert.ok(times.every((t: number) => t >= at(16) && (t + 45 * MIN <= at(16, 45) || t >= at(17, 30))), String(times.map((t: number) => new Date(t).toTimeString().slice(0, 5))))
      // Nobody left today: "running late" offers nobody, and the API tells nobody.
      const st = await state()
      assert.equal(st.late, null)
      assert.equal(st.lateAll, 0)
      assert.equal((await (await s.api('/api/late', { method: 'POST', headers: auth, body: JSON.stringify({ minutes: 5 }) })).json()).toast, 'No upcoming appointment')
    } finally {
      s.stop()
      tg.close()
    }
  })
})

describe('more times', () => {
  test('up to 5 other free times, a slot apart, never the card own one; picking one works like a card row', async () => {
    const tg = await fakeTelegram()
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(0, 0, 0, 0)
    const at = (h: number, m = 0) => d.getTime() + (h * 60 + m) * MIN
    const s = await boot({
      ...empty(),
      biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 8 * 60, close: 21 * 60, days: [0, 1, 2, 3, 4, 5, 6] }, slotMin: 45 } },
      devices: { dev: 5 },
      reqs: [{ id: 'a', ownerId: 5, chatId: 901, via: 'bot', name: 'Ana', text: 'tomorrow at 5?', at: Date.now(), intent: 'book', slots: [at(17)], when: { days: [d.getTime()], atMin: 17 * 60 }, status: 'new' }],
      appts: [{ id: 't', ownerId: 5, chatId: 903, via: 'business', name: 'Tom', start: at(18), end: at(18, 45), status: 'booked' }],
    }, tg.url)
    try {
      const auth = { Authorization: 'Bearer dev' }
      const [c] = (await (await s.api('/api/state', { headers: auth })).json()).requests
      assert.deepEqual(c.options.slice(0, 2).map((o: any) => o.label), [`Book Tmrw 5:00 PM`, 'More times…'])
      const { times } = await (await s.api('/api/more?id=a', { headers: auth })).json()
      const starts = times.map((o: any) => Number(o.id.split(':')[1]))
      assert.ok(times.length >= 1 && times.length <= 5, String(times.length))
      assert.ok(times.every((o: any) => o.id.startsWith('ask:') && o.label.startsWith('Ask for '))) // none is the 5:00 they named
      assert.ok(starts.every((t: number) => Math.abs(t - at(17)) >= 45 * MIN), 'a slot away from the card time')
      assert.ok(starts.every((t: number) => t + 45 * MIN <= at(18) || t >= at(18, 45)), 'Tom at 6 is never offered')
      assert.ok(starts.every((t: number, i: number) => i === 0 || t - starts[i - 1] >= 45 * MIN), 'a slot apart')
      assert.ok(starts.every((t: number) => t >= at(8) && t < at(21)), String(times.map((o: any) => o.label))) // plenty free: all on the day they asked
      assert.ok((await (await s.api('/api/act', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'a', option: times[0].id }) })).json()).pending)
    } finally {
      s.stop()
      tg.close()
    }
  })
})

describe('asking about a move', () => {
  test('the question word for word, when the new time is on another day', () => {
    const now = new Date(2026, 10, 27, 12).getTime()
    assert.equal(
      moveText('Maria', new Date(2026, 10, 27, 18, 30).getTime(), new Date(2026, 10, 28, 8).getTime(), now),
      'Hi Maria, could we move your appointment from today at 6:30 PM to tomorrow at 8:00 AM? Reply yes, or tell me a time that works.',
    )
  })

  test('names the appointment it replaces, so it never reads as a second booking', async () => {
    const tg = await fakeTelegram()
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(0, 0, 0, 0)
    const at = (h: number, m = 0) => d.getTime() + (h * 60 + m) * MIN
    const s = await boot({
      ...empty(),
      biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 8 * 60, close: 21 * 60, days: [0, 1, 2, 3, 4, 5, 6] }, slotMin: 45 } },
      devices: { dev: 5 },
      reqs: [{ id: 'm', ownerId: 5, chatId: 902, via: 'bot', name: 'Maria', text: 'can we move to later?', at: Date.now(), intent: 'move', slots: [at(18)], when: { days: [d.getTime()] }, status: 'new' }],
      appts: [{ id: 'a', ownerId: 5, chatId: 902, via: 'bot', name: 'Maria', start: at(15), end: at(15, 45), status: 'booked' }],
    }, tg.url)
    try {
      const auth = { Authorization: 'Bearer dev' }
      const [c] = (await (await s.api('/api/state', { headers: auth })).json()).requests
      assert.equal(c.options[0].label, 'Ask to move to Tmrw 6:00 PM')
      assert.ok((await (await s.api('/api/act', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'm', option: c.options[0].id }) })).json()).pending)
      await sleep(5800)
      assert.deepEqual(tg.sent.filter(m => m.chat_id === 902).map(m => m.text), ['Hi Maria, could we move your appointment from tomorrow at 3:00 PM to 6:00 PM? Reply yes, or tell me a time that works.'])
    } finally {
      s.stop()
      tg.close()
    }
  })
})

describe('setup first', () => {
  test('a new owner sees setup on the glasses until hours, length and prices are saved', async () => {
    const tg = await fakeTelegram()
    const s = await boot({
      ...empty(),
      biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 540, close: 1140, days: [1, 2, 3, 4, 5, 6] }, slotMin: 45, setupNeeded: true } },
      devices: { dev: 5 },
      sessions: { sid: { ownerId: 5, expires: Date.now() + 60 * MIN } },
    }, tg.url)
    try {
      const state = async () => (await (await s.api('/api/state', { headers: { Authorization: 'Bearer dev' } })).json()).setupNeeded
      assert.equal(await state(), true)
      const week = Array(7).fill({ open: 540, close: 1140 })
      const saved = await s.api('/api/admin/settings', { method: 'POST', headers: { 'X-Booked-Session': 'sid' }, body: JSON.stringify({ name: 'Shop', slotMin: 30, week, info: 'Cut $30' }) })
      assert.equal(saved.status, 200)
      assert.equal(await state(), false)
      // The bot says the owner is done, and only then mentions Telegram chats.
      await sleep(300)
      assert.match(tg.sent.find(m => m.chat_id === 5)?.text ?? '', /^You're all set ✓ Your glasses are ready\.\n\nNext: connect your customers.*\n2\. Add @TestBot\n.*No Premium\? Share this link/s)
      // From Booked in the Even app: the glasses' link signs in to the dashboard; anything else doesn't.
      const signIn = (token: string) => s.api('/api/admin/device', { method: 'POST', body: JSON.stringify({ token }) })
      const { sid } = await (await signIn('dev')).json()
      assert.equal((await s.api('/api/admin/state', { headers: { 'X-Booked-Session': sid } })).status, 200)
      assert.equal((await signIn('nope')).status, 401)
    } finally {
      s.stop()
      tg.close()
    }
  })
})
