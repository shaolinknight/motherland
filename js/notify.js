// Reminder notifications for this device. The worker (worker/index.js) sends them at the set times;
// this module turns them on, keeps the worker's copy of the reminder times up to date, and tells it
// what the reminders need (the day you last practised, streak, due-card times, a few course words).
//
// Stored under its own key, not in the synced state: each device has its own push subscription and
// its own times, so reminders never double up between an iPhone and an iPad.
import * as S from './store.js';
import * as C from './course.js';
import { isHidden } from './srs.js';
import { dayKey } from './util.js';

const KEY = 'motherland.push';
export const KINDS = {
  practice: { name: 'Daily practice', hint: 'Skipped if you’ve already practised that day.' },
  reviews: { name: 'Reviews due', hint: 'Only when cards are waiting, with the count.' },
  streak: { name: 'Streak saver', hint: 'Only if you haven’t practised yet that day.' },
  word: { name: 'Word of the day', hint: 'A word from the course and its meaning.' },
};
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const uid = () => Math.random().toString(36).slice(2, 10);
export const defaults = () => [
  { id: uid(), kind: 'practice', time: '08:00', days: EVERY_DAY, on: true },
  { id: uid(), kind: 'streak', time: '20:00', days: EVERY_DAY, on: true },
  { id: uid(), kind: 'reviews', time: '12:00', days: EVERY_DAY, on: false },
  { id: uid(), kind: 'word', time: '09:00', days: EVERY_DAY, on: false },
];

export function load() {
  try { return { enabled: false, reminders: [], ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { enabled: false, reminders: [] }; }
}
function save(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode: reminders just won't persist */ } }

export const supported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// iPhone only allows notifications for web apps opened from the Home Screen.
export const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
export const permission = () => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
const onPreview = () => /-motherland\.[^.]+\.workers\.dev$/.test(location.hostname);

async function post(path, body) {
  const res = await fetch(`/api/push/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `The reminder service answered ${res.status}`);
  return data;
}

// What the worker needs to word and skip reminders. Kept small; no progress beyond this leaves the phone.
export function summary(now = Date.now()) {
  const st = S.get(), today = dayKey();
  const days = Object.entries(st.days || {}).filter(([, d]) => (d.xp || 0) > 0 || (d.ms || 0) > 0).map(([k]) => k).sort();
  const cards = C.cards();
  const due = Object.values(cards).filter(c => c && c.due && !c.suspended).map(c => Math.max(c.due, isHidden(c, now) ? c.buriedUntil : 0)).sort((a, b) => a - b).slice(0, 500);
  const learned = C.seenItems().filter(i => i.kind === 'word');
  const pool = (learned.length >= 7 ? learned : C.words());
  const words = [...pool].sort(() => Math.random() - 0.5).slice(0, 31).map(i => [i.vi, i.en]);
  return { practiced: days.includes(today) ? today : (days.at(-1) || ''), streak: S.streak(), due, words };
}

async function register(p, sub) {
  await post('device', { id: p.id, sub: sub.toJSON(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, reminders: p.reminders, summary: summary() });
  p.lastSummary = Date.now(); save(p);
}

// Turn reminders on: ask permission (must follow a tap), subscribe, and register this device.
export async function enable() {
  if (onPreview()) throw new Error('Reminders are off on preview links.');
  if (!supported()) throw new Error('This browser can’t show notifications.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications aren’t allowed. Turn them on in iPhone Settings › Notifications › Motherland.');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch('/api/push/key')).json();
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((publicKey.length + 3) % 4)), c => c.charCodeAt(0));
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const p = load();
  p.id ||= crypto.randomUUID();
  if (!p.reminders.length) p.reminders = defaults();
  p.enabled = true;
  await register(p, sub);
  return p;
}

export async function disable() {
  const p = load();
  try { if (p.id) await post('delete', { id: p.id }); } catch { /* offline: the worker drops it after 60 days */ }
  try { await (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.unsubscribe(); } catch { /* already gone */ }
  p.enabled = false; save(p);
}

// Save reminder changes here and on the worker.
export async function setReminders(reminders) {
  const p = load(); p.reminders = reminders; save(p);
  if (!p.enabled) return;
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (!sub) throw new Error('Notification permission was removed. Turn reminders on again.');
  await register(p, sub);
}

export const sendTest = () => post('test', { id: load().id });

// After practice (and at launch): refresh what the worker knows, at most every 10 minutes unless forced.
let pending = 0;
export function pushSummary({ force = false } = {}) {
  const p = load();
  if (!p.enabled || !p.id || onPreview() || !navigator.onLine) return;
  if (!force && Date.now() - (p.lastSummary || 0) < 10 * 60000) return;
  clearTimeout(pending);
  pending = setTimeout(() => post('summary', { id: p.id, summary: summary() }).then(() => { p.lastSummary = Date.now(); save(p); }).catch(() => {}), 1500);
}
