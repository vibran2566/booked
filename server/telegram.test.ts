// Telegram's edges, end to end against the fake Telegram: edits and deletes, Business
// rights, plain-bot customers picking a time, Mini App sign-in.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { fakeTelegram, boot, empty } from './testkit.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const H = { open: 0, close: 24 * 60, days: [0, 1, 2, 3, 4, 5, 6] }
const owner = { ownerId: 5, name: 'Shop', hours: H, slotMin: 45 }
const inDays = (n: number) => new Date(Date.now() + n * DAY)
const weekday = (n: number) => inDays(n).toLocaleDateString('en-US', { weekday: 'long' })

describe('telegram', () => {
  let tg: Awaited<ReturnType<typeof fakeTelegram>>
  let s: Awaited<ReturnType<typeof boot>>
  const start = async (data: object) => {
    s?.stop()
    tg.forget()
    tg.sent.splice(0)
    s = await boot(data, tg.url)
    return s
  }
  const db = () => JSON.parse(readFileSync(s.store, 'utf8'))
  const cards = async () => (await (await s.api('/api/state', { headers: { Authorization: 'Bearer dev' } })).json()).requests
  const act = async (id: string, option: string) =>
    (await s.api('/api/act', { method: 'POST', headers: { Authorization: 'Bearer dev' }, body: JSON.stringify({ id, option }) })).json()
  const calls = (method: string, chat?: number) => tg.sent.filter(m => m.method === method && (chat === undefined || m.chat_id === chat))
  const waitFor = async (what: () => boolean | Promise<boolean>, ms = 3000) => {
    for (let i = 0; i < ms / 30 && !(await what()); i++) await sleep(30)
    assert.ok(await what(), `timed out; server log:\n${s?.log()}`)
  }
  const biz = (chat: number, id: number, text: string, conn = 'c1') =>
    ({ business_connection_id: conn, message_id: id, date: Math.floor(Date.now() / 1000), from: { id: chat, first_name: 'Maria' }, chat: { id: chat, type: 'private', first_name: 'Maria' }, text })

  before(async () => {
    tg = await fakeTelegram()
  })
  after(() => {
    s?.stop()
    tg.close()
  })

  test('a time they did not ask for is asked about first; their yes is a one-tap booking', async () => {
    // 3 PM that day is taken, so the free times nearest it are more than 15 min off.
    const three = new Date(inDays(2)).setHours(15, 0, 0, 0)
    const sam = { id: 'a1', ownerId: 5, chatId: 901, via: 'business', name: 'Sam', start: three, end: three + 45 * MIN, status: 'booked' }
    await start({ ...empty(), biz: { 5: { ...owner, connId: 'c1' } }, devices: { dev: 5 }, appts: [sam] })
    tg.update({ business_message: biz(900, 31, `${weekday(2)} at 3pm?`) })
    await waitFor(async () => (await cards()).length === 1)
    const [card] = await cards()
    const ask = card.options[0]
    assert.match(ask.id, /^ask:/)
    assert.match(ask.label, /^Ask for /)
    assert.ok((await act(card.id, ask.id)).pending)
    await waitFor(() => calls('sendMessage', 900).some(m => /^I can fit you in .* Does that work\?/.test(m.text)), 8000)
    assert.deepEqual(await cards(), []) // off the glasses until they answer
    assert.equal(db().reqs[0].offer.start, Number(ask.id.slice(4))) // held for them

    tg.update({ business_message: biz(900, 32, 'yes') })
    await waitFor(async () => (await cards())[0]?.options[0].label.endsWith('(they said yes)'))
    const [yes] = await cards()
    assert.equal(yes.options[0].id, ask.id.replace('ask:', 'slot:'))
    assert.ok((await act(yes.id, yes.options[0].id)).pending)
    await waitFor(() => calls('sendMessage', 900).some(m => /^Booked you /.test(m.text)), 8000)
  })

  test('a yes to a move is about the booking we asked to move, not their earlier one', async () => {
    const at = (d: number, h: number) => new Date(inDays(d)).setHours(h, 0, 0, 0)
    const appt = (id: string, start: number) => ({ id, ownerId: 5, chatId: 902, via: 'business', name: 'Maria', start, end: start + 45 * MIN, status: 'booked' })
    const later = { ...appt('a2', at(4, 14)), proposed: { start: at(5, 13), at: Date.now() } }
    await start({ ...empty(), biz: { 5: { ...owner, connId: 'c1' } }, devices: { dev: 5 }, appts: [appt('a1', at(1, 12)), later] })
    tg.update({ business_message: biz(902, 41, 'yes') })
    await waitFor(async () => (await cards())[0]?.options[0].label.endsWith('(they said yes)'))
    const [card] = await cards()
    assert.equal(card.options[0].id, `slot:${at(5, 13)}`)
    assert.ok((await act(card.id, card.options[0].id)).pending)
    await waitFor(() => calls('sendMessage', 902).some(m => /^Moved you /.test(m.text)), 8000)
    assert.deepEqual(db().appts.map((a: any) => [a.id, a.start]), [['a1', at(1, 12)], ['a2', at(5, 13)]]) // the earlier one untouched
  })

  test('/start setup: only the next step, linking the glasses', async () => {
    await start({ ...empty() })
    tg.message(911, '/start setup')
    await waitFor(() => calls('sendMessage', 911).length === 1)
    const [m] = calls('sendMessage', 911)
    assert.equal(m.text, 'Welcome to Booked: open Booked on your G2 glasses and send me the 6-digit code it shows.')
    assert.equal(m.reply_markup, undefined) // nothing to open yet
  })

  test('an owner tapping their own booking link stays the owner, not their own customer', async () => {
    await start({ ...empty(), biz: { 5: owner } })
    tg.message(5, '/start b5')
    await waitFor(() => calls('sendMessage', 5).length === 1)
    assert.match(calls('sendMessage', 5)[0].text, /^That’s your booking link for customers/)
    assert.equal(db().customers[5], undefined)
  })

  test('a new owner who pairs their glasses gets the dashboard straight away, no /start needed', async () => {
    await start({ ...empty(), pairs: { p1: { code: '424242', expires: Date.now() + 10 * MIN } } })
    tg.message(910, '424242')
    await waitFor(() => calls('sendMessage', 910).length === 2)
    const [linked, next] = calls('sendMessage', 910).map(m => m.text)
    assert.equal(linked, 'Glasses linked ✓')
    assert.match(next, /^Next: set your opening hours.*\/admin\?login=/s) // the tests run on http: a sign-in link instead of the Mini App button
    assert.equal(db().biz[910].setupNeeded, true)
  })

  test('business: an edit re-reads the open card, deleting its messages drops it', async () => {
    await start({ ...empty(), biz: { 5: { ...owner, connId: 'c1' } }, devices: { dev: 5 } })
    const day = (n: number) => async () => (await cards())[0]?.options.some((o: any) => o.id.startsWith('slot:') && new Date(Number(o.id.slice(5))).getDate() === inDays(n).getDate())

    tg.update({ business_message: biz(900, 11, `${weekday(2)} at 3pm?`) })
    await waitFor(day(2))
    tg.update({ edited_business_message: biz(900, 11, `sorry, ${weekday(3)} at 3pm?`) })
    await waitFor(day(3))
    assert.equal(db().reqs.length, 1)
    assert.match(db().reqs[0].text, /^sorry/)

    tg.update({ business_message: biz(900, 12, 'how much is a beard trim?') })
    await waitFor(() => db().reqs[0].msgs.length === 2)
    tg.update({ deleted_business_messages: { business_connection_id: 'c1', chat: { id: 900, type: 'private' }, message_ids: [11, 99] } })
    await waitFor(() => db().reqs[0]?.text === 'how much is a beard trim?')
    tg.update({ edited_business_message: { ...biz(900, 50, 'unrelated'), from: { id: 5 } } }) // the owner's own edit
    tg.update({ deleted_business_messages: { business_connection_id: 'c1', chat: { id: 900, type: 'private' }, message_ids: [12] } })
    await waitFor(async () => db().reqs.length === 0 && (await cards()).length === 0)
    assert.deepEqual(calls('sendMessage', 900), []) // nothing is ever sent as the owner without a tap
    assert.deepEqual(calls('sendChatAction'), []) // and no "typing…" in the owner's name
  })

  test('rights: a missing reply right is explained and blocks sends; mark-as-read only with its right; disconnects are explained', async () => {
    const slot = Math.ceil((Date.now() + 3 * 60 * MIN) / (15 * MIN)) * 15 * MIN
    const req = (id: string, ownerId: number, chatId: number, msgId: number) =>
      ({ id, ownerId, chatId, via: 'business', name: 'C', text: 'later?', at: Date.now(), intent: 'book', slots: [slot], status: 'new', msgs: [{ id: msgId, text: 'later?' }] })
    await start({
      ...empty(),
      biz: { 5: owner, 6: { ...owner, ownerId: 6, connId: 'c6', rights: { can_reply: true, can_read_messages: true } }, 7: { ...owner, ownerId: 7, connId: 'c7', rights: { can_reply: true } } },
      devices: { dev: 5, dev6: 6, dev7: 7 },
      reqs: [req('r5', 5, 905, 55), req('r6', 6, 906, 66), req('r7', 7, 907, 77)],
    })
    tg.update({ business_connection: { id: 'c5', user: { id: 5, first_name: 'Shop' }, user_chat_id: 5, date: 1, is_enabled: true, rights: { can_read_messages: true } } })
    await waitFor(() => calls('sendMessage', 5).length === 1)
    assert.match(calls('sendMessage', 5)[0].text, /Booked may not reply\. Open Settings → Telegram Business → Chatbots → @TestBot and allow "Reply to messages"/)

    const post = (dev: string, id: string) => s.api('/api/act', { method: 'POST', headers: { Authorization: `Bearer ${dev}` }, body: JSON.stringify({ id, option: `slot:${slot}` }) })
    await Promise.all([post('dev', 'r5'), post('dev6', 'r6'), post('dev7', 'r7')])
    await waitFor(() => calls('sendMessage', 906).length === 1 && calls('sendMessage', 907).length === 1, 8000)
    await sleep(300)
    assert.deepEqual(calls('sendMessage', 905), []) // no reply right: nothing goes out...
    const state5 = await (await s.api('/api/state', { headers: { Authorization: 'Bearer dev' } })).json()
    assert.equal(state5.notice.text, 'Not sent: allow replies in Telegram') // ...and the glasses say why
    assert.equal(state5.requests.length, 1) // the card is back
    assert.deepEqual(calls('readBusinessMessage').map(m => [m.business_connection_id, m.chat_id, m.message_id]), [['c6', 906, 66]])

    tg.update({ business_connection: { id: 'c6', user: { id: 6, first_name: 'Shop' }, user_chat_id: 6, date: 1, is_enabled: false } })
    await waitFor(() => calls('sendMessage', 6).length === 1)
    assert.match(calls('sendMessage', 6)[0].text, /no longer connected.*add @TestBot.*start=b6/s)
    tg.message(6, '/start setup')
    await waitFor(() => calls('sendMessage', 6).length === 2)
    assert.match(calls('sendMessage', 6)[1].text, /turned off, so Booked doesn't see or answer your chats/)
    tg.message(7, '/start setup')
    await waitFor(() => calls('sendMessage', 7).length === 1)
    assert.match(calls('sendMessage', 7)[0].text, /connected ✓ \(Optional: .*"Mark messages as read"/)
  })

  test('plain bot: instant answer with time buttons, an edit refreshes them, a tap makes a confirm card', async () => {
    await start({ ...empty(), biz: { 5: owner }, customers: { 900: 5, 901: 5 }, devices: { dev: 5 } })
    tg.message(901, 'how much is a beard trim?')
    await waitFor(() => calls('sendMessage', 901).length === 1)
    assert.equal(calls('sendMessage', 901)[0].text, 'Got it — Shop will reply shortly.')
    assert.equal(calls('sendMessage', 901)[0].reply_markup, undefined)

    const msg = tg.message(900, `${weekday(2)} at 3pm?`)
    await waitFor(() => calls('sendMessage', 900).length === 1)
    assert.equal(calls('sendChatAction', 900)[0].action, 'typing')
    const first = calls('sendMessage', 900)[0]
    assert.match(first.text, /^Got it — Shop will confirm shortly\. Or tap a time/)
    assert.ok(first.reply_markup.inline_keyboard.length >= 1)

    tg.update({ edited_message: { message_id: msg, date: 1, from: { id: 900, first_name: 'Maria' }, chat: { id: 900, type: 'private' }, text: `${weekday(3)} at 3pm?` } })
    await waitFor(() => calls('sendMessage', 900).length === 2)
    assert.deepEqual(calls('editMessageReplyMarkup', 900).map(m => m.message_id), [first.message_id]) // the old buttons go
    const kb = calls('sendMessage', 900)[1]
    const button = kb.reply_markup.inline_keyboard[0][0]
    assert.match(button.text, new RegExp(`^${weekday(3)} at `))

    tg.update({ callback_query: { id: 'q1', from: { id: 900 }, chat_instance: 'x', data: button.callback_data, message: { message_id: kb.message_id, date: 1, chat: { id: 900, type: 'private' } } } })
    await waitFor(() => calls('editMessageText', 900).length === 1)
    assert.ok(calls('answerCallbackQuery').some(m => m.callback_query_id === 'q1'))
    assert.match(calls('editMessageText', 900)[0].text, /^You picked .* Shop will confirm shortly\.$/)
    assert.equal(calls('editMessageText', 900)[0].reply_markup, undefined)
    const [card] = (await cards()).filter((c: any) => c.intent === 'book')
    assert.match(card.options[0].label, /^Book .* \(their choice\)$/)
    assert.equal(card.options.length, 5) // picked + More times + Busy, Remind me, Clear
    assert.deepEqual(calls('sendMessage', 900).length, 2) // nothing booked yet

    assert.ok((await act(card.id, card.options[0].id)).pending)
    await waitFor(() => calls('sendMessage', 900).length === 3, 8000)
    assert.match(calls('sendMessage', 900)[2].text, /^Booked you .* See you then!$/)
    assert.equal(db().appts[0].start, Number(card.options[0].id.slice(5)))

    tg.update({ callback_query: { id: 'q2', from: { id: 900 }, chat_instance: 'x', data: button.callback_data, message: { message_id: kb.message_id, date: 1, chat: { id: 900, type: 'private' } } } })
    await waitFor(() => calls('answerCallbackQuery').some(m => m.callback_query_id === 'q2'))
    assert.equal(calls('answerCallbackQuery').find(m => m.callback_query_id === 'q2')!.text, 'This request was already answered.')
  })

  test('plain bot: a tap on a time that just went offers the free ones instead', async () => {
    const slot = new Date(inDays(2)).setHours(15, 0, 0, 0)
    await start({
      ...empty(),
      biz: { 5: owner },
      customers: { 900: 5 },
      devices: { dev: 5 },
      reqs: [{ id: 'r1', ownerId: 5, chatId: 900, via: 'bot', name: 'Maria', text: '3pm?', at: Date.now(), intent: 'book', slots: [slot], status: 'new' }],
      appts: [{ id: 'a1', ownerId: 5, chatId: 901, via: 'bot', name: 'Other', start: slot, end: slot + 45 * MIN, status: 'booked' }],
    })
    tg.update({ callback_query: { id: 'q1', from: { id: 900 }, chat_instance: 'x', data: `pick:r1:${slot}`, message: { message_id: 7, date: 1, chat: { id: 900, type: 'private' } } } })
    await waitFor(() => calls('editMessageText', 900).length === 1)
    const edit = calls('editMessageText', 900)[0]
    assert.equal(edit.text, 'That time just went. Here are others:')
    const times = edit.reply_markup.inline_keyboard.map((row: any) => Number(row[0].callback_data.split(':')[2]))
    assert.ok(times.length && !times.includes(slot))
    assert.deepEqual(db().reqs[0].slots, times) // the glasses card offers the same fresh times
    assert.equal(db().reqs[0].picked, undefined)
  })

  test('Mini App sign-in: initData for 1 h, expired sessions pruned on each sign-in', async () => {
    await start({ ...empty(), biz: { 5: owner }, sessions: { old: { ownerId: 5, expires: Date.now() - 1 }, other: { ownerId: 5, expires: Date.now() + DAY } } })
    const initData = (ageS: number) => {
      const f: Record<string, string> = { auth_date: String(Math.floor(Date.now() / 1000) - ageS), user: JSON.stringify({ id: 5, first_name: 'Shop' }) }
      const check = Object.keys(f).sort().map(k => `${k}=${f[k]}`).join('\n')
      const secret = createHmac('sha256', 'WebAppData').update('1:test').digest()
      return new URLSearchParams({ ...f, hash: createHmac('sha256', secret).update(check).digest('hex') }).toString()
    }
    const signIn = (ageS: number) => s.api('/api/admin/tg', { method: 'POST', body: JSON.stringify({ initData: initData(ageS) }) })
    assert.equal((await signIn(2 * 60 * 60)).status, 401)
    const ok = await signIn(60)
    assert.equal(ok.status, 200)
    const { sid } = await ok.json()
    const sessions = db().sessions
    assert.deepEqual(Object.keys(sessions).sort(), [sid, 'other'].sort())
    assert.ok(sessions[sid].expires <= Date.now() + DAY)
  })
})
