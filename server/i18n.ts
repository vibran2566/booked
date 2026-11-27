// Every message Booked sends to a customer, in one place. Replies are fixed text
// (never model-written), so a customer can't make Booked say anything. Times are
// passed as timestamps and formatted here, so each language can format its own.
//
// One object per language, one function per message. To add a message: add it to
// Msg, write it in `en`, then in every other language. Until a language has it,
// that customer gets the English text (and i18n.test.ts fails, as a reminder).
// Texts avoid gendered forms for the owner and the customer (ru/uk past tense,
// ar imperatives, fr/es/pt adjectives), since Booked knows neither.
import { midnight, spoken } from './time.ts'

export type Msg =
  | { k: 'booked'; start: number } // owner picked a time for a new booking
  | { k: 'moved'; start: number } // owner moved them, at their request
  | { k: 'already'; start: number } // they asked for the time they already hold
  | { k: 'keep'; start: number } // they turned down a move the owner proposed
  | { k: 'busy'; until?: number } // owner is busy; until = when the current client finishes
  | { k: 'cancelled'; start: number } // cancelled at their request
  | { k: 'ownerCancel'; start: number } // the owner has to cancel
  | { k: 'ownerMove'; start: number } // the owner moved them (dashboard, already agreed)
  | { k: 'ask'; name: string; from: number; to: number } // owner asks them to move
  | { k: 'offer'; start: number } // owner offers a time that isn't quite what they asked; they answer yes or another time
  | { k: 'late'; start: number; minutes: number } // owner is running late
  | { k: 'thanks' } // acknowledges a message that needs no answer ("running 10 min late sorry")
  // Plain-bot customers only (the bot speaks as itself, never as the owner):
  | { k: 'gotIt'; biz: string } // instant answer to a message that isn't a booking
  | { k: 'pickTime'; biz: string } // instant answer to a booking request, above the time buttons
  | { k: 'slot'; start: number } // one time button
  | { k: 'picked'; start: number; biz: string } // they tapped a time; the owner still confirms it
  | { k: 'gone' } // the time they tapped was taken meanwhile, above fresh buttons
  | { k: 'goneNone'; biz: string } // ...and no other time is free that day
  | { k: 'pickClosed' } // they tapped a button of a request the owner already answered (popup, max 200 chars)

export const LANGS = ['en', 'ar', 'ru', 'es', 'fr', 'pt', 'de', 'tr', 'uk', 'hi'] as const
export type Lang = (typeof LANGS)[number]
// "pt-br" (Telegram's language_code) -> "pt"; anything we have no texts for -> English.
export const toLang = (code?: string | null): Lang => {
  const c = code?.slice(0, 2).toLowerCase()
  return LANGS.find(l => l === c) ?? 'en'
}

// The rule-based guess, used when the model is off or the message has no words
// ("5?"): the script, else `known` (this chat's earlier language, or Telegram's app
// language), since Latin script alone can't tell English from Spanish.
export function guessLang(text: string, known?: string): Lang {
  if (/[؀-ۿ]/.test(text)) return 'ar'
  if (/[Ѐ-ӿ]/.test(text)) return /[іїєґ]/i.test(text) || toLang(known) === 'uk' ? 'uk' : 'ru'
  if (/[ऀ-ॿ]/.test(text)) return 'hi'
  return toLang(known)
}

const MIN = 60_000
const DAY = 24 * 60 * MIN
const pad = (n: number) => String(n).padStart(2, '0')
const H = (t: number) => new Date(t).getHours()
const M = (t: number) => new Date(t).getMinutes()
const fmt = (loc: string, t: number, o: Intl.DateTimeFormatOptions) => new Date(t).toLocaleString(loc, o)
const h24 = (loc: string) => (t: number) => fmt(loc, t, { hour: 'numeric', minute: '2-digit', hourCycle: 'h23' }) // "16:30", "9:00"
const plural = (loc: string, n: number, forms: Partial<Record<Intl.LDMLPluralRule, string>>, other: string) => forms[new Intl.PluralRules(loc).select(n)] ?? other
const daysTo = (t: number, now: number) => Math.round((midnight(t) - midnight(now)) / DAY)
const sameDay = (a: number, b: number) => midnight(a) === midnight(b)
const shifted = (m: { start: number; minutes: number }) => m.start + m.minutes * MIN

// today / tomorrow / the weekday / the weekday with its date from 6 days out (as in
// English, where the weekday alone could mean this week or next).
type Days = { today: string; tomorrow: string; day: (t: number) => string; date: (t: number) => string }
const onDay = (t: number, now: number, d: Days) => {
  const n = daysTo(t, now)
  return n === 0 ? d.today : n === 1 ? d.tomorrow : n >= 6 ? d.date(t) : d.day(t)
}

const cap = (s: string, loc?: string) => s.charAt(0).toLocaleUpperCase(loc) + s.slice(1)

type Texts = { [K in Msg['k']]: (m: Extract<Msg, { k: K }>, now: number) => string }

const enTime = (t: number) => fmt('en-US', t, { hour: 'numeric', minute: '2-digit' })
const en: Texts = {
  booked: (m, now) => `Booked you ${spoken(m.start, now)}. See you then!`,
  offer: (m, now) => `I can fit you in ${spoken(m.start, now)}. Does that work? Reply yes, or tell me a time that suits you.`,
  moved: (m, now) => `Moved you to ${spoken(m.start, now)}. See you then!`,
  already: (m, now) => `You're already booked ${spoken(m.start, now)}. See you then!`,
  keep: (m, now) => `No problem, keeping you ${spoken(m.start, now)}.`,
  busy: m => (m.until ? `With a client right now, I'll get back to you by ${enTime(m.until)}.` : "Busy right now, I'll get back to you soon."),
  cancelled: (m, now) => `Cancelled your appointment ${spoken(m.start, now)}. Message me anytime to rebook.`,
  ownerCancel: (m, now) => {
    const w = spoken(m.start, now)
    return `Sorry, I need to cancel your appointment ${/^to/.test(w) ? '' : 'on '}${w}. Message me anytime to rebook.`
  },
  ownerMove: (m, now) => `I've moved your appointment to ${spoken(m.start, now)}. Reply here if that doesn't work for you.`,
  ask: (m, now) =>
    `Hi ${m.name}, could we move your appointment from ${spoken(m.from, now)} to ${sameDay(m.from, m.to) ? enTime(m.to) : spoken(m.to, now)}? Reply yes, or tell me a time that works.`,
  late: m => `Running about ${m.minutes} min late, sorry! See you around ${enTime(shifted(m))}.`,
  thanks: () => 'Thanks, see you soon!',
  gotIt: m => `Got it — ${m.biz} will reply shortly.`,
  pickTime: m => `Got it — ${m.biz} will confirm shortly. Or tap a time that suits you:`,
  slot: (m, now) => cap(spoken(m.start, now)),
  picked: (m, now) => `You picked ${spoken(m.start, now)}. ${m.biz} will confirm shortly.`,
  gone: () => 'That time just went. Here are others:',
  goneNone: m => `That time just went, and nothing else is free that day. ${m.biz} will reply with other times.`,
  pickClosed: () => 'This request was already answered.',
}

// Arabic: Latin digits and the 12-hour clock with صباحًا/مساءً, as Gulf businesses
// text (and as customers type their times); Arabic-Indic digits read as formal.
// Every text starts with an Arabic word, so Telegram lays it out right to left.
const AR = 'ar-u-nu-latn-ca-gregory'
const arTime = (t: number) => `${H(t) % 12 || 12}:${pad(M(t))} ${H(t) < 12 ? 'صباحًا' : 'مساءً'}`
const arWeekday = (t: number) => `يوم ${fmt(AR, t, { weekday: 'long' })}`
const arWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: 'اليوم', tomorrow: 'غدًا', day: arWeekday, date: t => `${arWeekday(t)} ${fmt(AR, t, { day: 'numeric', month: 'long' })}` })} الساعة ${arTime(t)}`
const arMinutes = (n: number) => (n === 1 ? 'دقيقة' : n === 2 ? 'دقيقتين' : n <= 10 ? `${n} دقائق` : `${n} دقيقة`)
const ar: Texts = {
  booked: (m, now) => `تم حجز موعدك ${arWhen(m.start, now)}. بانتظارك!`,
  offer: (m, now) => `يمكنني حجز موعد لك ${arWhen(m.start, now)}. هل يناسبك؟ يمكنك الرد بـ«نعم» أو اقتراح وقت آخر.`,
  moved: (m, now) => `تم تغيير موعدك، الموعد الجديد ${arWhen(m.start, now)}. بانتظارك!`,
  already: (m, now) => `موعدك محجوز بالفعل ${arWhen(m.start, now)}. بانتظارك!`,
  keep: (m, now) => `لا مشكلة، موعدك باقٍ كما هو ${arWhen(m.start, now)}.`,
  busy: m => (m.until ? `أنا مع عميل الآن، سأرد عليك قبل الساعة ${arTime(m.until)}.` : 'لا أستطيع الرد الآن، سأرد عليك قريبًا.'),
  cancelled: (m, now) => `تم إلغاء موعدك ${arWhen(m.start, now)}. يسعدني حجز موعد جديد لك في أي وقت.`,
  ownerCancel: (m, now) => `أعتذر، سأضطر لإلغاء موعدك ${arWhen(m.start, now)}. يسعدني حجز موعد جديد لك في أي وقت.`,
  ownerMove: (m, now) => `تم تغيير موعدك، الموعد الجديد ${arWhen(m.start, now)}. إذا لم يناسبك، يمكنك الرد هنا.`,
  ask: (m, now) =>
    `مرحبًا ${m.name}، موعدك ${arWhen(m.from, now)}. هل يناسبك تغييره إلى ${sameDay(m.from, m.to) ? `الساعة ${arTime(m.to)}` : arWhen(m.to, now)}؟ يمكنك الرد بـ«نعم» أو اقتراح وقت آخر.`,
  late: m => `أعتذر، سأتأخر حوالي ${arMinutes(m.minutes)}. أراك الساعة ${arTime(shifted(m))} تقريبًا.`,
  thanks: () => 'شكرًا لك، أراك قريبًا!',
  gotIt: m => `تم استلام رسالتك، سيرد عليك ${m.biz} قريبًا.`,
  pickTime: m => `تم استلام طلبك، سيؤكد ${m.biz} الموعد قريبًا. أو اختر وقتًا يناسبك:`,
  slot: (m, now) => arWhen(m.start, now),
  picked: (m, now) => `اخترت ${arWhen(m.start, now)}. سيؤكد ${m.biz} الموعد قريبًا.`,
  gone: () => 'هذا الوقت لم يعد متاحًا. إليك أوقاتًا أخرى:',
  goneNone: m => `هذا الوقت لم يعد متاحًا، ولا يوجد وقت آخر متاح في ذلك اليوم. سيرد عليك ${m.biz} بأوقات أخرى.`,
  pickClosed: () => 'تم الرد على هذا الطلب بالفعل.',
}

// Russian and Ukrainian need the weekday in the accusative ("в пятницу"), which Intl doesn't give.
// na: "на завтра в 16:00" (a booking for); v: "в пятницу в 16:00" (at).
const ruTime = h24('ru')
const RU_ACC = ['воскресенье', 'понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу']
const ruDay = (t: number, now: number, pre: string) => {
  const wd = pre + RU_ACC[new Date(t).getDay()]
  return onDay(t, now, { today: 'сегодня', tomorrow: 'завтра', day: () => wd, date: t => `${wd}, ${fmt('ru', t, { day: 'numeric', month: 'long' })},` })
}
const ruNa = (t: number, now: number) => `на ${ruDay(t, now, '')} в ${ruTime(t)}`
const ruV = (t: number, now: number) => `${ruDay(t, now, new Date(t).getDay() === 2 ? 'во ' : 'в ')} в ${ruTime(t)}`
const ru: Texts = {
  booked: (m, now) => `Готово, вы записаны ${ruNa(m.start, now)}. До встречи!`,
  offer: (m, now) => `Могу записать вас ${ruNa(m.start, now)}. Подходит? Напишите «да» или предложите удобное время.`,
  moved: (m, now) => `Готово, ваша запись перенесена ${ruNa(m.start, now)}. До встречи!`,
  already: (m, now) => `Вы уже записаны ${ruNa(m.start, now)}. До встречи!`,
  keep: (m, now) => `Хорошо, ваша запись остаётся ${ruNa(m.start, now)}.`,
  busy: m => (m.until ? `Сейчас с клиентом, отвечу до ${ruTime(m.until)}.` : 'Сейчас не могу ответить, напишу чуть позже.'),
  cancelled: (m, now) => `Готово, ваша запись ${ruNa(m.start, now)} отменена. Захотите записаться снова — просто напишите.`,
  ownerCancel: (m, now) => `Извините, мне придётся отменить вашу запись ${ruNa(m.start, now)}. Напишите, когда вам удобно, и подберём другое время.`,
  ownerMove: (m, now) => `Ваша запись перенесена ${ruNa(m.start, now)}. Если вам неудобно, напишите здесь.`,
  ask: (m, now) =>
    `Здравствуйте, ${m.name}! Сможете прийти не ${ruV(m.from, now)}, а ${sameDay(m.from, m.to) ? `в ${ruTime(m.to)}` : ruV(m.to, now)}? Напишите «да» или предложите удобное время.`,
  late: m => `Задерживаюсь примерно на ${m.minutes} ${plural('ru', m.minutes, { one: 'минуту', few: 'минуты' }, 'минут')}, извините! Смогу принять вас около ${ruTime(shifted(m))}.`,
  thanks: () => 'Спасибо, до встречи!',
  gotIt: m => `Принято — ${m.biz} скоро ответит.`,
  pickTime: m => `Принято — ${m.biz} скоро подтвердит. Или выберите удобное время:`,
  slot: (m, now) => cap(ruV(m.start, now)),
  picked: (m, now) => `Вы выбрали: ${ruV(m.start, now)}. ${m.biz} скоро подтвердит запись.`,
  gone: () => 'Это время уже заняли. Вот другие варианты:',
  goneNone: m => `Это время уже заняли, а других свободных окон в этот день нет. ${m.biz} предложит другое время.`,
  pickClosed: () => 'На этот запрос уже ответили.',
}

const ukTime = h24('uk')
const UK_ACC = ['неділю', 'понеділок', 'вівторок', 'середу', 'четвер', 'пʼятницю', 'суботу']
const ukDay = (t: number, now: number, pre: string) => {
  const wd = pre + UK_ACC[new Date(t).getDay()]
  return onDay(t, now, { today: 'сьогодні', tomorrow: 'завтра', day: () => wd, date: t => `${wd}, ${fmt('uk', t, { day: 'numeric', month: 'long' })},` })
}
const ukO = (t: number) => `${H(t) === 11 ? 'об' : 'о'} ${ukTime(t)}` // "об одинадцятій"
const ukNa = (t: number, now: number) => `на ${ukDay(t, now, '')} ${ukO(t)}`
// "в пʼятницю" after the vowel of "не"/"а"; "у вівторок" before в.
const ukV = (t: number, now: number) => `${ukDay(t, now, new Date(t).getDay() === 2 ? 'у ' : 'в ')} ${ukO(t)}`
const uk: Texts = {
  booked: (m, now) => `Готово, вас записано ${ukNa(m.start, now)}. До зустрічі!`,
  offer: (m, now) => `Можу записати вас ${ukNa(m.start, now)}. Підходить? Напишіть «так» або запропонуйте зручний час.`,
  moved: (m, now) => `Готово, ваш запис перенесено ${ukNa(m.start, now)}. До зустрічі!`,
  already: (m, now) => `Ви вже записані ${ukNa(m.start, now)}. До зустрічі!`,
  keep: (m, now) => `Добре, ваш запис залишається ${ukNa(m.start, now)}.`,
  busy: m => (m.until ? `Зараз із клієнтом, відповім до ${ukTime(m.until)}.` : 'Зараз не можу відповісти, напишу трохи пізніше.'),
  cancelled: (m, now) => `Готово, ваш запис ${ukNa(m.start, now)} скасовано. Захочете записатися знову — просто напишіть.`,
  ownerCancel: (m, now) => `Вибачте, мені доведеться скасувати ваш запис ${ukNa(m.start, now)}. Напишіть, коли вам зручно, і підберемо інший час.`,
  ownerMove: (m, now) => `Ваш запис перенесено ${ukNa(m.start, now)}. Якщо вам незручно, напишіть тут.`,
  ask: (m, now) =>
    `Добрий день, ${m.name}! Чи зможете прийти не ${ukV(m.from, now)}, а ${sameDay(m.from, m.to) ? ukO(m.to) : ukV(m.to, now)}? Напишіть «так» або запропонуйте зручний час.`,
  late: m => `Затримуюся приблизно на ${m.minutes} ${plural('uk', m.minutes, { one: 'хвилину', few: 'хвилини' }, 'хвилин')}, вибачте! Зможу прийняти вас близько ${ukTime(shifted(m))}.`,
  thanks: () => 'Дякую, до зустрічі!',
  gotIt: m => `Прийнято — ${m.biz} скоро відповість.`,
  pickTime: m => `Прийнято — ${m.biz} скоро підтвердить. Або оберіть зручний час:`,
  slot: (m, now) => cap(ukV(m.start, now)),
  picked: (m, now) => `Ви обрали: ${ukV(m.start, now)}. ${m.biz} скоро підтвердить запис.`,
  gone: () => 'Цей час уже зайняли. Ось інші варіанти:',
  goneNone: m => `Цей час уже зайняли, а інших вільних годин цього дня немає. ${m.biz} запропонує інший час.`,
  pickClosed: () => 'На цей запит уже відповіли.',
}

// Spanish: neutral Latin American, tú.
const esTime = h24('es')
const esLas = (t: number) => `${H(t) === 1 ? 'la' : 'las'} ${esTime(t)}` // "a la 1:00", "a las 16:00"
const esWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: 'hoy', tomorrow: 'mañana', day: t => `el ${fmt('es', t, { weekday: 'long' })}`, date: t => `el ${fmt('es', t, { weekday: 'long' })} ${fmt('es', t, { day: 'numeric', month: 'long' })}` })} a ${esLas(t)}`
const esDe = (w: string) => (w.startsWith('el ') ? `del ${w.slice(3)}` : `de ${w}`) // "del viernes"
const es: Texts = {
  booked: (m, now) => `¡Listo! Te reservé para ${esWhen(m.start, now)}. ¡Nos vemos!`,
  offer: (m, now) => `Puedo darte cita para ${esWhen(m.start, now)}. ¿Te funciona? Responde sí o dime otra hora que te venga bien.`,
  moved: (m, now) => `Listo, cambié tu cita para ${esWhen(m.start, now)}. ¡Nos vemos!`,
  already: (m, now) => `Ya tienes cita ${esWhen(m.start, now)}. ¡Nos vemos!`,
  keep: (m, now) => `Sin problema, tu cita sigue ${esWhen(m.start, now)}.`,
  busy: m => (m.until ? `Estoy con un cliente, te respondo antes de ${esLas(m.until)}.` : 'Ahora no puedo responder, te escribo en un rato.'),
  cancelled: (m, now) => `Listo, cancelé tu cita ${esDe(esWhen(m.start, now))}. Escríbeme cuando quieras para reservar otra.`,
  ownerCancel: (m, now) => `Lo siento, tengo que cancelar tu cita ${esDe(esWhen(m.start, now))}. Escríbeme cuando quieras y buscamos otro horario.`,
  ownerMove: (m, now) => `Cambié tu cita para ${esWhen(m.start, now)}. Si no te funciona, avísame por aquí.`,
  ask: (m, now) =>
    `Hola, ${m.name}. ¿Podríamos cambiar tu cita ${esDe(esWhen(m.from, now))} para ${sameDay(m.from, m.to) ? esLas(m.to) : esWhen(m.to, now)}? Responde sí o dime otra hora que te funcione.`,
  late: m => `¡Perdón! Voy unos ${m.minutes} ${m.minutes === 1 ? 'minuto' : 'minutos'} tarde. Nos vemos a eso de ${esLas(shifted(m))}.`,
  thanks: () => '¡Gracias, nos vemos pronto!',
  gotIt: m => `¡Recibido! ${m.biz} te responde en breve.`,
  pickTime: m => `¡Recibido! ${m.biz} te confirma en breve. O elige un horario que te funcione:`,
  slot: (m, now) => cap(esWhen(m.start, now)),
  picked: (m, now) => `Elegiste ${esWhen(m.start, now)}. ${m.biz} te confirma en breve.`,
  gone: () => 'Ese horario ya se ocupó. Aquí tienes otros:',
  goneNone: m => `Ese horario ya se ocupó y no queda nada libre ese día. ${m.biz} te escribe con otras opciones.`,
  pickClosed: () => 'Esta solicitud ya fue respondida.',
}

// French and Portuguese write times the way people text them: "16h", "16h30".
const hTime = (t: number) => `${H(t)}h${M(t) ? pad(M(t)) : ''}`
const frWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: "aujourd'hui", tomorrow: 'demain', day: t => fmt('fr', t, { weekday: 'long' }), date: t => fmt('fr', t, { weekday: 'long', day: 'numeric', month: 'long' }) })} à ${hTime(t)}`
const fr: Texts = {
  booked: (m, now) => `C'est noté, rendez-vous ${frWhen(m.start, now)}. À bientôt !`,
  offer: (m, now) => `Je peux vous proposer ${frWhen(m.start, now)}. Ça vous va ? Répondez oui, ou proposez-moi un autre horaire.`,
  moved: (m, now) => `C'est fait, votre nouveau rendez-vous : ${frWhen(m.start, now)}. À bientôt !`,
  already: (m, now) => `Vous avez déjà rendez-vous ${frWhen(m.start, now)}. À bientôt !`,
  keep: (m, now) => `Pas de souci, votre rendez-vous reste prévu ${frWhen(m.start, now)}.`,
  busy: m => (m.until ? `Je suis avec un client, je vous réponds avant ${hTime(m.until)}.` : 'Je ne peux pas répondre tout de suite, je reviens vers vous très vite.'),
  cancelled: (m, now) => `C'est fait, votre rendez-vous prévu ${frWhen(m.start, now)} est annulé. Écrivez-moi quand vous voulez pour en reprendre un.`,
  ownerCancel: (m, now) => `Mille excuses, je dois annuler votre rendez-vous prévu ${frWhen(m.start, now)}. Écrivez-moi quand vous voulez pour en reprendre un.`,
  ownerMove: (m, now) => `J'ai déplacé votre rendez-vous, c'est maintenant ${frWhen(m.start, now)}. Si ça ne vous convient pas, répondez-moi ici.`,
  ask: (m, now) =>
    `Bonjour ${m.name}, pourrait-on décaler votre rendez-vous prévu ${frWhen(m.from, now)} ? Je vous propose ${sameDay(m.from, m.to) ? hTime(m.to) : frWhen(m.to, now)}. Répondez oui, ou proposez-moi un autre horaire.`,
  late: m => `Petit retard d'environ ${m.minutes} ${m.minutes === 1 ? 'minute' : 'minutes'}, excusez-moi ! À tout à l'heure, vers ${hTime(shifted(m))}.`,
  thanks: () => 'Merci, à bientôt !',
  gotIt: m => `Bien reçu ! ${m.biz} vous répond très vite.`,
  pickTime: m => `Bien reçu ! ${m.biz} vous confirme très vite. Ou choisissez un horaire qui vous convient :`,
  slot: (m, now) => cap(frWhen(m.start, now)),
  picked: (m, now) => `Vous avez choisi ${frWhen(m.start, now)}. ${m.biz} vous confirme très vite.`,
  gone: () => "Ce créneau vient d'être pris. En voici d'autres :",
  goneNone: m => `Ce créneau vient d'être pris et il n'y a plus rien de libre ce jour-là. ${m.biz} vous proposera d'autres horaires.`,
  pickClosed: () => 'Cette demande a déjà reçu une réponse.',
}

// Portuguese: Brazilian, você. "na sexta-feira às 16h"; `bare` drops the na/no, for "de sexta-feira", "para sexta-feira".
const PT = 'pt-BR'
const ptAs = (t: number) => `${H(t) <= 1 ? 'à' : 'às'} ${hTime(t)}` // "à 1h", "às 16h"
const ptWhen = (t: number, now: number, bare = false) => {
  const wd = `${bare ? '' : [0, 6].includes(new Date(t).getDay()) ? 'no ' : 'na '}${fmt(PT, t, { weekday: 'long' })}`
  return `${onDay(t, now, { today: 'hoje', tomorrow: 'amanhã', day: () => wd, date: t => `${wd}, ${fmt(PT, t, { day: 'numeric', month: 'long' })},` })} ${ptAs(t)}`
}
const pt: Texts = {
  booked: (m, now) => `Prontinho, seu horário está marcado ${ptWhen(m.start, now)}. Até lá!`,
  offer: (m, now) => `Consigo te encaixar ${ptWhen(m.start, now)}. Pode ser? Responda sim ou me diga um horário que funcione para você.`,
  moved: (m, now) => `Pronto, seu horário agora é ${ptWhen(m.start, now)}. Até lá!`,
  already: (m, now) => `Você já tem horário marcado ${ptWhen(m.start, now)}. Até lá!`,
  keep: (m, now) => `Sem problema, seu horário continua ${ptWhen(m.start, now)}.`,
  busy: m => (m.until ? `Estou atendendo agora, te respondo até ${ptAs(m.until)}.` : 'Agora não consigo responder, já te retorno.'),
  cancelled: (m, now) => `Pronto, cancelei seu horário de ${ptWhen(m.start, now, true)}. Quando quiser remarcar, é só me chamar.`,
  ownerCancel: (m, now) => `Desculpe, vou precisar cancelar seu horário de ${ptWhen(m.start, now, true)}. Quando quiser remarcar, é só me chamar.`,
  ownerMove: (m, now) => `Mudei seu horário, agora é ${ptWhen(m.start, now)}. Se não der para você, me avisa aqui.`,
  ask: (m, now) =>
    `Oi, ${m.name}! Podemos mudar seu horário de ${ptWhen(m.from, now, true)} para ${sameDay(m.from, m.to) ? `${H(m.to) <= 1 ? 'a' : 'as'} ${hTime(m.to)}` : ptWhen(m.to, now, true)}? Responda sim ou me diga um horário que funcione para você.`,
  late: m => `Desculpa, vou atrasar uns ${m.minutes} ${m.minutes === 1 ? 'minuto' : 'minutos'}! Te vejo por volta ${H(shifted(m)) <= 1 ? 'da' : 'das'} ${hTime(shifted(m))}.`,
  thanks: () => 'Valeu, até logo!',
  gotIt: m => `Recebido! ${m.biz} já te responde.`,
  pickTime: m => `Recebido! ${m.biz} já confirma. Ou escolha um horário que funcione para você:`,
  slot: (m, now) => cap(ptWhen(m.start, now)),
  picked: (m, now) => `Você escolheu ${ptWhen(m.start, now, true)}. ${m.biz} já confirma.`,
  gone: () => 'Esse horário acabou de ser preenchido. Aqui estão outros:',
  goneNone: m => `Esse horário acabou de ser preenchido e não há outro livre nesse dia. ${m.biz} vai te mandar outras opções.`,
  pickClosed: () => 'Este pedido já foi respondido.',
}

// German: Sie, "16 Uhr" / "16:30 Uhr".
const deTime = (t: number) => `${H(t)}${M(t) ? `:${pad(M(t))}` : ''} Uhr`
const deWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: 'heute', tomorrow: 'morgen', day: t => `am ${fmt('de', t, { weekday: 'long' })}`, date: t => `am ${fmt('de', t, { weekday: 'long' })}, ${fmt('de', t, { day: 'numeric', month: 'long' })},` })} um ${deTime(t)}`
const de: Texts = {
  booked: (m, now) => `Alles klar, Ihr Termin steht: ${deWhen(m.start, now)}. Bis dann!`,
  offer: (m, now) => `Ich hätte ${deWhen(m.start, now)} einen Termin frei. Passt das? Antworten Sie mit Ja oder nennen Sie mir eine Zeit, die Ihnen passt.`,
  moved: (m, now) => `Erledigt, Ihr Termin ist jetzt ${deWhen(m.start, now)}. Bis dann!`,
  already: (m, now) => `Sie haben schon einen Termin ${deWhen(m.start, now)}. Bis dann!`,
  keep: (m, now) => `Kein Problem, Ihr Termin bleibt ${deWhen(m.start, now)}.`,
  busy: m => (m.until ? `Bin gerade bei einem Kunden und melde mich bis ${deTime(m.until)}.` : 'Gerade viel los, ich melde mich bald.'),
  cancelled: (m, now) => `Erledigt, Ihr Termin ${deWhen(m.start, now)} ist abgesagt. Schreiben Sie mir einfach, wenn Sie einen neuen möchten.`,
  ownerCancel: (m, now) => `Es tut mir leid, ich muss Ihren Termin ${deWhen(m.start, now)} absagen. Schreiben Sie mir gern, dann finden wir einen neuen.`,
  ownerMove: (m, now) => `Ich habe Ihren Termin verschoben, er ist jetzt ${deWhen(m.start, now)}. Falls das nicht passt, antworten Sie einfach hier.`,
  ask: (m, now) =>
    `Hallo ${m.name}, könnten wir Ihren Termin ${deWhen(m.from, now)} verschieben? Ginge stattdessen auch ${sameDay(m.from, m.to) ? deTime(m.to) : deWhen(m.to, now)}? Antworten Sie mit Ja oder nennen Sie mir eine Zeit, die Ihnen passt.`,
  late: m => `Ich bin leider etwa ${m.minutes} ${m.minutes === 1 ? 'Minute' : 'Minuten'} später dran, Entschuldigung! Bis gleich, gegen ${deTime(shifted(m))}.`,
  thanks: () => 'Danke, bis bald!',
  gotIt: m => `Angekommen! ${m.biz} meldet sich gleich.`,
  pickTime: m => `Angekommen! ${m.biz} bestätigt gleich. Oder wählen Sie eine passende Zeit:`,
  slot: (m, now) => cap(deWhen(m.start, now)),
  picked: (m, now) => `Sie haben ${deWhen(m.start, now)} gewählt. ${m.biz} bestätigt gleich.`,
  gone: () => 'Diese Zeit ist gerade weg. Hier sind andere:',
  goneNone: m => `Diese Zeit ist gerade weg, und an dem Tag ist nichts anderes mehr frei. ${m.biz} meldet sich mit anderen Zeiten.`,
  pickClosed: () => 'Diese Anfrage wurde schon beantwortet.',
}

// Turkish: siz. "saat 16:00" with no case suffix, which would depend on how the number is read.
const trTime = h24('tr')
const trWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: 'bugün', tomorrow: 'yarın', day: t => fmt('tr', t, { weekday: 'long' }), date: t => fmt('tr', t, { weekday: 'long', day: 'numeric', month: 'long' }) })} saat ${trTime(t)}`
const tr: Texts = {
  booked: (m, now) => `Tamamdır, ${trWhen(m.start, now)} için randevunuzu aldım. Görüşmek üzere!`,
  offer: (m, now) => `Size ${trWhen(m.start, now)} için randevu verebilirim. Uygun mu? Uygunsa evet yazın ya da size uyan bir saat söyleyin.`,
  moved: (m, now) => `Tamamdır, randevunuzu ${trWhen(m.start, now)} olarak değiştirdim. Görüşmek üzere!`,
  already: (m, now) => `Zaten ${trWhen(m.start, now)} için randevunuz var. Görüşmek üzere!`,
  keep: (m, now) => `Sorun değil, randevunuz ${trWhen(m.start, now)} olarak kalıyor.`,
  busy: m => (m.until ? `Şu an bir müşteriyle ilgileniyorum, saat ${trTime(m.until)} gibi size dönerim.` : 'Şu an müsait değilim, en kısa sürede size dönerim.'),
  cancelled: (m, now) => `Tamamdır, ${trWhen(m.start, now)} için olan randevunuzu iptal ettim. Yeni randevu için istediğiniz zaman yazabilirsiniz.`,
  ownerCancel: (m, now) => `Kusura bakmayın, ${trWhen(m.start, now)} için olan randevunuzu iptal etmem gerekiyor. Yeni randevu için istediğiniz zaman yazabilirsiniz.`,
  ownerMove: (m, now) => `Randevunuzu ${trWhen(m.start, now)} olarak değiştirdim. Size uymuyorsa buradan yazmanız yeterli.`,
  ask: (m, now) =>
    `Merhaba ${m.name}, ${trWhen(m.from, now)} için olan randevunuzu ${sameDay(m.from, m.to) ? `saat ${trTime(m.to)}` : trWhen(m.to, now)} olarak değiştirebilir miyiz? Uygunsa evet yazın ya da size uyan bir saat söyleyin.`,
  late: m => `Kusura bakmayın, yaklaşık ${m.minutes} dakika gecikeceğim. Saat ${trTime(shifted(m))} gibi görüşürüz.`,
  thanks: () => 'Teşekkürler, görüşmek üzere!',
  gotIt: m => `Mesajınız alındı, ${m.biz} kısa süre içinde dönecek.`,
  pickTime: m => `Talebiniz alındı, ${m.biz} kısa süre içinde onaylayacak. Ya da size uyan bir saat seçin:`,
  slot: (m, now) => cap(trWhen(m.start, now), 'tr'),
  picked: (m, now) => `Seçiminiz: ${trWhen(m.start, now)}. ${m.biz} kısa süre içinde onaylayacak.`,
  gone: () => 'Bu saat az önce doldu. Diğer seçenekler:',
  goneNone: m => `Bu saat az önce doldu ve o gün başka boş saat yok. ${m.biz} size başka saatler önerecek.`,
  pickClosed: () => 'Bu talebe zaten yanıt verildi.',
}

// Hindi: आप, the 12-hour clock with the part of the day ("शाम 4:00 बजे"), as it is spoken.
const hiTime = (t: number) => `${H(t) < 12 ? 'सुबह' : H(t) < 16 ? 'दोपहर' : H(t) < 20 ? 'शाम' : 'रात'} ${H(t) % 12 || 12}:${pad(M(t))} बजे`
const hiWhen = (t: number, now: number) =>
  `${onDay(t, now, { today: 'आज', tomorrow: 'कल', day: t => `${fmt('hi', t, { weekday: 'long' })} को`, date: t => `${fmt('hi', t, { weekday: 'long' })}, ${fmt('hi', t, { day: 'numeric', month: 'long' })} को` })} ${hiTime(t)}`
const hi: Texts = {
  booked: (m, now) => `आपका अपॉइंटमेंट बुक हो गया है: ${hiWhen(m.start, now)}। मिलते हैं!`,
  offer: (m, now) => `आपके लिए यह समय खाली है: ${hiWhen(m.start, now)}। क्या यह ठीक रहेगा? हाँ लिखें, या अपना सुविधाजनक समय बताएँ।`,
  moved: (m, now) => `आपका अपॉइंटमेंट बदल दिया है, अब ${hiWhen(m.start, now)}। मिलते हैं!`,
  already: (m, now) => `आपका अपॉइंटमेंट पहले से बुक है: ${hiWhen(m.start, now)}। मिलते हैं!`,
  keep: (m, now) => `कोई बात नहीं, आपका अपॉइंटमेंट ${hiWhen(m.start, now)} ही रहेगा।`,
  busy: m => (m.until ? `अभी एक ग्राहक के साथ हूँ, ${hiTime(m.until)} तक आपको जवाब मिल जाएगा।` : 'अभी थोड़ा व्यस्त हूँ, जल्द ही आपको जवाब मिल जाएगा।'),
  cancelled: (m, now) => `आपका ${hiWhen(m.start, now)} वाला अपॉइंटमेंट रद्द कर दिया है। दोबारा बुक करना हो तो कभी भी मैसेज करें।`,
  ownerCancel: (m, now) => `माफ़ कीजिए, मुझे आपका ${hiWhen(m.start, now)} वाला अपॉइंटमेंट रद्द करना पड़ेगा। दोबारा बुक करना हो तो कभी भी मैसेज करें।`,
  ownerMove: (m, now) => `आपका अपॉइंटमेंट बदलकर ${hiWhen(m.start, now)} कर दिया है। अगर यह समय ठीक न हो तो यहीं जवाब दें।`,
  ask: (m, now) =>
    `नमस्ते ${m.name}, क्या आपका ${hiWhen(m.from, now)} वाला अपॉइंटमेंट बदलकर ${sameDay(m.from, m.to) ? hiTime(m.to) : hiWhen(m.to, now)} कर सकते हैं? हाँ लिखें, या अपना सुविधाजनक समय बताएँ।`,
  late: m => `माफ़ कीजिए, मुझे लगभग ${m.minutes} मिनट की देरी होगी। ${hiTime(shifted(m))} के आसपास मिलते हैं।`,
  thanks: () => 'धन्यवाद, जल्द मिलते हैं!',
  gotIt: m => `आपका मैसेज मिल गया, ${m.biz} जल्द ही जवाब देंगे।`,
  pickTime: m => `आपका अनुरोध मिल गया, ${m.biz} जल्द ही पुष्टि करेंगे। या अपनी सुविधा का समय चुनें:`,
  slot: (m, now) => hiWhen(m.start, now),
  picked: (m, now) => `आपने ${hiWhen(m.start, now)} चुना है। ${m.biz} जल्द ही पुष्टि करेंगे।`,
  gone: () => 'यह समय अभी-अभी भर गया। ये रहे दूसरे समय:',
  goneNone: m => `यह समय अभी-अभी भर गया, और उस दिन कोई और समय खाली नहीं है। ${m.biz} आपको दूसरे समय बताएंगे।`,
  pickClosed: () => 'इस अनुरोध का जवाब पहले ही दिया जा चुका है।',
}

// Partial: a message added in English goes out in English until it is translated.
export const TEXTS: Record<Lang, Partial<Texts>> = { en, ar, ru, es, fr, pt, de, tr, uk, hi }

export function say(m: Msg, now = Date.now(), lang?: string): string {
  const f = (TEXTS[toLang(lang)][m.k] ?? en[m.k]) as (m: Msg, now: number) => string
  return f(m, now)
}
