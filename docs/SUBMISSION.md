# Booked: submission drafts

Drafts for the DoraHacks form. Edit freely.

## One-sentence pitch

Booked lets a barber answer "can I come tomorrow after 4?" from their Even G2 glasses with one tap, without putting the clippers down.

## Short description

**Problem.** People who work with their hands (barbers, tattoo artists, personal trainers, tutors, nail techs) get booking requests by message all day, while they're busy with a client. Answering means stopping, unlocking a phone, checking the calendar and typing a reply. If they don't, the customer books somewhere else.

**Who it's for.** Solo and small appointment-based businesses that already take bookings in Telegram, often in more than one language.

**How it works.** The owner adds the Booked bot to their Telegram Business account (or shares a booking link with the bot if they don't have Premium). When a customer writes, the Booked server reads the message with OpenAI, in any language, into what they want (book, move, cancel) and when, checks the owner's opening hours and breaks, Booked's calendar and any linked Google, Apple or Outlook calendar, and sends a card to the G2 glasses: the customer's message and the free times that fit, with "More times…" for others. One tap on the ring or temple replies to the customer in Telegram and books the time, after a 5-second undo window; any time other than the one they named is asked about first ("Does 6:15 work?"), and their "yes" is one more tap. Holding on a card answers by voice, sent word for word. From the glasses the owner can also browse the week, ask a customer to move, cancel, block a walk-in, or tell the next client they're running late. A dashboard, which opens as a Telegram Mini App and on the phone screen of the Even app, walks a new owner through hours, breaks, appointment length, connecting their customers and linking a calendar, and answers requests and adds bookings by hand.

Customers need nothing new: they keep messaging the owner in Telegram as usual. Only the owner needs Telegram Premium for Business mode, and without it customers book through the owner's link instead. Built and tested on real Even G2 glasses with real Telegram accounts; the glasses view in the video is the Even Hub simulator running the same build, recorded alongside the real phone and synced in the edit.

**Proof it works.** The AI reader passes 140 of 140 messages in the stress test with gpt-4.1-mini (6 languages, slang and typos, multi-message threads, moves and cancels, prompt injection), and the server has 77 end-to-end tests against a fake Telegram.

Safety: the owner taps every reply; replies come from fixed templates or the owner's own words, so a message can't make Booked say anything else; the customer is told before the calendar changes; keys live only on the server.

**Tracks.** 01 Messaging (Telegram Business read and write from the glasses) and 04 AI & Work (an AI message reader that turns customer texts into one-tap actions). Also aiming for Best Telegram integration: replies go out from the owner's own account through Business mode; edited and deleted customer messages update the card; chats answered from the glasses are marked read; Booked warns when the bot isn't allowed to reply, and handles Telegram's 24-hour reply window (it still books, and tells the owner to text them); a plain-bot booking link with tap-a-time buttons for owners without Premium; and a Mini App dashboard with verified Telegram sign-in.

## Feature requests (5)

1. **Even Hub: show something while the app isn't open.** Booked is only useful if the owner sees a new request without opening the app first. Please add a notification API (a one-line alert on the glasses from a backgrounded app, or from a server push) or let third-party apps put a widget on the G2 dashboard ("2 new requests · Next: Maria 3:15 PM").
2. **Even Hub: reliable list events.** List click events carry `currentSelectItemIndex` but drop it when it is 0 (the protobuf default), and never carry the item name, so apps have to keep their own copy of the rows and guess at index 0. Please always send the index and the item name, and let apps set which row starts selected.
3. **Even Hub: network permissions for self-hosted backends.** The network whitelist is fixed in `app.json` at pack time, but each Booked business runs its own server. Please let the user approve an origin at runtime (e.g. after scanning a QR code from their server), so one store build can talk to any owner's server without a package per business.
4. **Telegram Bot API: let business bots message a customer with an upcoming appointment after 24 hours.** Business bots can only write in chats where the customer wrote in the last 24 hours (`BUSINESS_PEER_USAGE_MISSING`). That rules out appointment reminders and "the barber is running late" for a booking made two days ago. A limited allowance (e.g. a set number of messages per chat, or messages the business owner approved) would cover it.
5. **Telegram Bot API: tell business bots which chats the owner excluded, and let them ask for more.** A bot can't tell whether a silent chat is excluded in the owner's Chatbots settings or just quiet, so it can't say "Maria's chat is excluded; include it to book her here". A field on `BusinessConnection` listing the access rules (all chats, contacts excluded, etc.) would let bots explain their own setup.

## Video script (3:00): the original plan

Kept for reference; the submitted video (1:53) follows the same story with screen recordings, simulator glasses footage and a voice-over instead of shop footage. Shot list with voice-over. Real Telegram accounts on two phones (owner and customer); the glasses view from the simulator or a G2 capture, cut in next to the shop shots.

| Time | Picture | Voice-over / on screen |
|---|---|---|
| 0:00–0:12 | Close-up: a barber's hands with clippers, a client in the chair. A phone on the counter buzzes; the barber glances at it, can't pick it up. | "Every barber knows this: a booking request comes in while your hands are full." |
| 0:12–0:25 | Customer's phone: they type in Russian, "Можно записаться на пятницу в 2?" (Can I book Friday at 2?). Send. | "This customer writes in Russian. Booked reads it in any language." |
| 0:25–0:40 | Glasses view: home shows "> 1 waiting · tap to answer · hold for menu". Tap. The card: the customer's name, "RU · Fri at 2?", and rows "Book Fri 2:00 PM", "More times…", "Busy: say I'll reply by 12:40 PM", "Remind me in 15 min", "Clear (send nothing)". | "One tap opens the card: what they asked, and the free times that actually fit the calendar." |
| 0:40–1:00 | Barber taps once (ring or temple), hands stay on the clippers. Glasses: "Booking … Fri 2:00 PM in 5s · Tap to undo". Then the customer's phone, in Russian: "Готово, вы записаны на пятницу в 14:00. До встречи!", subtitled "Booked you Friday at 2:00 PM. See you then!" | "One tap, and the customer has an answer, in their own language. In their chat, from the barber's own account." |
| 1:00–1:15 | Second request arrives. Tap the wrong time; the countdown shows; tap to undo: "Undone", and the card is back. Pick the right one. | "Every reply waits five seconds. Tap to take it back." |
| 1:15–1:35 | Hold for the menu → Schedule → Today. Rows: "Now Dan", "3:15 PM Maria", "Add walk-in at 5:00 PM". Open Maria → "Ask to move…" → pick "4:30 PM". | "The whole week is on the glasses. Need to shuffle? Ask a client to move." |
| 1:35–1:55 | Maria's phone: "Hi Maria, could we move your appointment from today at 3:15 PM to 4:30 PM? Reply yes, or tell me a time that works." She replies "yes". Glasses: her card with the row "Move to 4:30 PM (they said yes)"; tap. Her phone: "Moved you to today at 4:30 PM. See you then!" | "She says yes. Booked reads the yes, and one tap moves her." |
| 1:55–2:10 | A customer without the barber's Telegram Business, through the booking link: "can I come Friday?" The bot answers at once: "Got it — Vibran's Barbershop will confirm shortly. Or tap a time that suits you:" with time buttons ("Friday at 2:00 PM"…). She taps one; the barber's card says "Book Fri 2:00 PM (their choice)". | "No Telegram Premium? Customers tap a time themselves, and the barber confirms with one tap." |
| 2:10–2:25 | Owner's phone, sped up: the glasses show a 6-digit code, typed into the bot: "Glasses linked ✓". The dashboard opens: pick hours, add a break, save. "Connect your customers": Telegram Business → Chatbots → add @bot. | "Setup: send the code from your glasses, set your hours, add the bot." |
| 2:25–2:45 | Slide: "Safe by design". Four lines: You tap every reply. Fixed reply templates: a message can't make Booked say anything else. 5-second undo. The customer hears before the calendar changes. | "The AI reads messages; it never writes them. Nothing goes out without your tap." |
| 2:45–3:00 | Back in the shop, the barber finishing a cut. End card: "Booked. Answer bookings without putting your tools down." Repo link. | "Millions of small businesses take bookings in chat. Booked turns each one into a tap: free to start, a monthly plan per chair when it saves you a few no-answers a week. Telegram today; WhatsApp and Instagram next." |

## Business pitch (for the last 15 seconds and the form)

Small appointment businesses lose bookings when they can't answer fast. Booked needs no new app for their customers: it works in the Telegram chats they already use. Pricing idea: free for one chair with a monthly request cap, then a flat monthly fee per chair; the hosted version removes the need to run a server.

What's next: the same glasses inbox for every app a business takes bookings in, built Telegram-first. WhatsApp Business and Instagram DMs next (the reader, free times, cards and calendars stay the same; each app is a new connector), then deposits against no-shows and filling cancelled slots.
