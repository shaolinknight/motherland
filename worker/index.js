// Motherland's Cloudflare Worker. The site itself is still the static files in the repo root (served by
// the ASSETS binding, unchanged). This adds the one thing a phone can't do by itself: send reminder
// notifications at set times (Web Push). Free plan: a cron every 5 minutes and one KV namespace.
//
// API (JSON, same origin only):
//   GET  /api/push/key              → { publicKey }            VAPID key the app subscribes with
//   POST /api/push/device  {id, sub, tz, reminders, summary}   register or update this device
//   POST /api/push/summary {id, summary}                       after practice: what the reminders need
//   POST /api/push/test    {id}                                send a test notification now
//   POST /api/push/delete  {id}                                forget this device
// Only what reminders need is stored: the push subscription, time zone, reminder times, and a small
// summary (day last practised, streak, due-card times, a few course words). No progress, no Sheet data.
import { newVapidKeys, sendPush } from './webpush.js';
import { dueReminders, KINDS } from './schedule.js';

const MAX_DEVICES = 20;
const FORGET_AFTER = 60 * 864e5;   // devices not heard from in 60 days are removed
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com)$/;

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const bad = (msg, status = 400) => json({ ok: false, error: msg }, status);

async function vapid(env) {
  let v = await env.REMINDERS.get('vapid', 'json');
  if (!v) { v = await newVapidKeys(); await env.REMINDERS.put('vapid', JSON.stringify(v)); }
  return v;
}

// ── Validation: everything from the phone is checked and trimmed before it's stored ──
const validId = id => typeof id === 'string' && /^[a-z0-9-]{16,64}$/.test(id);
function validSub(sub) {
  try {
    const u = new URL(sub.endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string'
      && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 60 && sub.endpoint.length < 1000;
  } catch { return false; }
}
function cleanReminders(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 20).filter(r => r && KINDS.includes(r.kind) && /^\d{2}:\d{2}$/.test(r.time) && typeof r.id === 'string' && r.id.length < 40)
    .map(r => ({ id: r.id, kind: r.kind, time: r.time, on: !!r.on, days: (Array.isArray(r.days) ? r.days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7) }));
}
function cleanSummary(s = {}) {
  const str = (x, n) => (typeof x === 'string' ? x.slice(0, n) : '');
  return {
    practiced: /^\d{4}-\d{2}-\d{2}$/.test(s.practiced) ? s.practiced : '',
    streak: Number.isInteger(s.streak) && s.streak >= 0 ? Math.min(s.streak, 100000) : 0,
    due: (Array.isArray(s.due) ? s.due : []).filter(Number.isFinite).slice(0, 500),
    words: (Array.isArray(s.words) ? s.words : []).filter(Array.isArray).slice(0, 31).map(w => [str(w[0], 80), str(w[1], 120)]),
  };
}
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return typeof tz === 'string' && tz.length < 64; } catch { return false; } };

async function api(request, env, path) {
  if (path === '/api/push/key' && request.method === 'GET') return json({ publicKey: (await vapid(env)).publicKey });
  if (request.method !== 'POST') return bad('Not found', 404);
  // Same-origin only: a page on another site can't register or delete devices.
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return bad('Forbidden', 403);
  let body;
  try { body = await request.json(); } catch { return bad('Bad JSON'); }
  if (!validId(body.id)) return bad('Bad device id');
  const key = `dev:${body.id}`;
  const existing = await env.REMINDERS.get(key, 'json');

  if (path === '/api/push/device') {
    if (!validSub(body.sub)) return bad('Bad subscription');
    if (!validTz(body.tz)) return bad('Bad time zone');
    if (!existing) {
      const { keys } = await env.REMINDERS.list({ prefix: 'dev:', limit: MAX_DEVICES + 1 });
      if (keys.length >= MAX_DEVICES) return bad('Too many devices', 429);
    }
    const device = { ...(existing || {}), id: body.id, sub: { endpoint: body.sub.endpoint, keys: { p256dh: body.sub.keys.p256dh, auth: body.sub.keys.auth } },
      tz: body.tz, reminders: cleanReminders(body.reminders), summary: cleanSummary(body.summary), sent: existing?.sent || {}, seen: Date.now() };
    await env.REMINDERS.put(key, JSON.stringify(device));
    return json({ ok: true });
  }
  if (!existing) return bad('Unknown device', 404);
  if (path === '/api/push/summary') {
    await env.REMINDERS.put(key, JSON.stringify({ ...existing, summary: cleanSummary(body.summary), seen: Date.now() }));
    return json({ ok: true });
  }
  if (path === '/api/push/test') {
    const status = await sendPush(existing.sub, JSON.stringify({ title: 'Chào bạn!', body: 'Reminders are on. They’ll arrive like this.', url: '#/settings/reminders', tag: 'test' }), await vapid(env), env.APP_URL || new URL(request.url).origin);
    if (status === 404 || status === 410) { await env.REMINDERS.delete(key); return bad('This device’s notification permission has expired. Turn reminders on again.', 410); }
    return json({ ok: status >= 200 && status < 300, status });
  }
  if (path === '/api/push/delete') { await env.REMINDERS.delete(key); return json({ ok: true }); }
  return bad('Not found', 404);
}

// Every 5 minutes: send whatever is due, mark it sent for the day, drop dead or forgotten devices.
export async function runSchedule(env, now = Date.now(), fetchFn = fetch) {
  const { keys } = await env.REMINDERS.list({ prefix: 'dev:' });
  let sent = 0;
  for (const { name } of keys) {
    const device = await env.REMINDERS.get(name, 'json');
    if (!device) continue;
    if (now - (device.seen || 0) > FORGET_AFTER) { await env.REMINDERS.delete(name); continue; }
    const picks = dueReminders(device, now);
    if (!picks.length) continue;
    let gone = false;
    for (const p of picks) {
      device.sent = { ...(device.sent || {}), [p.reminder.id]: p.date };
      if (!p.msg || gone) continue;
      const status = await sendPush(device.sub, JSON.stringify({ ...p.msg, tag: p.reminder.kind }), await vapid(env), env.APP_URL, { fetchFn });
      if (status === 404 || status === 410) gone = true; else if (status >= 200 && status < 300) sent++;
    }
    if (gone) await env.REMINDERS.delete(name); else await env.REMINDERS.put(name, JSON.stringify(device));
  }
  return sent;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/push/')) {
      try { return await api(request, env, path); } catch (e) { return bad('Server error', 500); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSchedule(env, event.scheduledTime));
  },
};
