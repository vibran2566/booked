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

// Empty when the Booked server hosts the app; the server's public URL in a packaged build.
// ?api= points the app at another server, e.g. the demo server on :8788.
const API = new URLSearchParams(location.search).get('api') ?? import.meta.env.VITE_API_BASE ?? ''

type Option = { id: string; label: string }
type Request = { id: string; name: string; text: string; intent: string; options: Option[]; note?: string }
type State = {
  name: string
  now?: { name: string; until: string }
  next?: { name: string; at: string }
  requests: Request[]
  schedule: string[]
  pending?: { id: string; label: string; sendAt: number } // held for undo, not sent yet
  notice?: { text: string; at: number } // result of the last action that went out
  serverNow: number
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

type Screen = 'home' | 'request' | 'late' | 'schedule' | 'pair'
let screen: Screen | null = null
let state: State | null = null
let skew = 0 // server clock minus ours, for the undo countdown
let open: Request | null = null
let rows: Option[] = [] // the list rows on screen; clicks arrive as a row index
let statusShown = ''
let rowsShown = ''
let toast = ''
let toastUntil = 0
let lastNotice = -1
let busy = false

async function show(next: Screen, page: { textObject?: TextContainerProperty[]; listObject?: ListContainerProperty[] }) {
  const containerTotalNum = (page.textObject?.length ?? 0) + (page.listObject?.length ?? 0)
  if (screen === null) await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum, ...page }))
  else await bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum, ...page }))
  screen = next
  if (next !== 'home') rowsShown = ''
}

function flash(message: string) {
  toast = message
  toastUntil = Date.now() + 4000
}

async function refresh() {
  state = await api<State>('/api/state')
  skew = state.serverNow - Date.now()
  // A held action just went out (or failed): say so once. Results from before the
  // app opened (lastNotice still -1) are not news.
  const at = state.notice?.at ?? 0
  if (lastNotice >= 0 && at > lastNotice) flash(state.notice!.text)
  lastNotice = Math.max(lastNotice, at)
}

// ---------- Home: one status line and a few buttons ----------

function status(s: State): string {
  if (s.pending) {
    const secs = Math.ceil((s.pending.sendAt - (Date.now() + skew)) / 1000)
    return secs > 0 ? `${s.pending.label} in ${secs}s` : `${s.pending.label}...`
  }
  if (Date.now() < toastUntil) return toast
  if (s.now) return `${s.now.name} until ${s.now.until}`
  return s.next ? `Next: ${s.next.name} · ${s.next.at}` : 'Nothing booked next'
}

function homeRows(s: State): Option[] {
  const n = s.requests.length
  return [
    ...(s.pending ? [{ id: 'undo', label: 'Undo' }] : []),
    ...(n ? [{ id: 'requests', label: `> ${n} new request${n > 1 ? 's' : ''}` }] : []),
    { id: 'schedule', label: 'Schedule' },
    ...(s.next || s.now ? [{ id: 'late', label: 'Running late' }] : []),
  ]
}

async function renderHome() {
  if (!state) return
  const line = status(state)
  const r = homeRows(state)
  const key = r.map(o => o.label).join('|')
  if (screen !== 'home' || key !== rowsShown) {
    rows = r
    await show('home', { textObject: [text(1, 'status', 0, 40, line)], listObject: [list(2, 'home', 40, r.length, r.map(o => o.label))] })
    rowsShown = key
  } else if (line !== statusShown) {
    await bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'status', content: line }))
  }
  statusShown = line
}

// ---------- Request card ----------
// The asked time if the owner can still take it, up to three times (or a cancel /
// already booked / keep), then "Busy": at most 5 rows. The list is sized to fit
// every row, so it never scrolls (scrolling is slow on the glasses).

async function openRequest(r: Request) {
  open = r
  const actions = r.options.filter(o => o.id !== 'busy' && o.id !== 'skip')
  rows = actions.length ? [...actions, ...r.options.filter(o => o.id === 'busy')] : r.options
  const msg = `${r.name}: "${r.text}"`
  const line = msg.length > 58 ? msg.slice(0, 55) + '..."' : msg
  // A note ("Tmrw 2:00 PM is taken") takes a second line; 5 rows still fit below it (74 + 5 * 42 <= 288).
  const head = r.note ? 74 : 40
  await show('request', {
    textObject: [text(1, 'msg', 0, head, r.note ? `${line}\n${r.note}` : line)],
    listObject: [list(2, 'options', head, rows.length, rows.map(o => o.label))],
  })
}

const LATE = [5, 10, 15]
async function openLate() {
  rows = LATE.map(m => ({ id: String(m), label: `${m} min late` }))
  const who = state?.now?.name ?? state?.next?.name ?? 'your next client'
  await show('late', {
    textObject: [text(1, 'late', 0, 40, `Tell ${who} you're running late:`)],
    listObject: [list(2, 'late-options', 40, rows.length, rows.map(o => o.label))],
  })
}

// The schedule can be longer than the view; that list scrolls, which is fine for reading.
async function openSchedule() {
  const items = state?.schedule.length ? state.schedule : ['Nothing booked']
  rows = items.map(label => ({ id: 'back', label }))
  await show('schedule', {
    textObject: [text(1, 'sched', 0, 40, `Schedule · ${state?.schedule.length ?? 0} booked · tap to close`)],
    listObject: [list(2, 'sched-list', 40, Math.min(items.length, 5), items)],
  })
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
  const types = [typeOf(e.sysEvent), typeOf(e.textEvent), typeOf(e.listEvent)]
  if (busy) return

  if (types.includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) {
    if (screen === 'home' || screen === 'pair') await bridge.shutDownPageContainer(1)
    else await renderHome()
    return
  }
  if (typeOf(e.listEvent) !== OsEventTypeList.CLICK_EVENT) return
  // The host sends only the row index (no name), and drops it when it is 0.
  const opt = rows[e.listEvent?.currentSelectItemIndex ?? 0]
  if (!opt) return

  busy = true
  try {
    if (screen === 'home') {
      if (opt.id === 'requests' && state?.requests[0]) return void (await openRequest(state.requests[0]))
      if (opt.id === 'schedule') return void (await openSchedule())
      if (opt.id === 'late') return void (await openLate())
      if (opt.id === 'undo' && state?.pending) flash((await api<{ toast: string }>('/api/undo', { id: state.pending.id })).toast)
    } else if (screen === 'request' && open) {
      // Held for 5 s on the server; home shows the countdown and an Undo button.
      const r = await api<{ toast?: string }>('/api/act', { id: open.id, option: opt.id })
      open = null
      if (r.toast) flash(r.toast)
    } else if (screen === 'late') {
      const r = await api<{ toast?: string }>('/api/late', { minutes: Number(opt.id) })
      if (r.toast) flash(r.toast)
    }
    await refresh()
  } catch (err) {
    open = null
    flash(`Couldn't send: ${(err as Error).message}`)
  } finally {
    busy = false
  }
  await renderHome()
}

bridge.onEvenHubEvent(e => void onEvent(e))

// The undo countdown ticks every second while something is held.
setInterval(() => {
  if (screen === 'home' && state?.pending && !busy) void renderHome()
}, 1000)

// ---------- Main loop ----------

for (;;) {
  try {
    if (!token) await pair()
    await refresh()
    if (!busy) {
      if (screen === 'home' || screen === 'pair' || screen === null) await renderHome()
      else if (screen === 'request') {
        // A follow-up message changed the open request: redraw it with the new times.
        const shown = open as Request | null // set by event handlers; TS can't see that here
        const now = shown && state!.requests.find(r => r.id === shown.id)
        if (shown && now && (now.text !== shown.text || now.options.length !== shown.options.length)) await openRequest(now)
      }
    }
  } catch (err) {
    if ((err as Error).message === 'unlinked') token = ''
    else if (screen === null) await show('home', { textObject: [text(1, 'status', 0, 96, 'Booked: server unreachable, retrying...', 1)] })
  }
  await new Promise(r => setTimeout(r, 3000))
}
