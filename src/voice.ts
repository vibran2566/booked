// Voice on the glasses: the mic records the owner, the server writes it down, the glasses
// show exactly what will happen, and only a tap on the first row does it.
// Two uses: a reply to the open request (tidied into a message for that customer), and
// a spoken command from home or the menu ("I'm running 10 late").
import { AudioInputSource, OsEventTypeList, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'

const MAX = 60 * 16_000 * 2 // bytes: 60 s of the mic's PCM (s16le, 16 kHz, mono), all the server takes
const SHOWN = 240 // characters of a reply that fit above the rows; it is still sent in full

export type VoiceUi = {
  bridge: EvenAppBridge
  api: <T>(path: string, body?: object) => Promise<T>
  page: (head: string, rows?: string[]) => Promise<void> // a text, with rows under it (or none: tap anywhere)
  back: (reqId?: string) => Promise<void> // to that request's card, or home
  sent: (toast?: string) => Promise<void> // home, with the undo countdown
}
type Call = { call: string; body: object } // a glasses API call, held 5 s with undo on the server

let ui: VoiceUi
let to: { id: string; name: string } | null = null // null: a command
let phase: 'listen' | 'wait' | 'confirm' | null = null
let rows: string[] = []
let chunks: Uint8Array[] = []
let size = 0
let todo: Call | null = null
let run = 0 // bumped on every start and cancel, so a transcript that arrives late is dropped

// held: started by pressing and holding, so letting go ends it.
export async function startVoice(u: VoiceUi, r: { id: string; name: string } | null, held = false) {
  ui = u
  to = r
  phase = 'listen'
  chunks = []
  size = 0
  run++
  const what = r ? `Reply to ${r.name}` : 'Say a command, like "running 10 late"'
  await ui.page(`Listening... ${held ? 'let go' : 'tap'} when done\n${what} · double-tap to cancel`)
  // The glasses mic only opens once a page is up.
  if (!(await ui.bridge.audioControl(true, AudioInputSource.Glasses))) await confirm("The glasses mic didn't start.", null)
}

const typeOf = (e?: { eventType?: OsEventTypeList }) => (e ? (e.eventType ?? OsEventTypeList.CLICK_EVENT) : null)

export async function voiceEvent(e: EvenHubEvent) {
  const pcm = e.audioEvent?.audioPcm
  if (pcm) {
    if (phase !== 'listen') return
    chunks.push(pcm)
    if ((size += pcm.length) >= MAX) await stop()
    return
  }
  const types = [typeOf(e.sysEvent), typeOf(e.textEvent), typeOf(e.listEvent)]
  if (types.includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) return cancel()
  if (types.includes(OsEventTypeList.LONG_PRESS_RELEASE_EVENT) && phase === 'listen') return stop()
  if (!types.includes(OsEventTypeList.CLICK_EVENT)) return
  if (phase === 'listen') return stop()
  if (phase !== 'confirm') return // still writing it down
  // The host drops the row index when it is 0.
  const row = rows[e.listEvent?.currentSelectItemIndex ?? 0]
  if (row === 'Say again') return startVoice(ui, to)
  if (todo) return go(todo)
}

async function cancel() {
  run++
  if (phase === 'listen') await ui.bridge.audioControl(false)
  phase = null
  await ui.back(to?.id)
}

async function stop() {
  phase = 'wait'
  const mine = run
  await ui.bridge.audioControl(false)
  const pcm = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    pcm.set(c, at)
    at += c.length
  }
  chunks = []
  await ui.page('Writing it down...')
  let head = "Didn't catch that."
  let call: Call | null = null
  try {
    if (pcm.length >= 8000) {
      // 0.25 s or more
      const r = await ui.api<{ text: string; say?: string; call?: string; body?: object }>(to ? `/api/voice?id=${to.id}` : '/api/voice?cmd=1', new Blob([pcm]))
      if (to && r.text) {
        head = `Send to ${to.name}:\n"${r.text.length > SHOWN ? r.text.slice(0, SHOWN - 1) + '…' : r.text}"`
        call = { call: '/api/act', body: { id: to.id, option: `say:${r.text}` } }
      } else if (!to && r.text) {
        head = `"${r.text}"\n${r.say}${r.call ? '?' : ''}`
        call = r.call ? { call: r.call, body: r.body ?? {} } : null
      }
    }
  } catch (err) {
    head = (err as Error).message === 'Server 503' ? 'Voice is off on the server.' : err instanceof TypeError ? 'No connection.' : "Couldn't write that down."
  }
  if (mine === run) await confirm(head, call)
}

async function confirm(head: string, call: Call | null) {
  phase = 'confirm'
  todo = call
  rows = call ? [to ? 'Send' : 'Do it', 'Say again'] : ['Say again']
  await ui.page(call ? head : `${head} Double-tap to go back.`, rows)
}

async function go(c: Call) {
  phase = 'wait'
  let toast: string | undefined
  try {
    toast = (await ui.api<{ toast?: string }>(c.call, c.body)).toast
  } catch (err) {
    toast = err instanceof TypeError ? 'No connection, not sent' : 'Not sent, try again'
  }
  phase = null
  await ui.sent(toast)
}
