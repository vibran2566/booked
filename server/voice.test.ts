// Voice: the WAV wrapper, customer voice notes and media through a fake Telegram,
// and the glasses' /api/voice dictation through a fake OpenAI.
// VOICE_LIVE=1 with OPENAI_API_KEY also sends the sample voice note to the real OpenAI.
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { wav, MAX_DICTATION } from './voice.ts'
import { fakeTelegram, fakeOpenAI, boot, empty } from './testkit.ts'

// PCM s16le with a steady tone loud enough to count as speech.
const loud = (n: number) => {
  const b = new Uint8Array(n)
  for (let i = 1; i < n; i += 2) b[i] = 0x10 // 4096
  return b
}

const MIN = 60_000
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
    const pcm = loud(5 * 32000) // 5 s of sound
    ai.text = 'Sure, 25 dollars for a fade'

    assert.equal((await post('/api/voice', pcm, 'Bearer nope')).status, 401)
    assert.equal((await post('/api/voice', new Uint8Array(100))).status, 400)
    assert.equal((await post('/api/voice', new Uint8Array(MAX_DICTATION + 1000))).status, 413)
    const n = ai.uploads.length
    const r = await post('/api/voice?id=r1', pcm)
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { text: 'Sure, 25 dollars for a fade' }) // already punctuated: exactly as said
    const up = ai.uploads.at(-1)!
    assert.equal(ai.uploads.length, n + 1)
    assert.equal(up.name, 'dictation.wav')
    assert.equal(Buffer.from(up.bytes).toString('ascii', 0, 4), 'RIFF')
    assert.equal(up.bytes.length, 44 + pcm.length)
    // Silence is never sent to the transcriber (it invents text for it): nothing was caught.
    assert.deepEqual(await (await post('/api/voice?id=r1', new Uint8Array(5 * 32000))).json(), { text: '' })
    assert.equal(ai.uploads.length, n + 1)
    // No punctuation in the transcript: it is added, every word kept; a version that changes a word isn't used.
    ai.text = 'sure 25 dollars for a fade'
    ai.chat = 'Sure, 25 dollars for a fade.'
    assert.deepEqual(await (await post('/api/voice?id=r1', pcm)).json(), { text: 'Sure, 25 dollars for a fade.' })
    ai.chat = 'Sure, twenty-five dollars for a fade.'
    assert.deepEqual(await (await post('/api/voice?id=r1', pcm)).json(), { text: 'Sure 25 dollars for a fade.' })
    ai.text = 'Sure, 25 dollars for a fade'
    ai.chat = ''
    // Only Maria's chat (900) matters: earlier tests' plain-bot customers get instant "Got it" replies.
    const toMaria = () => tg.sent.filter(m => m.method === 'sendMessage' && m.chat_id === 900)
    assert.deepEqual(toMaria(), []) // nothing went out

    const act = async (option: string) => (await post('/api/act', JSON.stringify({ id: 'r1', option }))).json()
    assert.equal((await act('say:   ')).toast, "That time isn't offered")
    assert.equal((await act('say:' + 'x'.repeat(1001))).toast, "That time isn't offered")
    assert.match((await act('say:Sure, 25 dollars for a fade')).pending.label, /^Replying to Maria/)
    await waitFor(() => toMaria().length > 0, 8000) // after the 5 s undo window
    assert.deepEqual(toMaria().map(m => [m.chat_id, m.text]), [[900, 'Sure, 25 dollars for a fade']])
    await waitFor(() => reqs()[0].status === 'done')
  })

  test('spoken commands: read into an existing glasses call, done only when the glasses make it', async () => {
    const now = Date.now()
    const slot = (h: number) => Math.ceil((now + h * 60 * MIN) / (15 * MIN)) * 15 * MIN
    const appt = (id: string, chatId: number, name: string, start: number) => ({ id, ownerId: 5, chatId, via: 'business', name, start, end: start + 45 * MIN, status: 'booked' })
    const s = await start({
      ...empty(),
      biz: { 5: owner },
      devices: { dev: 5 },
      appts: [appt('a1', 900, 'Dan', slot(1)), appt('a2', 901, 'Sam', slot(2)), appt('a3', 0, 'Rosa', slot(3))],
      reqs: [
        { id: 'r1', ownerId: 5, chatId: 902, via: 'business', name: 'Maria', text: 'thursday 5:30?', at: now, intent: 'book', slots: [slot(48)], status: 'new' },
        // Dan and Sam wrote today, so Telegram lets Booked text them.
        ...[900, 901].map(chatId => ({ id: `w${chatId}`, ownerId: 5, chatId, via: 'business', name: '', text: 'thanks', at: now, intent: 'ack', slots: [], status: 'done' })),
      ],
    })
    const post = (path: string, body: object) => s.api(path, { method: 'POST', headers: { Authorization: 'Bearer dev' }, body: body instanceof Blob ? body : JSON.stringify(body) })
    const say = async (c: object) => {
      ai.chat = JSON.stringify({ action: 'none', who: null, everyone: false, minutes: null, date: null, time: null, shift_minutes: null, ...c })
      return (await post('/api/voice?cmd=1', new Blob([loud(32000)]))).json()
    }
    const sent = tg.sent.length
    const day = (t: number) => new Date(t).toLocaleDateString('en-CA')
    const hm = (t: number) => new Date(t).toTimeString().slice(0, 5)
    try {
      ai.text = 'whatever was said'
      assert.equal((await say({})).say, `Didn't get a command. Try "I'm running 10 late"`)
      assert.deepEqual(await say({ action: 'late', minutes: 10, everyone: true }), { text: 'whatever was said', say: "Tell everyone left today you're 10 min late", call: '/api/late', body: { all: true, minutes: 10 } })
      assert.equal((await say({ action: 'cancel', who: 'rosa' })).call, '/api/appt/cancel') // no chat: cancel still works
      assert.equal((await say({ action: 'late', who: 'Rosa' })).say, 'Rosa has no Telegram chat (added by you)')
      assert.equal((await say({ action: 'cancel', who: 'Zed' })).say, 'No upcoming appointment for Zed')
      assert.equal((await say({ action: 'book', who: 'maria', date: day(slot(48)), time: hm(slot(48)) })).body.option, `slot:${slot(48)}`)
      assert.match((await say({ action: 'book', who: 'maria', date: day(slot(49)), time: hm(slot(49)) })).say, /isn't one of the times Booked offers Maria/)
      assert.equal((await say({ action: 'move', shift_minutes: 60 })).say, `${(await import('./time.ts')).label(slot(2), now)} isn't free`) // Dan's next hour is Sam's

      // "push my next one 15 minutes": an exact free time, not one of the move screen's three.
      const push = await say({ action: 'move', shift_minutes: 15 })
      assert.deepEqual([push.call, push.body], ['/api/appt/propose', { id: 'a1', start: slot(1) + 15 * MIN, any: true }])
      assert.deepEqual(tg.sent.slice(sent).filter(m => m.method === 'sendMessage'), []) // nothing has happened yet
      assert.ok((await (await post(push.call, push.body)).json()).pending)
    } finally {
      ai.chat = ''
    }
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
