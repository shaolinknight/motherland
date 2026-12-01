// Which reminders a device should get right now, and what they say. Pure (no I/O), so it's unit-tested
// in tools/test-worker.mjs.
//
// Device record (stored by index.js):
//   { id, sub, tz, reminders: [{ id, kind, time: 'HH:MM', days: [0-6, Sunday = 0], on }],
//     summary: { practiced: 'YYYY-MM-DD' (local day of the last session), streak, due: [due times, ms],
//                words: [[vi, en], …] }, sent: { [reminderId]: 'YYYY-MM-DD' }, seen }
//
// Vietnamese in messages comes only from the app itself: the greetings Home already uses and course
// words the phone sends (never text written here).

export const KINDS = ['practice', 'reviews', 'streak', 'word'];
export const WINDOW_MIN = 30;   // a reminder can still go out this long after its time (cron runs every 5 min)

export function localParts(now, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute, hour: +p.hour,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

const toMin = hm => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const greeting = hour => (hour < 11 ? 'Chào buổi sáng!' : hour < 18 ? 'Chào buổi chiều!' : 'Chào buổi tối!');
const dayNumber = date => Math.floor(Date.parse(`${date}T00:00:00Z`) / 864e5);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// The message for one reminder, or null when it should be skipped this time.
export function message(kind, device, now, local) {
  const s = device.summary || {};
  const practicedToday = s.practiced === local.date;
  const words = (s.words || []).filter(w => Array.isArray(w) && w[0] && w[1]);
  const word = words.length ? words[dayNumber(local.date) % words.length] : null;
  const due = (s.due || []).filter(t => t <= now).length;
  if (kind === 'practice') {
    if (practicedToday) return null;
    return { title: greeting(local.hour), body: `Time for today’s lesson.${word ? ` Word of the day: ${word[0]} (${word[1]})` : ''}`, url: '#/home' };
  }
  if (kind === 'reviews') {
    if (!due) return null;
    return { title: greeting(local.hour), body: `${plural(due, 'card')} ready to review. Right before you forget is when it sticks.`, url: '#/review' };
  }
  if (kind === 'streak') {
    if (practicedToday || !s.streak) return null;
    return { title: `🔥 ${s.streak}-day streak`, body: 'A few minutes today keeps it going.', url: '#/home' };
  }
  if (kind === 'word') {
    if (!word) return null;
    return { title: 'Word of the day', body: `${word[0]} · ${word[1]}`, url: '#/home' };
  }
  return null;
}

// [{ reminder, msg }] to send now. A reminder fires once per local day, in the window after its time.
export function dueReminders(device, now) {
  const local = localParts(now, device.tz);
  const out = [];
  for (const r of device.reminders || []) {
    if (!r.on || !KINDS.includes(r.kind) || !(r.days || []).includes(local.weekday)) continue;
    const at = toMin(r.time);
    if (!(local.minutes >= at && local.minutes < at + WINDOW_MIN)) continue;
    if ((device.sent || {})[r.id] === local.date) continue;
    const msg = message(r.kind, device, now, local);
    out.push({ reminder: r, msg, date: local.date });   // msg null = skipped today (still marked, so it isn't re-checked)
  }
  return out;
}
