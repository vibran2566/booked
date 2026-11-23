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

// Empty in dev (Vite proxies /api to the server); the server's public URL in a packaged build.
// ?api= points the app at another server, e.g. the demo server on :8788.
const API = new URLSearchParams(location.search).get('api') ?? import.meta.env.VITE_API_BASE ?? ''

type Option = { id: string; label: string }
type Request = { id: string; name: string; text: string; intent: string; options: Option[] }
type State = {
  name: string
  now?: { name: string; until: string }
  next?: { name: string; at: string }
  requests: Request[]
}

const bridge = await waitForEvenAppBridge()
// ?token= lets the simulator use an already-linked device without pairing again.
// The token is kept in both the Even app's storage and the WebView's, since a
// sideloaded dev build may not keep the former between launches.
const stored = () => { try { return localStorage.getItem('booked_token') } catch { return null } }
let token = new URLSearchParams(location.search).get('token') || (await bridge.getLocalStorage('booked_token')) || stored() || ''

async function api<T>(path: string, body?: object): Promise<T> {
  const r = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  if (r.status === 401) throw new Error('unlinked')
  if (!r.ok) throw new Error(`Server ${r.status}`)
  return r.json()
}

// ---------- Layout: everything sits in the top strip, the rest of the view stays clear ----------

const W = 576
const text = (id: number, name: string, y: number, h: number, content: string, capture = 0) =>
  new TextContainerProperty({
    xPosition: 0, yPosition: y, width: W, height: h, containerID: id, containerName: name,
    content, isEventCapture: capture, borderWidth: 0, paddingLength: 4,
  })
const list = (id: number, name: string, y: number, h: number, items: string[]) =>
  new ListContainerProperty({
    xPosition: 0, yPosition: y, width: W, height: h, containerID: id, containerName: name, isEventCapture: 1,
    itemContainer: new ListItemContainerProperty({ itemCount: items.length, itemName: items, itemWidth: W, isItemSelectBorderEn: 1 }),
  })

type Screen = 'home' | 'request' | 'late' | 'pair'
let screen: Screen | null = null
let homeText = ''
let state: State | null = null
let open: Request | null = null
let toast = ''
let toastUntil = 0
let busy = false

async function show(next: Screen, page: { textObject?: TextContainerProperty[]; listObject?: ListContainerProperty[] }) {
  const containerTotalNum = (page.textObject?.length ?? 0) + (page.listObject?.length ?? 0)
  if (screen === null) await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum, ...page }))
  else await bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum, ...page }))
  screen = next
}

function homeContent(s: State): string {
  const n = s.requests.length
  const reqs = n ? `> ${n} new request${n > 1 ? 's' : ''} · tap` : 'No new requests'
  if (Date.now() < toastUntil) return `${toast}\n${reqs}`
  // With a client: one short line, nothing else in view.
  if (s.now) return `${n ? `${n} new · ` : ''}${s.now.name} until ${s.now.until}`
  const next = s.next ? `Next: ${s.next.name} · ${s.next.at}` : 'Nothing booked next'
  return `${next}\n${reqs}`
}

async function renderHome() {
  if (!state) return
  const content = homeContent(state)
  if (screen !== 'home') {
    await show('home', { textObject: [text(1, 'home', 0, 96, content, 1)] })
  } else if (content !== homeText) {
    await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'home', content }))
  }
  homeText = content
}

// The list is sized to fit every row, so it never scrolls (scrolling is slow on
// the glasses): up to three times (or a cancel), then "Busy". Double-tap goes back;
// messages with nothing to book also get "Skip".
let rows: Option[] = []
async function openRequest(r: Request) {
  open = r
  const actions = r.options.filter(o => o.id !== 'busy' && o.id !== 'skip')
  rows = actions.length ? [...actions, ...r.options.filter(o => o.id === 'busy')] : r.options
  const msg = `${r.name}: "${r.text}"`
  await show('request', {
    textObject: [text(1, 'msg', 0, 40, msg.length > 58 ? msg.slice(0, 55) + '..."' : msg)],
    listObject: [list(2, 'options', 40, rows.length * 42, rows.map(o => o.label))],
  })
}

async function choose(opt: Option) {
  if (!open) return
  await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'msg', content: `${opt.label}...` }))
  flash((await api<{ toast: string }>('/api/act', { id: open.id, option: opt.id })).toast)
}

const LATE = [5, 10, 15]
async function openLate() {
  await show('late', {
    textObject: [text(1, 'late', 0, 40, `Tell ${state?.next?.name ?? 'your next client'} you're running late:`)],
    listObject: [list(2, 'late-options', 40, LATE.length * 42, LATE.map(m => `${m} min late`))], // double-tap goes back
  })
}

function flash(message: string) {
  toast = message
  toastUntil = Date.now() + 4000
}

// ---------- Pairing ----------

async function pair() {
  const { pairId, code, bot } = await (await fetch(`${API}/api/pair`, { method: 'POST' })).json()
  await show('pair', { textObject: [text(1, 'pair', 0, 96, `Link Booked: send ${code}\nto @${bot} on Telegram`, 1)] })
  for (;;) {
    await new Promise(r => setTimeout(r, 2000))
    const p = await (await fetch(`${API}/api/pair?id=${pairId}`)).json()
    if (p.token) {
      token = p.token
      await bridge.setLocalStorage('booked_token', token)
      try { localStorage.setItem('booked_token', token) } catch { /* storage blocked: pair again next launch */ }
      return
    }
  }
}

// ---------- Input ----------

// Taps arrive without eventType (protobuf drops the zero value), so a present envelope with no type is a click.
const typeOf = (e?: { eventType?: OsEventTypeList }) => (e ? (e.eventType ?? OsEventTypeList.CLICK_EVENT) : null)

async function onEvent(e: EvenHubEvent) {
  const sys = typeOf(e.sysEvent)
  const txt = typeOf(e.textEvent)
  const lst = typeOf(e.listEvent)
  const is = (t: OsEventTypeList) => sys === t || txt === t || lst === t
  if (busy) return

  if (is(OsEventTypeList.DOUBLE_CLICK_EVENT)) {
    if (screen === 'home' || screen === 'pair') await bridge.shutDownPageContainer(1)
    else await renderHome()
    return
  }

  if (screen === 'home') {
    if (is(OsEventTypeList.LONG_PRESS_EVENT)) return openLate()
    if (is(OsEventTypeList.CLICK_EVENT) && state?.requests[0]) return openRequest(state.requests[0])
    return
  }

  if (lst !== OsEventTypeList.CLICK_EVENT) return
  // The host sends only the row index (no name), and drops it when it is 0.
  const picked = e.listEvent?.currentSelectItemIndex ?? 0
  busy = true
  try {
    if (screen === 'request' && open) {
      const opt = rows[picked]
      if (!opt) return
      await choose(opt)
    } else if (screen === 'late') {
      const minutes = LATE[picked]
      if (minutes) flash((await api<{ toast: string }>('/api/late', { minutes })).toast)
    }
    state = await api<State>('/api/state')
  } catch (err) {
    flash(`Couldn't send: ${(err as Error).message}`)
  } finally {
    busy = false
    open = null
    await renderHome()
  }
}

bridge.onEvenHubEvent(e => void onEvent(e))

// ---------- Main loop ----------

for (;;) {
  try {
    if (!token) await pair()
    state = await api<State>('/api/state')
    if (screen === 'home' || screen === 'pair' || screen === null) await renderHome()
    else if (screen === 'request' && !busy) {
      // A follow-up message changed the open request: redraw it with the new times.
      const shown = open as Request | null // set by event handlers; TS can't see that here
      const now = shown && state.requests.find(r => r.id === shown.id)
      if (shown && now && (now.text !== shown.text || now.options.length !== shown.options.length)) await openRequest(now)
    }
  } catch (err) {
    if ((err as Error).message === 'unlinked') token = ''
    else if (screen === null) await show('home', { textObject: [text(1, 'home', 0, 96, 'Booked: server unreachable, retrying…', 1)] })
  }
  await new Promise(r => setTimeout(r, 3000))
}
