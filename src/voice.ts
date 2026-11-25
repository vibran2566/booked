// Reply by voice: the glasses mic records the owner, the server writes it down (tidied
// into a reply), the glasses show the exact text, and only a tap on "Send" sends it.
import { AudioInputSource, OsEventTypeList, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'

const MAX = 60 * 16_000 * 2 // bytes: 60 s of the mic's PCM (s16le, 16 kHz, mono), all the server takes
const SHOWN = 240 // characters of the reply that fit above the rows; it is still sent in full

export type VoiceUi = {
  bridge: EvenAppBridge
  api: <T>(path: string, body?: object) => Promise<T>
  page: (head: string, rows?: string[]) => Promise<void> // a text, with rows under it (or none: tap anywhere)
  back: () => Promise<void> // to the request card
  sent: (toast?: string) => Promise<void> // home, with the undo countdown
}

let ui: VoiceUi
let to: { id: string; name: string } | null = null
let phase: 'listen' | 'wait' | 'confirm' | null = null
let rows: string[] = []
let chunks: Uint8Array[] = []
let size = 0
let reply = ''
let run = 0 // bumped on every start and cancel, so a transcript that arrives late is dropped

// held: started by pressing and holding, so letting go ends it.
export async function startVoice(u: VoiceUi, r: { id: string; name: string }, held = false) {
  ui = u
  to = r
  phase = 'listen'
  chunks = []
  size = 0
  run++
  await ui.page(`Listening... ${held ? 'let go' : 'tap'} when done\nReply to ${r.name} · double-tap to cancel`)
  // The glasses mic only opens once a page is up.
  if (!(await ui.bridge.audioControl(true, AudioInputSource.Glasses))) await confirm("The glasses mic didn't start.", '')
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
  if (row === 'Say again') return startVoice(ui, to!)
  if (row === 'Send') return send()
}

async function cancel() {
  run++
  if (phase === 'listen') await ui.bridge.audioControl(false)
  phase = null
  await ui.back()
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
  let text = ''
  let problem = "Didn't catch that."
  try {
    if (pcm.length >= 8000) text = (await ui.api<{ text: string }>(`/api/voice?id=${to!.id}`, new Blob([pcm]))).text // 0.25 s or more
  } catch (err) {
    problem = (err as Error).message === 'Server 503' ? 'Voice replies are off on the server.' : err instanceof TypeError ? 'No connection.' : "Couldn't write that down."
  }
  if (mine === run) await confirm(problem, text)
}

async function confirm(problem: string, text: string) {
  phase = 'confirm'
  reply = text
  rows = text ? ['Send', 'Say again'] : ['Say again']
  const shown = text.length > SHOWN ? text.slice(0, SHOWN - 1) + '…' : text
  await ui.page(text ? `Send to ${to!.name}:\n"${shown}"` : `${problem} Double-tap to go back.`, rows)
}

async function send() {
  phase = 'wait'
  let toast: string | undefined
  try {
    toast = (await ui.api<{ toast?: string }>('/api/act', { id: to!.id, option: `say:${reply}` })).toast
  } catch (err) {
    toast = err instanceof TypeError ? 'No connection, not sent' : 'Not sent, try again'
  }
  phase = null
  await ui.sent(toast)
}
