# Booked — handoff (Nov 25 2026, master 438b2cb)

You're taking over **Booked**, our entry for the **Heads Up: Even Realities Hackathon** (DoraHacks). Read this whole file first, then README.md and docs/SUBMISSION.md.

- **Deadline:** submit by **Nov 29, 2:59 PM ET** (23:59 Dubai). Plan to submit **Nov 28**.
- **Demo Day:** Dec 3, 5–9 AM ET, remote OK.
- **Owner:** Evan. He tests on real G2 glasses with a friend playing the customer. He is blunt, and he's right: the glasses UI is currently inconsistent and needs a careful redesign, not more patches.

## What Booked is
A small business owner (barber, trainer…) with busy hands gets customer messages on Telegram.
- **Reading:** a bot connected via **Telegram Business** reads them, and OpenAI (gpt-4.1-mini, the "ChatGPT" app in Track 04) works out what the customer wants.
- **On the glasses:** the owner's **Even G2 glasses** show a short card with free times.
- **Replying:** one tap replies **as the owner** (fixed template text, in the customer's language), held **5 s with undo**, and books the calendar.

Also in the product:
- **Schedule on the glasses:** by day; tap a person to ask them to move, cancel, or say you're running late; walk-ins.
- **Owner dashboard:** a web page that is also a Telegram Mini App.
- **Voice:** voice notes transcribed; the owner can reply by voice or speak commands.
- **Plain-bot mode:** for owners without Telegram Premium.

Tracks 01 (Messaging) + 04 (AI & Work), plus the Best Telegram integration prize.

## The job right now: fix the glasses navigation (Evan's complaints)
Evan, on real glasses (paraphrased):
1. **Double-tap on a request card opens a menu you can't otherwise reach.** It's the "old main menu": "> 2 new requests", Schedule, Running late…, Speak a command. When requests are waiting, a tap on home opens a card directly, so this menu only appears via that double-tap. That's confusing.
2. **Inconsistent:** only some cards have Dismiss. Plain booking cards have no way to clear them without messaging the customer, while others do. "This is all over the place."
3. **Unclear actions.** Labels like "Later, no message", "Busy, reply later", "Book … (they picked)", "Running late · text X yourself", "Cancel (text them yourself)", "Speak a command", "Reply by voice" and "> 2 new requests · tap" don't make it obvious what happens.
4. Earlier, also fixed: "Later, no message" made an endless loop between two cards (now it hides the card for 15 min), and stale chats failed only after the 5 s countdown (now they say so up front).

**What to deliver:** one consistent, documented navigation model for the glasses, applied everywhere. Suggested principles; agree them with Evan before building, with a short ASCII sketch of each screen:
- **One home, one menu.** Home is quiet (1–2 lines, top of the view). A tap on home always does the same predictable thing.
  - Option A: home tap opens the menu; the menu's first row is "N requests" (or "Reply to Maria…") and is pre-selected, so the common path is still 2 taps.
  - Option B: tap opens the next request, and the menu has its own clear entry.
  Whatever you choose, there must be no screen reachable only by an odd path.
- **Double-tap is always "back one level"** with a clear parent: card → home (or → menu if the card was opened from it), menu → home, day → days, and so on. Never a sideways jump.
- **Every request card has the same fixed tail** in the same order, e.g. the answers, then "Busy (tell them later)", "Later (no message)", "Dismiss". Plus "Reply by voice" where it fits. Keep ≤ 5 rows (see constraints).
- **Plain, verb-first labels** that say what the customer receives: "Book Tue 4:45 PM", "Tell them you're busy", "Remind me in 15 min", "Clear (send nothing)", "Answer by voice". Consider a short note line on the card ("Sends: 'Booked you Tue 4:45 PM'") if space allows.
- **Every screen has a way out** and shows where you are (a short title line).
- **Show and test every screen** in the simulator (see "Testing"), then have Evan try it on the glasses.

## Hard constraints (learned the hard way)
- **Display:** 576×288, monochrome green, one font. Evan wants things in the **top part of the view**. The card currently uses up to header (40–74 px) + 5 rows × 42 px; that's the max.
- **Lists:** must be sized to their rows so they **never scroll**; scrolling lags badly on real glasses. Exception: browse lists (schedule days and appointments).
- **List clicks:** arrive as **`listEvent.currentSelectItemIndex` only** (no name), and **index 0 arrives as undefined**. Map clicks by index (`rows[...]` in src/main.ts).
- **Changing list rows means rebuilding the page,** which flickers. Text containers can be updated in place (`textContainerUpgrade`).
- **Font:** Latin and Cyrillic draw; Arabic and most emoji do **not**. Cards fall back to an English gist (`cardText`/`cardName` in server/plan.ts).
- **Gestures:** tap, double-tap, swipe up/down, long press (+ release). Evan **prefers visible rows over hidden gestures**. On the root page, double-tap must call `shutDownPageContainer(1)` (Even QA rule).
- **Exactly one container** captures events per page.

## Code map
- **`src/main.ts`** is the glasses app (Even Hub SDK, built by Vite into dist/, served by the Booked server). Screens: `home | menu | request | late | days | day | appt | move | pair | voice`.
  - `renderHome`, `openMenu`, `openRequest`, `openLate`, `openDays`, `openDay`, `openAppt`, `openMove`.
  - `onEvent`: all input. The double-tap "back" logic is at the top.
  - The `auto` flag opens the next card after a send.
  - The main loop polls `/api/state` every 3 s.
- **`src/voice.ts`:** listening/confirm screens for "Reply by voice" and spoken commands.
- **`server/main.ts`:**
  - HTTP server and Telegram long polling.
  - `onUpdate` (business messages, edits/deletes, callback buttons).
  - `onCustomer` / `readChat`: message → request.
  - `cards()`: the request cards the glasses get (incl. `old`, `snooze`).
  - `state()`: what `/api/state` returns.
  - `act()`: executes a card option. `describe()` + `hold()` / `undo()`: the 5 s undo.
  - `late()`, `apptAction()`, `walkIn()`.
  - The routes at the bottom.
- **`server/plan.ts`:** `planRequest` (AI + rules → intent and slots) and **`card()`, which builds each card's rows and note.** Fix the card rows here, not in the client.
- **`server/i18n.ts`:** every customer-facing text, in 10 languages. Any new `Msg` key must be added to **all** language tables (TypeScript enforces it; `i18n.test.ts` too).
- **`server/schedule.ts`:** schedule days, move slots, walk-in, running-late helpers (pure, tested).
- **`server/time.ts`:** slot finding and date labels. **`server/ai.ts`:** OpenAI calls. **`server/voice.ts`:** transcription.
- **`server/store.ts`:** one JSON file (`data/store.json`) with a `.bak`.
- **`server/admin.ts` + `web/admin.html`:** dashboard / Mini App. **`server/tgauth.ts`:** Mini App sign-in.
- **`server/demo.ts`:** `npm run demo` sample data (no Telegram).
- **`eval/stress.ts`:** 140 AI cases (`npm run stress`, costs cents).
- **Tests:** `server/*.test.ts` (`npm test`, 60 pass + 1 skipped). `server/testkit.ts` is a fake Telegram and fake OpenAI used by the server tests.

## Running things (read carefully)
- **Live server:** runs on this PC on **:8787**. It is public at `https://vibran.tail50386a.ts.net:10000` via Tailscale Funnel, and it serves the glasses app too.
  - **It's Evan's real bot. Never run a second copy** (`npm run server`) and never call Telegram's `getUpdates` with the real token; a second poller breaks it.
  - Restart it only to deploy, like this (Start-Process children get killed when your shell ends, so use CIM):
    ```powershell
    Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*server/main.ts*' -or $_.CommandLine -like '*server/demo.ts*' } | % { Stop-Process -Id $_.ProcessId -Force }
    foreach($c in 'cmd /c npm run server > data\server.log 2>&1','cmd /c npm run demo > data\demo.log 2>&1'){ Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine=$c; CurrentDirectory='C:\Users\Evan\Documents\even-headsup'} | Out-Null }
    ```
  - Always `npm run build` first if src/ changed. Evan then reopens Booked in the Even app.
- **Demo server:** on **:8788** with sample data (`npm run demo`; resets on each start; sends are only logged). For your own experiments use another port: `PORT=8796 npm run demo`.
- **Simulator** (glasses screens):
  ```
  node_modules/@evenrealities/sim-win32-x64/bin/evenhub-simulator.exe --automation-port 9898 "http://127.0.0.1:8788/?token=demo"
  ```
  - Automation API: GET `/api/screenshot/glasses` returns an RGBA PNG with a transparent background; composite it onto black to view (PowerShell System.Drawing). POST `/api/input` with `{"action":"click"|"double_click"|"up"|"down"|"long_press"|"long_press_release"}`.
  - Wait until the first frame has visible pixels before sending input, and about 3 s after each input.
  - Only kill simulator processes you started.
- **Secrets:** `.env` holds TELEGRAM_BOT_TOKEN, OPENAI_API_KEY, TZ, PUBLIC_URL. `google-client.json` holds Google OAuth. Never print or commit them (both are git-ignored).
- **If you use git worktrees,** run `npm install` inside each one. **Never junction/symlink node_modules** to the main repo: removing the worktree then deleted the main repo's packages once.
- **Commits** end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. The repo is private (vibran2566/booked) until submission.
- **Shared work list:** `C:\Users\Evan\.agents\work-list.md`. Keep its Booked line current.

## State of the product (what works)
Everything below is live on master 438b2cb and was tested in the simulator and with a fake Telegram. Real-glasses and real-Telegram testing is thin.
- **Reading messages:**
  - Intents: book, move, cancel, other, ack.
  - Date and time understanding, after-hours notes, "already booked".
  - Replies to the owner's "ask to move" proposals (yes / no / counter).
  - 10 reply languages; a language tag on cards ("AR · …").
- **Answering on the glasses:**
  - Each send is held 5 s with undo; tap home to undo.
  - The next card opens automatically after a send.
  - Busy snoozes the card until the current client ends ("Promised a reply").
  - Later hides a card 15 min.
  - "Send prices & info": the owner's text, set in the dashboard.
  - Thanks; Reply by voice; spoken commands.
- **Telegram:**
  - Edits and deletes update cards; the reply-rights check.
  - Messages from bots and Telegram notices are ignored.
  - Cards past Telegram's 24 h reply window offer only Dismiss/Later.
  - Plain-bot customers get "Got it" plus tap-a-time buttons.
  - The owner-only "Booked" Mini App menu button.
- **Safety:**
  - Store-wipe protection; 6-digit pairing with limits.
  - Owners are only created via business connection, pairing or `/start setup`.
  - Double-booking guard; slot validation; rate limits.
  - Customer text kept out of logs; handled requests pruned after 7 days.
  - `/delete`, `/unlink`, `/privacy`.
- **Submission material:**
  - README, `.env.example`, a demo that needs no keys.
  - `npm run pack:prod` builds an installable `booked.ehpk`.
  - A privacy page, bot profile set, docs/SUBMISSION.md (description, 5 feature requests, video script).

## Judges' feedback (5 simulated judges, Nov 24: ~6.5/10 before tier 3)
Fixed since: README, packaging, store safety, pairing, double booking, wrong-week labels, running-late target, 24 h window, voice, languages, quick replies, fewer taps.

Still open or worth doing:
- **Glasses UX consistency:** this handoff's main task.
- **Real evidence:** 1–2 real barbers or salon owners, a quote, a number. Evan has to arrange this. The closest competitor, **Floorhand**, has real store data.
- **Real-device testing:** the glasses mic and voice upload over Bluetooth; Telegram edits, deletes and callback buttons live; the Mini App on iOS and Android.
- **Translations:** no native-speaker review yet (Hindi, Turkish and Ukrainian most need it).
- **Google Calendar:** shows busy times but not events in the schedule. All-day Google events are ignored.
- **Data:** one JSON store, and one time zone per server.

## Remaining before submission (in order)
1. **Glasses navigation and labels redesign** (above). Get Evan's OK on the model first.
2. **Real-device pass with Evan and his friend:**
   - booking, voice note, Spanish/Russian message, edit/delete
   - Reply by voice
   - the Mini App and Prices & info
   - the bot link with tap-a-time
3. **Update the README and screenshots** (docs/glasses-*.png are outdated) and SUBMISSION.md to match.
4. **Evan's manual steps:**
   - BotFather: `/setjoingroups` → Disable, profile photo, Configure Mini App → `https://vibran.tail50386a.ts.net:10000/admin`.
   - `evenhub login` and confirm the package id `com.bookedapp.booked` is free.
   - Make the repo **public** at submission.
5. **Record the ≤ 3 min video** (script in docs/SUBMISSION.md; open on a barber's hands, a Russian or Arabic text, one tap, the reply in their language) and **submit on DoraHacks on Nov 28.**
