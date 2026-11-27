import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { say, guessLang, toLang, LANGS, TEXTS, type Lang, type Msg } from './i18n.ts'
import { cardText } from './plan.ts'
import { fakeTelegram, boot, empty } from './testkit.ts'

// Wed 2026-11-25 10:00 local
const now = new Date(2026, 10, 25, 10, 0).getTime()
const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime()
const near = at(26, 16, 30) // tomorrow 4:30 PM
const far = at(33, 16, 30) // Thu Dec 3: 8 days out, so the date is added

// Every message, each with 4:30 PM in it (busy without `until` has no time).
const msgs = (t: number): Msg[] => [
  { k: 'booked', start: t },
  { k: 'moved', start: t },
  { k: 'already', start: t },
  { k: 'keep', start: t },
  { k: 'busy', until: at(25, 16, 30) },
  { k: 'cancelled', start: t },
  { k: 'ownerCancel', start: t },
  { k: 'ownerMove', start: t },
  { k: 'ask', name: 'Maria', from: t - 60 * 60_000, to: t },
  { k: 'offer', start: t },
  { k: 'late', start: at(25, 16, 20), minutes: 10 },
]
const TIME: Record<Lang, string> = { en: '4:30 PM', ar: '4:30 مساءً', ru: '16:30', es: '16:30', fr: '16h30', pt: '16h30', de: '16:30 Uhr', tr: '16:30', uk: '16:30', hi: 'शाम 4:30' }
const DECEMBER: Record<Lang, string> = { en: 'December', ar: 'ديسمبر', ru: 'декабря', es: 'diciembre', fr: 'décembre', pt: 'dezembro', de: 'Dezember', tr: 'Aralık', uk: 'грудня', hi: 'दिसंबर' }

test('every message exists in every language', () => {
  const keys = Object.keys(TEXTS.en).sort()
  for (const l of LANGS) assert.deepEqual(Object.keys(TEXTS[l]).sort(), keys, l)
})

test('every message × language: filled in, short, the time in the local format', () => {
  for (const l of LANGS) {
    for (const m of [...msgs(near), { k: 'busy' } as Msg]) {
      const s = say(m, now, l)
      const id = `${l} ${m.k}: ${s}`
      assert.doesNotMatch(s, /undefined|NaN|null|\$\{|✓/, id)
      assert.ok(s.length >= 20 && s.length <= 200, id)
      if (m.k !== 'busy' || 'until' in m) assert.ok(s.includes(TIME[l]), id)
      if (l !== 'en') assert.notEqual(s, say(m, now, 'en'), id)
    }
    // 6+ days out the date is added, with the month named in the language.
    for (const m of msgs(far).filter(m => 'start' in m && m.k !== 'late')) assert.ok(say(m, now, l).includes(DECEMBER[l]), `${l} ${m.k}: ${say(m, now, l)}`)
  }
})

test('24-hour languages never show AM/PM; Arabic starts with an Arabic word (right to left in Telegram)', () => {
  for (const l of ['ru', 'uk', 'de', 'fr', 'pt', 'es', 'tr'] as const) for (const m of msgs(near)) assert.doesNotMatch(say(m, now, l), /\b(AM|PM)\b|16:30 (AM|PM)/i)
  for (const m of msgs(near)) assert.match(say(m, now, 'ar'), /^[؀-ۿ]/)
})

test('grammar the templates depend on', () => {
  assert.equal(say({ k: 'booked', start: near }, now, 'ru'), 'Готово, вы записаны на завтра в 16:30. До встречи!')
  assert.match(say({ k: 'ask', name: 'Ira', from: at(27, 16), to: at(28, 10) }, now, 'ru'), /не в пятницу в 16:00, а в субботу в 10:00/)
  assert.match(say({ k: 'ask', name: 'Ira', from: at(31, 16), to: at(31, 17) }, at(27, 10), 'ru'), /не во вторник в 16:00, а в 17:00/)
  assert.match(say({ k: 'late', start: at(25, 16), minutes: 2 }, now, 'ru'), /на 2 минуты/)
  assert.match(say({ k: 'cancelled', start: at(27, 16) }, now, 'es'), /cita del viernes a las 16:00/)
  assert.match(say({ k: 'booked', start: at(28, 16) }, now, 'pt'), /no sábado às 16h/)
  assert.match(say({ k: 'late', start: at(25, 16), minutes: 15 }, now, 'ar'), /15 دقيقة/)
  assert.match(say({ k: 'late', start: at(25, 16), minutes: 5 }, now, 'ar'), /5 دقائق/)
  assert.equal(say({ k: 'booked', start: near }, now), 'Booked you tomorrow at 4:30 PM. See you then!')
  assert.equal(say({ k: 'booked', start: near }, now, 'it'), say({ k: 'booked', start: near }, now, 'en')) // no Italian texts: English
})

test('language: Telegram codes, and the guess when the model is off', () => {
  assert.equal(toLang('pt-br'), 'pt')
  assert.equal(toLang('it'), 'en')
  assert.equal(toLang(undefined), 'en')
  assert.equal(guessLang('ممكن بكرة الساعة ٤؟'), 'ar')
  assert.equal(guessLang('Можно завтра в 4?'), 'ru')
  assert.equal(guessLang('Можна завтра о 4?'), 'ru') // no і/ї/є/ґ: looks Russian...
  assert.equal(guessLang('Можна завтра о 4?', 'uk'), 'uk') // ...unless Telegram says Ukrainian
  assert.equal(guessLang('Чи можна прийти завтра ввечері?'), 'uk')
  assert.equal(guessLang('क्या कल आ सकता हूँ?'), 'hi')
  assert.equal(guessLang('5?', 'ar'), 'ar') // no words: what we knew
  assert.equal(guessLang('mañana a las 3?', 'es'), 'es')
  assert.equal(guessLang('tomorrow at 3?'), 'en')
})

test('card: language tag for non-English replies', () => {
  assert.equal(cardText('ممكن بكرة؟', 'Tomorrow?', 50, 'ar'), 'AR · Tomorrow?')
  assert.equal(cardText('Можно завтра?', 'Tomorrow?', 50, 'ru'), 'RU · "Можно завтра?"')
  assert.equal(cardText('tomorrow?', 'Tomorrow?', 50, 'en'), '"tomorrow?"')
})

test('server: an Arabic customer gets the reply in Arabic, and the chat remembers it', async () => {
  const tg = await fakeTelegram()
  const s = await boot({ ...empty(), biz: { 5: { ownerId: 5, name: 'Shop', hours: { open: 0, close: 24 * 60, days: [0, 1, 2, 3, 4, 5, 6] }, slotMin: 45 } }, customers: { 900: 5 }, devices: { dev: 5 } }, tg.url)
  const waitFor = async (ok: () => boolean, ms = 3000) => {
    for (const end = Date.now() + ms; !ok(); await new Promise(r => setTimeout(r, 50))) if (Date.now() > end) throw new Error('timed out')
  }
  try {
    const db = () => JSON.parse(readFileSync(s.store, 'utf8'))
    tg.message(900, 'السلام عليكم، ممكن موعد؟')
    await waitFor(() => db().reqs.length === 1)
    assert.equal(db().reqs[0].lang, 'ar')
    assert.equal(db().langs[5][900], 'ar')
    const state = await (await s.api('/api/state', { headers: { Authorization: 'Bearer dev' } })).json()
    assert.match(state.requests[0].text, /^AR · /)
    const r = await s.api('/api/act', { method: 'POST', headers: { Authorization: 'Bearer dev' }, body: JSON.stringify({ id: db().reqs[0].id, option: 'busy' }) })
    assert.ok((await r.json()).pending)
    await waitFor(() => tg.sent.some(m => m.chat_id === 900 && m.method === 'sendMessage'), 8000) // after the undo window
    assert.match(tg.sent.find(m => m.chat_id === 900 && m.method === 'sendMessage')!.text!, /^[؀-ۿ]/)
  } finally {
    s.stop()
    tg.close()
  }
})
