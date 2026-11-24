// npm run pack:prod: builds the glasses app to call your Booked server by its public
// https address (VITE_API_BASE, else PUBLIC_URL from .env) and packs booked.ehpk with
// app.json's network whitelist set to that address.
import { execSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const base = (process.env.VITE_API_BASE || process.env.PUBLIC_URL || '').replace(/\/$/, '')
if (!base.startsWith('https://')) throw new Error('Set PUBLIC_URL in .env to your server\'s https address, e.g. https://booked.example.com')

const app = JSON.parse(readFileSync('app.json', 'utf8'))
app.permissions = app.permissions.map((p: { name: string }) => (p.name === 'network' ? { ...p, whitelist: [new URL(base).origin] } : p))
mkdirSync('data', { recursive: true })
writeFileSync('data/app.prod.json', JSON.stringify(app, null, 2))

const run = (cmd: string) => execSync(cmd, { stdio: 'inherit', env: { ...process.env, VITE_API_BASE: base } })
run('npx vite build')
run('npx evenhub pack data/app.prod.json dist -o booked.ehpk --sdk-ver 0.0.16')
console.log(`booked.ehpk calls ${base}`)
