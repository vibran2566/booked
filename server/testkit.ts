// Runs the real server (main.ts) against a fake Telegram, for tests: no bot token,
// no network, its own store file.
import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

export type Sent = { method: string; [param: string]: any } // the method and every parameter of the call

export async function fakeTelegram() {
  const sent: Sent[] = []
  const updates: object[] = []
  let next = 1
  const server = http.createServer(async (req, res) => {
    let s = ''
    for await (const c of req) s += c
    const p = s ? JSON.parse(s) : {}
    const method = req.url!.split('/').pop()!
    const ok = (result: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result }))
    if (method === 'getMe') return ok({ username: 'TestBot' })
    if (method === 'getUpdates') {
      // Long poll, shortened: answer as soon as there is something, or after 200 ms.
      for (let i = 0; i < 20 && !updates.some((u: any) => u.update_id >= p.offset); i++) await new Promise(r => setTimeout(r, 10))
      return ok(updates.filter((u: any) => u.update_id >= p.offset))
    }
    await new Promise(r => setTimeout(r, 100)) // a real send takes a moment, which is when races happen
    // Chat 403 has blocked the bot; chat 429 hits flood control once.
    if (p.chat_id === 403) return res.writeHead(403).end(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }))
    if (p.chat_id === 429 && !sent.some(m => m.chat_id === 429 && m.method === 'flood')) {
      sent.push({ method: 'flood', chat_id: 429 })
      return res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } }))
    }
    // A sent message also records the id it got, so tests can tap its buttons.
    sent.push({ ...p, method, ...(method === 'sendMessage' ? { message_id: sent.length + 1 } : {}) })
    ok(method === 'sendMessage' ? { message_id: sent.length } : method === 'getBusinessConnection' ? { id: p.business_connection_id, user: { id: 5, first_name: 'Shop' }, user_chat_id: 5, is_enabled: true } : true)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    // A private message to the bot from user `from` (their chat id is the same). Returns its message id.
    message(from: number, text: string) {
      updates.push({ update_id: next++, message: { message_id: next, from: { id: from, first_name: `U${from}` }, chat: { id: from, type: 'private', first_name: `U${from}` }, text } })
      return next
    },
    // Any other update (business_message, callback_query, ...), as Telegram would send it.
    update(u: object) {
      updates.push({ update_id: next++, ...u })
    },
    forget: () => updates.splice(0), // a new server starts at offset 0: don't replay the last one's messages
    close: () => server.close(),
  }
}

const freePort = () =>
  new Promise<number>(r => {
    const s = http.createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo
      s.close(() => r(port))
    })
  })

// Starts main.ts with `data` as its store. Resolves once it listens.
export async function boot(data: object | string, tgUrl: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'booked-'))
  const store = join(dir, 'store.json')
  writeFileSync(store, typeof data === 'string' ? data : JSON.stringify(data))
  const port = await freePort()
  const child: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'server/main.ts'], {
    env: { PATH: process.env.PATH, TZ: process.env.TZ, TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_API: tgUrl, STORE: store, PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout!.on('data', d => (log += d))
  child.stderr!.on('data', d => (log += d))
  for (let i = 0; !log.includes('Booked server on'); i++) {
    if (i > 200 || child.exitCode !== null) throw new Error(`server did not start:\n${log}`)
    await new Promise(r => setTimeout(r, 25))
  }
  const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, init)
  return { api, store, child, log: () => log, stop: () => child.kill() }
}

export const empty = () => ({ biz: {}, reqs: [], appts: [], devices: {}, pairs: {}, customers: {}, oauth: {}, sessions: {}, offset: 0 })
