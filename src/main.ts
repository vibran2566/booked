import {
  waitForEvenAppBridge,
  OsEventTypeList,
  TextContainerProperty,
  ListContainerProperty,
  ListItemContainerProperty,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { startVoice, voiceEvent, type VoiceUi } from './voice.ts'

// Empty when the Booked server hosts the app; the server's public URL in a packaged build.
// ?api= points the app at another server, e.g. the demo server on :8788.
const API = new URLSearchParams(location.search).get('api') ?? import.meta.env.VITE_API_BASE ?? ''

// The phone screen's links (index.html): a packaged build isn't served by the Booked server, so they need its address.
if (API) document.querySelectorAll<HTMLAnchorElement>('a[href^="/"]').forEach(a => (a.href = API + a.getAttribute('href')))
fetch(`${API}/api/bot`).then(r => r.json()).then(j => { document.querySelector<HTMLAnchorElement>('#bot')!.href = `https://t.me/${j.bot}?start=setup` }).catch(() => {})

type Option = { id: string; label: string }
// text: their words in quotes, or the AI's gist when they don't fit one line; at: their last message.
// due: Busy promised them a reply by this time.
type Request = { id: string; name: string; text: string; at: number; intent: string; options: Option[]; note?: string; old?: boolean; due?: string }
// Whether Booked can message a customer: none = no Telegram chat (added by hand),
// old = no message from them in 24 h, so Telegram won't let Booked write.
type Reach = 'ok' | 'none' | 'old'
// One appointment or blocked time in the schedule; late: it's in the chair or next.
type Appt = { id: string; name: string; when: string; row: string; block: boolean; late: boolean; reach: Reach }
type State = {
  name: string
  now?: { name: string; until: string }
  next?: { name: string; at: string }
  left: number // customers still to come today
  late: { id: string; name: string; reach: Reach } | null // exactly who "Running late" tells
  lateAll: number // customers "tell everyone left today" reaches
  lateSkip: string[] // customers left today Booked can't text
  requests: Request[]
  days: { label: string; appts: Appt[] }[] // the next 7 days
  walkIn?: string // the slot a walk-in would take today
  pending?: { id: string; label: string; sendAt: number; reqId?: string } // held for undo, not sent yet
  notice?: { text: string; at: number; ok?: boolean } // result of the last action that went out; ok false: it didn't
  serverNow: number
  voice?: boolean // the server can write down dictation
  setupNeeded?: boolean // new owner: hours, length and prices aren't set in the dashboard yet
}

const bridge = await waitForEvenAppBridge()
// ?token= lets the simulator use an already-linked device without pairing again.
// The token is kept in both the Even app's storage and the WebView's, since a
// sideloaded dev build may not keep the former between launches.
const stored = () => {
  try {
    return localStorage.getItem('booked_token')
  } catch {
    return null
  }
}
let token = new URLSearchParams(location.search).get('token') || (await bridge.getLocalStorage('booked_token')) || stored() || ''

// The phone screen (index.html): linked glasses show the dashboard right there, signed in by
// the glasses' token (in the #hash, so it never reaches a server log); an iframe, so the glasses
// app keeps running in this page. Not linked yet: the setup screen.
function phonePage() {
  const frame = document.querySelector<HTMLIFrameElement>('#dashframe')
  const main = document.querySelector<HTMLElement>('main')
  if (!frame || !main) return
  const src = token ? `${API}/admin#device=${encodeURIComponent(token)}` : ''
  if (frame.dataset.src !== src) {
    frame.dataset.src = src
    frame.src = src || 'about:blank'
  }
  frame.hidden = !token
  main.hidden = !!token
}
phonePage()

// A request that hangs (the phone lost its connection) gives up, so the app never waits
// forever with every tap ignored. It fails like no connection (a TypeError).
// No AbortSignal on the request: the Even app's WebView failed every request that had one.
async function api<T>(path: string, body?: object): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const giveUp = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new TypeError('timed out')), body instanceof Blob ? 45_000 : 12_000)))
  try {
    const r = await Promise.race([
      fetch(API + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body instanceof Blob ? body : body && JSON.stringify(body), // a Blob: dictation audio
      }),
      giveUp,
    ])
    if (r.status === 401) throw new Error('unlinked')
    if (!r.ok) throw new Error(`Server ${r.status}`)
    return await r.json()
  } finally {
    clearTimeout(timer)
  }
}

// ---------- Layout: everything sits in the top of the view, the rest stays clear ----------

const W = 576
const ROW = 42
const text = (id: number, name: string, y: number, h: number, content: string, capture = 0) =>
  new TextContainerProperty({
    xPosition: 0, yPosition: y, width: W, height: h, containerID: id, containerName: name,
    content, isEventCapture: capture, borderWidth: 0, paddingLength: 4,
  })
const list = (id: number, name: string, y: number, rows: number, items: string[]) =>
  new ListContainerProperty({
    xPosition: 0, yPosition: y, width: W, height: rows * ROW, containerID: id, containerName: name, isEventCapture: 1,
    itemContainer: new ListItemContainerProperty({ itemCount: items.length, itemName: items, itemWidth: W, isItemSelectBorderEn: 1 }),
  })

type Screen = 'home' | 'setup' | 'menu' | 'request' | 'more' | 'late' | 'days' | 'day' | 'appt' | 'move' | 'pair' | 'voice'
let screen: Screen | null = null
let state: State | null = null
let skew = 0 // server clock minus ours, for the undo countdown
let open: Request | null = null
let day = 0 // the schedule day open
let dayAppts: Appt[] = [] // as shown when the day opened; later polls don't redraw it
let appt: Appt | null = null // the appointment open in the schedule
let lateTo = '' // the appointment id the late screen tells, or 'all' for everyone left today
let rows: Option[] = [] // the list rows on screen; clicks arrive as a row index
let statusShown = ''
let toast = ''
let toastUntil = 0
let lastNotice = -1
let busy = 0 // when the action under way started (0: none); taps wait for it
let fails = 0 // polls in a row that failed
let auto = false // an answer is on its way: open the next card once its result showed, unless the owner taps first
let sentAt = 0 // server time the last held action went out
let guardUntil = 0 // a card that opened by itself ignores taps until then

const noText = (r: Reach) => (r === 'none' ? 'No Telegram chat (added by you)' : 'No message from them in 24 h: text them yourself')
// One line of the view: longer text would wrap and push the line below it out of sight.
const fit = (s: string, n = 52) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…')

// Plain words for a failed call to the server.
function plain(err: unknown, what = 'sent'): string {
  if ((err as Error).message === 'unlinked') return 'Glasses unlinked, pair again'
  if (err instanceof TypeError) return `No connection, not ${what}` // fetch's network failure
  return `Not ${what}, try again`
}

async function show(next: Screen, page: { textObject?: TextContainerProperty[]; listObject?: ListContainerProperty[] }) {
  const containerTotalNum = (page.textObject?.length ?? 0) + (page.listObject?.length ?? 0)
  if (screen === null) await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum, ...page }))
  else await bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum, ...page }))
  screen = next
}

function flash(message: string, ms = 4000) {
  toast = message
  toastUntil = Date.now() + ms
}

async function refresh() {
  state = await api<State>('/api/state')
  fails = 0
  skew = state.serverNow - Date.now()
  // A held action just went out (or failed): say so once. Results from before the
  // app opened (lastNotice still -1) are not news.
  const at = state.notice?.at ?? 0
  if (lastNotice >= 0 && at > lastNotice) {
    // A failure stays up longer and doesn't open the next card on top of it.
    const failed = state.notice!.ok === false
    flash(state.notice!.text, failed ? 6000 : 3500)
    if (failed) auto = false
  }
  lastNotice = Math.max(lastNotice, at)
  if (state.pending) sentAt = state.pending.sendAt
}

// ---------- Navigation ----------
// Home: one or two quiet lines. A tap opens the oldest request (the menu when none
// wait; undo while the countdown says "Tap to undo"). A long press opens the menu.
// Double-tap always goes back to a fixed parent:
//   home -> exit · menu -> home · card -> home · more times -> card · days -> menu · day -> days
//   appt -> day · move/late -> appt (late from the menu -> menu) · voice -> its card or home
// Every card ends with Busy, Remind me in 15 min, Clear (server/plan.ts card()).

function status(s: State): string {
  return fails >= 2 ? `${fit(line(s), 42)} · offline` : fit(line(s))
}

function line(s: State): string {
  if (s.pending) {
    const secs = Math.ceil((s.pending.sendAt - (Date.now() + skew)) / 1000)
    return secs > 0 ? `${fit(s.pending.label, 45)} in ${secs}s` : `${fit(s.pending.label, 48)}...` // the countdown stays in sight
  }
  if (Date.now() < toastUntil) return toast
  const left = s.left ? ` · ${s.left} left today` : ''
  if (s.now) return `${s.now.name} until ${s.now.until}${left}`
  return s.next ? `Next: ${s.next.name} · ${s.next.at}${left}` : 'Nothing booked next'
}

// Undo is offered only while the countdown runs; at 0 the action is on its way.
const undoable = (s: State) => !!s.pending && s.pending.sendAt > Date.now() + skew
// Just sent (or sending): a tap meant as undo came too late, and must not answer the next card.
const justSent = (s: State) => (!!s.pending && !undoable(s)) || Date.now() + skew < sentAt + 3000

// The second line says what a tap does right now, and only when it matters.
let frame = 0 // the "> N waiting" prompt steps back and forth once a second, like a terminal
function homeText(s: State): string {
  const n = s.requests.length
  const owed = s.requests[0]?.due ? s.requests[0] : undefined
  const hint = undoable(s)
    ? 'Tap to undo'
    : s.pending
      ? 'Sending…'
      : auto && n // the result shows, then the next card opens by itself
        ? 'Loading next...'
        : owed
      ? `Owe ${owed.name} a reply by ${owed.due} · tap to answer`
      : n
        ? `${frame % 2 ? ' > ' : '>  '}${n} waiting · tap to answer · hold for menu` // same characters each frame: only the > moves
        : 'Hold for menu'
  return `${status(s)}\n${fit(hint)}`
}

// A new owner: nothing else shows until the hours are saved in the dashboard; the bot in
// Telegram walks them through it. The main loop re-checks every few seconds (a tap does too).
const SETUP = 'Follow the instructions in Telegram/dashboard'

async function renderHome() {
  if (!state) return
  if (state.setupNeeded) {
    if (screen !== 'setup') await show('setup', { textObject: [text(1, 'setup', 0, 72, SETUP, 1)] })
    return
  }
  const content = homeText(state)
  if (screen !== 'home') await show('home', { textObject: [text(1, 'status', 0, 72, content, 1)] })
  else if (content !== statusShown) await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'status', content }))
  statusShown = content
}

// The menu: a long press on home, or a tap when no request waits.
async function openMenu() {
  if (!state) return
  const late = state.late?.reach === 'ok' ? state.late : null // Booked can't text them: no row (Tell all names whom it skipped)
  rows = [
    { id: 'schedule', label: 'Schedule' },
    ...(late ? [{ id: 'late', label: `Tell ${late.name} I'm running late` }] : []),
    ...(state.lateAll > 1 ? [{ id: 'lateAll', label: `Tell all ${state.lateAll} today I'm running late` }] : []),
    ...(state.voice ? [{ id: 'command', label: 'Voice command' }] : []), // voice
  ]
  await show('menu', { textObject: [text(1, 'menu-status', 0, 40, fails >= 2 ? 'Menu · offline' : 'Menu')], listObject: [list(2, 'menu', 40, rows.length, rows.map(o => o.label))] })
}

// ---------- Request card ----------
// Up to two answers (times, cancel, prices...), then Busy, Remind me, Clear: the
// server's card() keeps it to at most 5 rows. The list is sized to fit every row,
// so it never scrolls (scrolling is slow on the glasses).

const age = (at: number) => {
  const m = Math.floor((Date.now() + skew - at) / 60_000)
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

// voice: reply by voice and spoken commands (src/voice.ts); its screens show through here and return to the card or home.
const voiceUi: VoiceUi = {
  bridge,
  api,
  page: (head, items) =>
    show('voice', items
      ? { textObject: [text(1, 'voice', 0, 288 - items.length * ROW, head)], listObject: [list(2, 'voice-rows', 288 - items.length * ROW, items.length, items)] }
      : { textObject: [text(1, 'voice', 0, 96, head, 1)] }),
  back: async reqId => {
    const r = state?.requests.find(x => x.id === reqId)
    if (r) await openRequest(r)
    else await renderHome()
  },
  sent: async toast => {
    open = null
    if (toast) flash(toast)
    await refresh().catch(() => {})
    await renderHome()
  },
}

async function openRequest(r: Request) {
  open = r
  rows = r.options
  // The server sized r.text so "Maria · 6m: <text>" fits one line.
  const line = `${r.name} · ${age(r.at)}: ${r.text}`
  // The second line: the note ("Has Today 12:00 PM") and the voice hint, when both fit
  // one line; 5 rows still fit below it (74 + 5 * 42 <= 288). Too old to reply: no voice.
  const hint = state?.voice && !r.old ? 'Hold to answer by voice' : ''
  const both = [r.note, hint].filter(Boolean).join(' · ')
  const second = both.length <= 56 ? both : r.note
  const head = second ? 74 : 40
  await show('request', {
    textObject: [text(1, 'msg', 0, head, second ? `${line}\n${second}` : line)],
    listObject: [list(2, 'options', head, rows.length, rows.map(o => o.label))],
  })
}

// More times: other free times for the open card, farther out; picking one is like a card row.
async function openMore(r: Request) {
  const { times } = await api<{ times: Option[] }>(`/api/more?id=${r.id}`)
  rows = times.length ? times : [{ id: 'back', label: 'No other free times · tap to go back' }]
  await show('more', {
    textObject: [text(1, 'title', 0, 40, fit(`More times for ${r.name}:`))],
    listObject: [list(2, 'more', 40, rows.length, rows.map(o => o.label))],
  })
}

const LATE = [5, 10, 15]
// id: the appointment to tell (the server's pick, or one opened in the schedule), or 'all'.
async function openLate(id: string, who: string) {
  lateTo = id
  rows = LATE.map(m => ({ id: String(m), label: `${m} min late` }))
  await show('late', {
    textObject: [text(1, 'late', 0, 40, fit(`Tell ${who} you're running late:`))],
    listObject: [list(2, 'late-options', 40, rows.length, rows.map(o => o.label))],
  })
}

// ---------- Schedule: days -> a day's appointments -> what to do with one ----------
// The day lists can be longer than the view; they scroll, which is fine for browsing.

async function openDays() {
  rows = state!.days.map((d, i) => ({ id: String(i), label: d.label }))
  await show('days', {
    textObject: [text(1, 'title', 0, 40, 'Schedule · next 7 days')],
    listObject: [list(2, 'days', 40, 5, rows.map(o => o.label))],
  })
}

async function openDay(i: number) {
  day = i
  const d = state!.days[i]
  dayAppts = d.appts
  rows = d.appts.map(a => ({ id: a.id, label: a.row }))
  if (i === 0 && state!.walkIn) rows.push({ id: 'walkin', label: `Add walk-in at ${state!.walkIn}` })
  if (!rows.length) rows = [{ id: 'back', label: 'Nothing booked · tap to go back' }]
  await show('day', {
    textObject: [text(1, 'title', 0, 40, d.label)],
    listObject: [list(2, 'day', 40, Math.min(rows.length, 5), rows.map(o => o.label))],
  })
}

async function openAppt(a: Appt) {
  appt = a
  // Said up front when Booked can't message them, instead of failing after the 5 s hold.
  const note = !a.block && a.reach !== 'ok' ? noText(a.reach) : ''
  rows = a.block
    ? [{ id: 'cancel', label: 'Remove blocked time' }]
    : note
      ? [{ id: 'cancel', label: 'Remove (send nothing)' }]
      : [{ id: 'move', label: 'Ask to move…' }, { id: 'cancel', label: 'Cancel and tell them' }, ...(a.late ? [{ id: 'late', label: "Tell them I'm running late" }] : [])]
  const head = note ? 74 : 40
  await show('appt', {
    textObject: [text(1, 'title', 0, head, note ? `${fit(`${a.name} · ${a.when}`)}\n${note}` : fit(`${a.name} · ${a.when}`))],
    listObject: [list(2, 'appt', head, rows.length, rows.map(o => o.label))],
  })
}

async function openMove(a: Appt) {
  const { slots } = await api<{ slots: { start: number; label: string }[] }>(`/api/appt/slots?id=${a.id}`)
  rows = slots.length ? slots.map(t => ({ id: String(t.start), label: t.label })) : [{ id: 'back', label: 'No free times nearby · tap to go back' }]
  await show('move', {
    textObject: [text(1, 'title', 0, 40, fit(`Ask ${a.name} to move to:`))],
    listObject: [list(2, 'move', 40, rows.length, rows.map(o => o.label))],
  })
}

// ---------- Pairing ----------

async function pair() {
  const r = await fetch(`${API}/api/pair`, { method: 'POST' })
  if (!r.ok) {
    // 429: too many codes waiting on the server. The main loop calls pair() again.
    await show('pair', { textObject: [text(1, 'pair', 0, 96, 'Booked: pairing is busy, retrying in a minute...', 1)] })
    return new Promise(done => setTimeout(done, 60_000))
  }
  const { pairId, code, bot } = await r.json()
  await show('pair', { textObject: [text(1, 'pair', 0, 96, `Link Booked: send ${code}\nto @${bot} on Telegram`, 1)] })
  for (;;) {
    await new Promise(r => setTimeout(r, 2000))
    const res = await fetch(`${API}/api/pair?id=${pairId}`).catch(() => null) // a network blip keeps the code
    if (res?.status === 404 || res?.status === 410) return // expired: the main loop gets a fresh code
    const p = res?.ok ? await res.json() : {}
    if (p.token) {
      token = p.token
      phonePage()
      await bridge.setLocalStorage('booked_token', token)
      try {
        localStorage.setItem('booked_token', token)
      } catch {
        // storage blocked: the app pairs again next launch
      }
      return
    }
  }
}

// ---------- Input ----------

// Taps arrive without eventType (protobuf drops the zero value), so a present envelope with no type is a click.
const typeOf = (e?: { eventType?: OsEventTypeList }) => (e ? (e.eventType ?? OsEventTypeList.CLICK_EVENT) : null)

async function onEvent(e: EvenHubEvent) {
  if (screen === 'voice') return void (await voiceEvent(e)) // voice: mic audio, taps and double-taps while replying by voice
  const types = [typeOf(e.sysEvent), typeOf(e.textEvent), typeOf(e.listEvent)]
  if (busy) return
  const { CLICK_EVENT, DOUBLE_CLICK_EVENT, SCROLL_TOP_EVENT, SCROLL_BOTTOM_EVENT, LONG_PRESS_EVENT } = OsEventTypeList
  const tapped = types.includes(CLICK_EVENT) || types.includes(DOUBLE_CLICK_EVENT)
  // Home around a send: a tap or a panicked double-tap undoes while it can, and is
  // dropped once the action went out, so it neither exits nor answers the next card.
  if (screen === 'home' && state && tapped && (undoable(state) || justSent(state))) {
    if (!undoable(state)) {
      flash('Already sent, too late to undo')
      return void (await renderHome())
    }
    busy = Date.now()
    const was = state.pending!
    try {
      flash((await api<{ toast: string }>('/api/undo', { id: was.id })).toast)
      await refresh()
      auto = false
      // Undone: back to that card, to pick the right answer.
      const r = state.requests.find(q => q.id === was.reqId)
      if (r && !state.pending) return void (await openRequest(r))
    } catch (err) {
      flash(plain(err, 'undone'))
    } finally {
      busy = 0
    }
    return void (await renderHome())
  }
  // A card that just opened by itself: a tap meant for home must not answer it.
  if (screen === 'request' && Date.now() < guardUntil && types.includes(CLICK_EVENT)) return
  if (types.some(t => t !== null && [CLICK_EVENT, DOUBLE_CLICK_EVENT, SCROLL_TOP_EVENT, SCROLL_BOTTOM_EVENT, LONG_PRESS_EVENT].includes(t))) auto = false // the owner took over
  // Long press: the menu on home; on a card, voice: press and hold to talk, let go to finish.
  if (types.includes(LONG_PRESS_EVENT)) {
    if (screen === 'home') return void (await openMenu())
    if (state?.voice && screen === 'request' && open) return void (await startVoice(voiceUi, open, true))
  }

  if (types.includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) {
    // Back to the fixed parent (see Navigation above); from home, exit.
    if (screen === 'home' || screen === 'pair' || screen === 'setup') await bridge.shutDownPageContainer(1)
    else if (screen === 'days') await openMenu()
    else if (screen === 'more' && open) await openRequest(open)
    else if (screen === 'menu') await renderHome()
    else if (screen === 'day') await openDays()
    else if (screen === 'appt') await openDay(day)
    else if ((screen === 'move' || screen === 'late') && appt) await openAppt(appt)
    else if (screen === 'late') await openMenu()
    else await renderHome()
    return
  }
  // Setup: a tap checks whether the dashboard settings are saved yet.
  if (screen === 'setup') {
    if (types.includes(CLICK_EVENT)) await refresh().then(renderHome).catch(() => {})
    return
  }
  // Home is a text view (undo is handled above): a tap opens the oldest request, else the menu.
  if (screen === 'home' && types.includes(OsEventTypeList.CLICK_EVENT)) {
    busy = Date.now()
    try {
      if (state?.requests[0]) await openRequest(state.requests[0])
      else await openMenu()
    } finally {
      busy = 0
    }
    return
  }
  if (typeOf(e.listEvent) !== OsEventTypeList.CLICK_EVENT) return
  // The host sends only the row index (no name), and drops it when it is 0.
  const opt = rows[e.listEvent?.currentSelectItemIndex ?? 0]
  if (!opt) return

  busy = Date.now()
  try {
    if (screen === 'menu') {
      if (opt.id === 'schedule') return void (await openDays())
      if (opt.id === 'command') return void (await startVoice(voiceUi, null)) // voice
      appt = null // the late screen's double-tap goes back to the menu, not to an appointment
      const late = state?.late
      if (opt.id === 'late' && late) return void (await openLate(late.id, late.name))
      // The ones Booked can't text are named here, once, so the owner knows to text them.
      const skip = state?.lateSkip ?? []
      const not = skip.length === 1 ? ` (not ${skip[0]})` : skip.length ? ` (${skip.length} can't be texted)` : ''
      if (opt.id === 'lateAll') return void (await openLate('all', `all ${state?.lateAll}${not}`))
    } else if ((screen === 'request' || screen === 'more') && open) {
      if (opt.id === 'more') return void (await openMore(open))
      if (opt.id === 'back') return void (await openRequest(open))
      // Held for 5 s on the server; home shows the countdown, and a tap undoes it.
      // Then the next card opens by itself (see the ticker below).
      const was = open.id
      const r = await api<{ toast?: string; pending?: object }>('/api/act', { id: was, option: opt.id })
      open = null
      auto = !!r.pending
      if (r.toast) flash(r.toast)
    } else if (screen === 'late') {
      const minutes = Number(opt.id)
      const r = await api<{ toast?: string }>(lateTo === 'all' ? '/api/late' : '/api/appt/late', lateTo === 'all' ? { all: true, minutes } : { id: lateTo, minutes })
      if (r.toast) flash(r.toast)
    } else if (screen === 'days') {
      return void (await openDay(Number(opt.id)))
    } else if (screen === 'day') {
      const a = dayAppts.find(a => a.id === opt.id)
      if (a) return void (await openAppt(a))
      if (opt.id === 'back') return void (await openDays())
      const r = await api<{ toast?: string }>('/api/walkin', {})
      if (r.toast) flash(r.toast)
    } else if ((screen === 'appt' || screen === 'move') && appt) {
      if (opt.id === 'move') return void (await openMove(appt))
      if (opt.id === 'late') return void (await openLate(appt.id, appt.name))
      if (opt.id === 'back') return void (await openAppt(appt))
      // Cancel, or a time picked on the move screen: held 5 s like everything else.
      const r =
        screen === 'appt'
          ? await api<{ toast?: string }>('/api/appt/cancel', { id: appt.id })
          : await api<{ toast?: string }>('/api/appt/propose', { id: appt.id, start: Number(opt.id) })
      if (r.toast) flash(r.toast)
    }
    await refresh()
  } catch (err) {
    open = null
    auto = false // the state may be stale: don't reopen the card just answered
    flash(plain(err))
  } finally {
    busy = 0
  }
  await renderHome()
}

bridge.onEvenHubEvent(e => void onEvent(e))

// The undo countdown ticks every second while something is held. Once the answer went
// out and its result showed, the next waiting card opens, unless the owner tapped meanwhile.
setInterval(async () => {
  // Never stuck: an action still running after 20 s (a hung page update) is given up.
  if (busy && Date.now() - busy > 20_000) {
    busy = 0
    open = null
    flash('Something got stuck, try again')
    return void renderHome().catch(() => {})
  }
  if (screen !== 'home' || !state || busy) return
  if (auto && !state.pending && Date.now() > toastUntil) {
    auto = false
    if (!state.requests[0]) return
    busy = Date.now()
    guardUntil = Date.now() + 1000
    await openRequest(state.requests[0]).finally(() => (busy = 0))
  } else if (state.pending) void renderHome()
  else if (state.requests.length) {
    frame++
    void renderHome()
  }
}, 1000)

// ---------- Main loop ----------

for (;;) {
  try {
    if (!token) await pair()
    await refresh()
    if (!busy) {
      if (screen === 'home' || screen === 'pair' || screen === 'setup' || screen === null) await renderHome()
      else if (screen === 'request') {
        // A follow-up message changed the open request: redraw it with the new times.
        // Answered elsewhere (dashboard, phone): back home instead of a stale card.
        const shown = open as Request | null // set by event handlers; TS can't see that here
        const now = shown && state!.requests.find(r => r.id === shown.id)
        if (shown && !now) await renderHome()
        else if (shown && now && (now.text !== shown.text || now.note !== shown.note || now.options.length !== shown.options.length)) await openRequest(now)
      }
    }
  } catch (err) {
    if ((err as Error).message === 'unlinked') {
      token = ''
      phonePage()
    }
    else if (++fails >= 2 && screen === 'home') await renderHome() // shows "· offline"
    else if (screen === null) await show('home', { textObject: [text(1, 'status', 0, 96, 'Booked: server unreachable, retrying...', 1)] })
  }
  await new Promise(r => setTimeout(r, 3000))
}
