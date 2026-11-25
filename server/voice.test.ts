// Voice: the WAV wrapper, customer voice notes and media through a fake Telegram,
// and the glasses' /api/voice dictation through a fake OpenAI.
// VOICE_LIVE=1 with OPENAI_API_KEY also sends the sample voice note to the real OpenAI.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { wav, MAX_DICTATION } from './voice.ts'
import { fakeTelegram, fakeOpenAI, boot, empty } from './testkit.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const NOTE = readFileSync('server/fixtures/voice.oga') // "Hi, can I come in on Thursday at five thirty for a fade?" (Windows TTS, Ogg Opus)

test('wav wraps 16 kHz 16-bit mono PCM', () => {
  const pcm = new Uint8Array([1, 2, 3, 4])
  const w = wav(pcm)
  assert.equal(w.length, 48)
  assert.equal(w.toString('ascii', 0, 4), 'RIFF')
  assert.equal(w.readUInt32LE(4), 40)
  assert.equal(w.toString('ascii', 8, 16), 'WAVEfmt ')
  assert.deepEqual([w.readUInt16LE(20), w.readUInt16LE(22), w.readUInt32LE(24), w.readUInt32LE(28), w.readUInt16LE(32), w.readUInt16LE(34)], [1, 1, 16000, 32000, 2, 16])
  assert.equal(w.toString('ascii', 36, 40), 'data')
  assert.equal(w.readUInt32LE(40), 4)
  assert.deepEqual([...w.subarray(44)], [1, 2, 3, 4])
})

describe('voice server', () => {
  let tg: Awaited<ReturnType<typeof fakeTelegram>>
  let ai: Awaited<ReturnType<typeof fakeOpenAI>>
  const servers: { stop: () => void; log: () => string; store: string }[] = []
  const H = { open: 0, close: 24 * 60, days: [0, 1, 2, 3, 4, 5, 6] }
  const owner = { ownerId: 5, name: 'Shop', connId: 'c1', hours: H, slotMin: 45 }
  const start = async (data: object, env: Record<string, string> = { OPENAI_API_KEY: 'test', OPENAI_API: ai.url }) => {
    for (const s of servers.splice(0)) s.stop()
    tg.forget()
    const s = await boot(data, tg.url, env)
    servers.push(s)
    return s
  }
  const reqs = (): any[] => JSON.parse(readFileSync(servers[0].store, 'utf8')).reqs
  const waitFor = async (what: () => boolean, ms = 3000) => {
    for (let i = 0; i < ms / 30 && !what(); i++) await sleep(30)
    assert.ok(what(), `timed out; server log:\n${servers.map(s => s.log()).join('\n')}`)
  }
  // A business-chat message from customer `chat`.
  const biz = (chat: number, m: object) =>
    tg.update({ business_message: { business_connection_id: 'c1', message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: 'private', first_name: 'Maria' }, from: { id: chat, first_name: 'Maria' }, ...m } })
  const bot = (chat: number, m: object) => tg.update({ message: { message_id: 1, chat: { id: chat, type: 'private', first_name: 'Ana' }, from: { id: chat, first_name: 'Ana' }, ...m } })

  before(async () => {
    tg = await fakeTelegram()
    ai = await fakeOpenAI()
    tg.file('note.oga', NOTE)
  })
  after(() => {
    for (const s of servers) s.stop()
    tg.close()
    ai.close()
  })

  test('voice notes are transcribed into requests; other media still make a card', async () => {
    await start({ ...empty(), biz: { 5: owner }, customers: { 800: 5 } })
    biz(900, { voice: { file_id: 'note.oga', duration: 4, file_size: NOTE.length } })
    await waitFor(() => reqs().length === 1)
    assert.equal(reqs()[0].text, '(voice) can I come thursday at 5:30')
    assert.equal(reqs()[0].intent, 'book')
    assert.equal(reqs()[0].slots.length > 0, true)
    assert.equal(ai.uploads[0].name, 'note.ogg') // Telegram's .oga, which OpenAI refuses by name
    assert.equal(ai.uploads[0].model, 'gpt-4o-mini-transcribe')
    assert.deepEqual(ai.uploads[0].bytes, new Uint8Array(NOTE))

    // A sticker joins the open request and keeps its times.
    biz(900, { sticker: { file_id: 's' } })
    await waitFor(() => reqs()[0].text.endsWith(' / (sent a sticker)'))
    assert.equal(reqs()[0].intent, 'book')
    assert.equal(reqs()[0].slots.length > 0, true)

    // Plain-bot customers: a photo alone is a card, a caption is read as text, a long note is not transcribed.
    bot(800, { photo: [{ file_id: 'p' }] })
    await waitFor(() => reqs().some(r => r.chatId === 800))
    assert.equal(reqs().find(r => r.chatId === 800).text, '(sent a photo)')
    assert.equal(reqs().find(r => r.chatId === 800).intent, 'other')
    bot(800, { photo: [{ file_id: 'p' }], caption: 'like this, tomorrow at 3?' })
    bot(800, { voice: { file_id: 'note.oga', duration: 300 } })
    await waitFor(() => reqs().find(r => r.chatId === 800).text.includes('300 s'))
    assert.equal(reqs().find(r => r.chatId === 800).text, '(sent a photo) / like this, tomorrow at 3? / (voice message, 300 s)')
    assert.equal(ai.uploads.length, 1)

    // Strangers' photos are ignored, as their texts are.
    bot(801, { photo: [{ file_id: 'p' }] })
    await sleep(300)
    assert.equal(reqs().some(r => r.chatId === 801), false)
  })

  test('without an OpenAI key a voice note is a card with its length, and dictation is off', async () => {
    const s = await start({ ...empty(), biz: { 5: owner }, devices: { dev: 5 } }, {})
    biz(900, { voice: { file_id: 'note.oga', duration: 40, file_size: NOTE.length } })
    await waitFor(() => reqs().length === 1)
    assert.equal(reqs()[0].text, '(voice message, 40 s)')
    assert.equal((await s.api('/api/voice', { method: 'POST', headers: { Authorization: 'Bearer dev' }, body: new Uint8Array(32000) })).status, 503)
  })

  test('/api/voice: auth, limits, WAV to OpenAI, and the reply only goes out via a confirmed act', async () => {
    const now = Date.now()
    const req = { id: 'r1', ownerId: 5, chatId: 900, via: 'business', name: 'Maria', text: 'how much is a fade?', at: now, intent: 'other', slots: [], status: 'new' }
    const s = await start({ ...empty(), biz: { 5: owner }, devices: { dev: 5 }, reqs: [req] })
    const post = (path: string, body: BodyInit, auth = 'Bearer dev') => s.api(path, { method: 'POST', headers: { Authorization: auth }, body })
    const pcm = new Uint8Array(5 * 32000) // 5 s of silence
    ai.text = 'Sure, 25 dollars for a fade'

    assert.equal((await post('/api/voice', pcm, 'Bearer nope')).status, 401)
    assert.equal((await post('/api/voice', new Uint8Array(100))).status, 400)
    assert.equal((await post('/api/voice', new Uint8Array(MAX_DICTATION + 1000))).status, 413)
    const n = ai.uploads.length
    const r = await post('/api/voice?id=r1', pcm)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { text: 'Sure, 25 dollars for a fade' }) // tidying failed (not faked): the transcript as is
    const up = ai.uploads.at(-1)!
    assert.equal(ai.uploads.length, n + 1)
    assert.equal(up.name, 'dictation.wav')
    assert.equal(Buffer.from(up.bytes).toString('ascii', 0, 4), 'RIFF')
    assert.equal(up.bytes.length, 44 + pcm.length)
    assert.deepEqual(tg.sent.filter(m => m.method === 'sendMessage'), []) // nothing went out

    const act = async (option: string) => (await post('/api/act', JSON.stringify({ id: 'r1', option }))).json()
    assert.equal((await act('say:   ')).toast, "That time isn't offered")
    assert.equal((await act('say:' + 'x'.repeat(1001))).toast, "That time isn't offered")
    assert.match((await act('say:Sure, 25 dollars for a fade')).pending.label, /^Replying to Maria/)
    await waitFor(() => tg.sent.some(m => m.method === 'sendMessage'), 8000) // after the 5 s undo window
    assert.deepEqual(tg.sent.filter(m => m.method === 'sendMessage').map(m => [m.chat_id, m.text]), [[900, 'Sure, 25 dollars for a fade']])
    await waitFor(() => reqs()[0].status === 'done')
  })

  test('live: the sample voice note through the real OpenAI', { skip: !(process.env.VOICE_LIVE && process.env.OPENAI_API_KEY) }, async () => {
    await start({ ...empty(), biz: { 5: owner } }, { OPENAI_API_KEY: process.env.OPENAI_API_KEY! })
    biz(900, { voice: { file_id: 'note.oga', duration: 4, file_size: NOTE.length } })
    await waitFor(() => reqs().length === 1, 30_000)
    console.log('live transcript:', reqs()[0].text)
    assert.match(reqs()[0].text, /^\(voice\) .*thursday.*(5:30|five thirty)/i)
    assert.equal(reqs()[0].intent, 'book')
  })
})
