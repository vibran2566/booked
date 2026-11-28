// npm run bot:profile: sets the bot's name, descriptions and command menu in Telegram,
// then prints what Telegram now has. Run it once per bot (it needs TELEGRAM_BOT_TOKEN).
// The rest is done by hand in @BotFather; see "Bot profile" in README.md.
const TOKEN = process.env.TELEGRAM_BOT_TOKEN
if (!TOKEN) throw new Error('Set TELEGRAM_BOT_TOKEN in .env')

async function tg(method: string, params: object = {}): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const j = await r.json()
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`)
  return j.result
}

// Shown on the bot's empty chat, to owners and to customers who open a booking link.
const description = `Booked answers appointment requests for barbers, trainers, tutors and other small businesses.

Customers: write the way you normally would, like "can I come Friday after 5?". The owner sees it on their Even G2 glasses and confirms a time with one tap.

Business owners: open Booked on your G2 glasses and send me the 6-digit code it shows. I'll walk you through the rest.`

await tg('setMyName', { name: 'Booked' })
await tg('setMyDescription', { description })
await tg('setMyShortDescription', { short_description: 'Book appointments over Telegram. Owners answer from Even G2 glasses with one tap.' })
// One menu for every private chat: Telegram can't tell owners and customers apart here.
await tg('setMyCommands', {
  commands: [
    { command: 'start', description: 'Set up Booked for your business' },
    { command: 'admin', description: 'Open your dashboard: hours, schedule, blocked time' },
    { command: 'privacy', description: 'What Booked does with messages' },
    { command: 'unlink', description: 'Disconnect your glasses' },
    { command: 'delete', description: 'Delete your business and all its data' },
    { command: 'help', description: 'How Booked works' },
  ],
})

console.log('Name:', (await tg('getMyName')).name)
console.log('Short description:', (await tg('getMyShortDescription')).short_description)
console.log(`Description:\n${(await tg('getMyDescription')).description}`)
console.log('Commands:')
for (const c of await tg('getMyCommands')) console.log(`  /${c.command} - ${c.description}`)
