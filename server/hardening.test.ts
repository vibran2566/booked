// Abuse and data-safety checks: the pure parts directly, the rest against the real
// server (main.ts) talking to a fake Telegram.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { limiter, newCode, offered, MAX_PAIRS, type Pair } from './limits.ts'
import { fakeTelegram, boot, empty } from './testkit.ts'

const MIN = 60_000
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'booked-test-'))

// store.ts loads its file on import, so point it at a scratch file first.
process.env.STORE = join(dir, 'store.json')
const store = await import('./store.ts')

describe('store', () => {
  const owner = { ownerId: 5, name: 'Shop', hours: store.DEFAULT_HOURS, slotMin: 45 }

  test('a missing file starts empty, anything unreadable crashes instead of wiping', () => {
    assert.deepEqual(store.load(join(dir, 'nope.json')).biz, {})
    const bom = join(dir, 'bom.json')
    writeFileSync(bom, '\uFEFF' + JSON.stringify({ ...empty(), biz: { 5: owner } }))
    assert.equal(store.load(bom).biz[5].name, 'Shop') // saved by Notepad
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{"biz": {')
    assert.throws(() => store.load(bad), SyntaxError)
    const folder = join(dir, 'folder.json')
    mkdirSync(folder)
    assert.throws(() => store.load(folder), /EISDIR/) // stands in for EBUSY and other read errors
  })

  test('save keeps the previous file as .bak', () => {
    store.db.biz[5] = owner
    store.save()
    store.db.biz[5] = { ...owner, name: 'Renamed' }
    store.save()
    assert.equal(JSON.parse(readFileSync(process.env.STORE + '.bak', 'utf8')).biz[5].name, 'Shop')
    assert.equal(JSON.parse(readFileSync(process.env.STORE!, 'utf8')).biz[5].name, 'Renamed')
  })

  test('prune drops old handled requests and expired sign-ins', () => {
    const now = Date.now()
    const req = { ownerId: 5, chatId: 1, via: 'bot' as const, name: 'C', text: 'hi', intent: 'other' as const, slots: [] }
    store.db.reqs = [
      { ...req, id: 'old-done', at: now - 8 * 24 * 60 * MIN, status: 'done' },
      { ...req, id: 'old-new', at: now - 8 * 24 * 60 * MIN, status: 'new' },
      { ...req, id: 'recent', at: now - MIN, status: 'done' },
    ]
    store.db.sessions = { gone: { ownerId: 5, expires: now - 1 }, kept: { ownerId: 5, expires: now + MIN } }
    store.db.oauth = { gone: { ownerId: 5, expires: now - 1 }, kept: { ownerId: 5, expires: now + MIN }, legacy: 5 as any }
    store.db.pairs = { gone: { code: '111111', expires: now - 1 }, kept: { code: '222222', expires: now + MIN } }
    store.prune(now)
    assert.deepEqual(store.db.reqs.map(r => r.id), ['old-new', 'recent'])
    assert.deepEqual(Object.keys(store.db.sessions), ['kept'])
    assert.deepEqual(Object.keys(store.db.oauth), ['kept'])
    assert.deepEqual(Object.keys(store.db.pairs), ['kept'])
  })
})

describe('limits', () => {
  test('limiter allows max per window, per key', () => {
    const ok = limiter(5, 10 * MIN)
    const t = 1_000_000
    for (let i = 0; i < 5; i++) assert.equal(ok('a', t + i), true)
    assert.equal(ok('a', t + 10), false)
    assert.equal(ok('b', t + 10), true)
    assert.equal(ok('a', t + 10 * MIN + 5), true) // the first ones have aged out
  })

  test('pairing codes: 6 digits, expired ones pruned, capped, never a busy loop', () => {
    const now = 5_000_000
    const pairs: Record<string, Pair> = { old: { code: '123456', expires: now - 1 } }
    const code = newCode(pairs, now)!
    assert.match(code, /^\d{6}$/)
    assert.equal(pairs.old, undefined)
    for (let i = 0; i < MAX_PAIRS; i++) pairs[i] = { code: String(100000 + i), expires: now + MIN }
    assert.equal(newCode(pairs, now), undefined) // full: refused at once instead of searching
  })

  test('only a time Booked offered, still ahead, can be booked', () => {
    const now = 10_000_000
    const r = { slots: [now + 60 * MIN], asked: { start: now + 90 * MIN }, proposal: { start: now + 120 * MIN, yes: true } }
    assert.equal(offered(r, now + 60 * MIN, now), true)
    assert.equal(offered(r, now + 90 * MIN, now), true)
    assert.equal(offered(r, now + 120 * MIN, now), true)
    assert.equal(offered({ ...r, proposal: { start: now + 120 * MIN, yes: false } }, now + 120 * MIN, now), false) // they said no
    assert.equal(offered(r, now + 30 * MIN, now), false) // never offered
    assert.equal(offered(r, 1000, now), false) // 1970
    assert.equal(offered({ slots: [now - MIN] }, now - MIN, now), false) // passed
    assert.equal(offered({ slots: [] }, NaN, now), false)
  })
})

describe('server', () => {
  let tg: Awaited<ReturnType<typeof fakeTelegram>>
  const servers: { stop: () => void; log: () => string }[] = []
  const H = { open: 0, close: 24 * 60, days: [0, 1, 2, 3, 4, 5, 6] }
  const owner = { ownerId: 5, name: 'Shop', hours: H, slotMin: 45 }
  // One server at a time: they all poll the same fake Telegram.
  const start = async (data: object | string, env?: Record<string, string>) => {
    for (const s of servers.splice(0)) s.stop()
    tg.forget()
    tg.sent.splice(0) // each test counts only its own server's calls
    const s = await boot(data, tg.url, env)
    servers.push(s)
    return s
  }
  const repliesTo = (chat: number) => tg.sent.filter(m => m.method === 'sendMessage' && m.chat_id === chat).map(m => m.text!)
  const waitFor = async (what: () => boolean, ms = 3000) => {
    for (let i = 0; i < ms / 30 && !what(); i++) await sleep(30)
    assert.ok(what(), `timed out; server log:\n${servers.map(s => s.log()).join('\n')}`)
  }

  before(async () => {
    tg = await fakeTelegram()
  })
  after(() => {
    for (const s of servers) s.stop()
    tg.close()
  })

  test('a corrupt store stops the server instead of starting empty', async () => {
    await assert.rejects(start('{"biz": {'), /did not start/)
  })

  test('pairing: per-address limit, global cap, expiry and one-time token', async () => {
    const s = await start(empty())
    const codes = await Promise.all(Array.from({ length: 12 }, () => s.api('/api/pair', { method: 'POST' })))
    assert.equal(codes.filter(r => r.status === 200).length, 10)
    assert.equal(codes.filter(r => r.status === 429).length, 2)
    const { code } = await codes[0].json()
    assert.match(code, /^\d{6}$/)

    // 50 codes already waiting: refused at once, the server stays responsive.
    const pairs: Record<string, object> = {}
    for (let i = 0; i < 50; i++) pairs['p' + i] = { code: String(100000 + i), expires: Date.now() + 10 * MIN }
    pairs.expired = { code: '999999', expires: Date.now() - 1 }
    pairs.linked = { code: '888888', ownerId: 5, token: 'tok', expires: Date.now() + MIN }
    const t = await start({ ...empty(), biz: { 5: owner }, devices: { tok: 5 }, pairs })
    assert.equal((await t.api('/api/pair', { method: 'POST' })).status, 429)
    assert.equal((await t.api('/api/bot')).status, 200)
    assert.equal((await t.api('/api/pair?id=p1')).status, 200)
    assert.equal((await t.api('/api/pair?id=constructor')).status, 404)
    assert.equal((await (await t.api('/api/pair?id=linked')).json()).token, 'tok')
    assert.equal((await t.api('/api/pair?id=linked')).status, 404) // handed out once
  })

  test('bot: strangers stay strangers, customers are never paired, owners can pair, unlink and delete', async () => {
    const s = await start({
      ...empty(),
      biz: { 5: owner },
      customers: { 900: 5 },
      devices: { old: 5 },
      sessions: { sid: { ownerId: 5, expires: Date.now() + MIN } },
      appts: [{ id: 'a1', ownerId: 5, chatId: 900, via: 'bot', name: 'C', start: Date.now() + 60 * MIN, end: Date.now() + 105 * MIN, status: 'booked' }],
      pairs: { p: { code: '143000', expires: Date.now() + 10 * MIN } },
    })
    const db = () => JSON.parse(readFileSync(s.store, 'utf8'))

    tg.message(77, 'hi')
    await waitFor(() => repliesTo(77).length === 1)
    assert.match(repliesTo(77)[0], /If you're a customer, message the business directly/)
    assert.equal(db().biz[77], undefined)

    tg.message(900, '143000') // a customer, not a pairing code
    tg.message(900, '/admin') // and no owner menu for customers
    await waitFor(() => db().reqs.length === 1)
    await sleep(200)
    assert.equal(Object.keys(db().devices).length, 1)
    assert.equal(db().biz[900], undefined)
    assert.deepEqual(repliesTo(900).map(t => t.startsWith('Got it — Shop')), [true]) // only the instant "got it", no owner menu

    tg.message(78, '/start setup')
    await waitFor(() => !!db().biz[78])

    for (let i = 0; i < 5; i++) tg.message(79, '000000')
    tg.message(79, '143000') // the right code, but over the limit
    await waitFor(() => repliesTo(79).length === 6)
    assert.match(repliesTo(79)[5], /Too many tries/)

    tg.message(5, '143000')
    await waitFor(() => repliesTo(5).includes('Glasses linked ✓'))
    assert.equal(Object.values(db().devices).filter(o => o === 5).length, 2)

    tg.message(5, '/unlink')
    await waitFor(() => repliesTo(5).some(t => t.startsWith('Unlinked 2')))
    assert.deepEqual(db().devices, {})

    tg.message(5, '/privacy')
    await waitFor(() => repliesTo(5).some(t => t.includes('/privacy')))

    tg.message(5, '/delete')
    await waitFor(() => repliesTo(5).some(t => t.includes('/delete yes')))
    assert.ok(db().biz[5])
    tg.message(5, '/delete yes')
    await waitFor(() => !db().biz[5])
    const d = db()
    assert.deepEqual([d.reqs, d.appts, d.customers, d.sessions], [[], [], {}, {}])
    assert.ok(d.biz[78]) // other owners untouched
  })

  test('delete keeps a live Telegram Business connection: Telegram never announces it again', async () => {
    const s = await start({ ...empty(), biz: { 5: { ...owner, connId: 'c1', rights: { can_reply: true } } }, reqs: [{ id: 'r', ownerId: 5, chatId: 900, via: 'business', name: 'C', text: 'hi', at: Date.now(), intent: 'other', slots: [], status: 'new' }] })
    const db = () => JSON.parse(readFileSync(s.store, 'utf8'))
    tg.message(5, '/delete yes')
    await waitFor(() => db().reqs.length === 0)
    const b = db().biz[5]
    assert.deepEqual([b.connId, b.rights, b.setupNeeded, b.info], ['c1', { can_reply: true }, true, undefined])
  })

  test('glasses: one action per card, only offered times, bad bodies are 400/413', async () => {
    const now = Date.now()
    const slot = Math.ceil((now + 3 * 60 * MIN) / (15 * MIN)) * 15 * MIN
    const req = { id: 'r1', ownerId: 5, chatId: 900, via: 'bot', name: 'Cust', text: 'later?', at: now, intent: 'book', slots: [slot], status: 'new' }
    const s = await start({ ...empty(), biz: { 5: owner }, devices: { dev: 5 }, reqs: [req, { ...req, id: 'r2', chatId: 901, intent: 'other', slots: [] }, { ...req, id: 'r3', chatId: 403 }, { ...req, id: 'r4', chatId: 429, slots: [slot + 60 * MIN] }] })
    const post = (path: string, body: string) => s.api(path, { method: 'POST', headers: { Authorization: 'Bearer dev' }, body })
    const act = async (id: string, option: string) => (await post('/api/act', JSON.stringify({ id, option }))).json()

    assert.ok((await act('r1', `slot:${slot}`)).pending)
    assert.equal((await act('r1', `slot:${slot}`)).toast, 'Already sending')
    assert.equal((await act('r2', 'slot:1000')).toast, "That time isn't offered")
    assert.equal((await act('r2', `slot:${slot}`)).toast, "That time isn't offered")
    assert.ok((await act('r3', `slot:${slot}`)).pending) // same time, a customer who blocked the bot
    assert.ok((await act('r4', `slot:${slot + 60 * MIN}`)).pending) // Telegram asks to retry after 1 s

    const bad = await post('/api/act', '{nope')
    assert.equal(bad.status, 400)
    assert.equal((await post('/api/act', 'x'.repeat(20_000))).status, 413)

    await waitFor(() => repliesTo(900).length > 0, 8000) // after the 5 s undo window
    await sleep(300)
    assert.equal(repliesTo(900).length, 1)
    await waitFor(() => repliesTo(429).length > 0, 3000)
    const d = JSON.parse(readFileSync(s.store, 'utf8'))
    // One booking for r1; r3's failed message rolled its booking back and reopened the card.
    assert.deepEqual(d.appts.map((a: any) => [a.chatId, a.start]), [[900, slot], [429, slot + 60 * MIN]])
    assert.equal(d.reqs.find((r: any) => r.id === 'r3').status, 'new')
    assert.ok(existsSync(s.store + '.bak'))
  })

  test('a chat past the 24 h window still gets booked; the owner is told to text them', async () => {
    const now = Date.now()
    const slot = Math.ceil((now + 3 * 60 * MIN) / (15 * MIN)) * 15 * MIN
    const req = { id: 'r1', ownerId: 5, chatId: 400, via: 'business', name: 'Old', text: 'can I come later?', at: now - 25 * 60 * MIN, intent: 'book', slots: [slot], status: 'new' }
    const s = await start({ ...empty(), biz: { 5: { ...owner, connId: 'c1' } }, devices: { dev: 5 }, reqs: [req] })
    const auth = { Authorization: 'Bearer dev' }
    const act = async (option: string) => (await s.api('/api/act', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'r1', option }) })).json()
    assert.match((await act(`ask:${slot}`)).toast, /too old for Booked to message/) // asking needs a message: refused at once
    assert.ok((await act(`slot:${slot}`)).pending)
    await waitFor(() => repliesTo(5).some(t => t.startsWith('Follow up: booked Old for')), 8000)
    const d = JSON.parse(readFileSync(s.store, 'utf8'))
    assert.deepEqual(d.appts.map((a: any) => a.chatId), [400])
    assert.equal(d.reqs[0].status, 'done')
    const { notice } = await (await s.api('/api/state', { headers: auth })).json()
    assert.match(notice.text, /^Booked Old .* · Not sent: text them yourself$/)
    assert.equal(notice.ok, false)
  })
})
