// Tests for the reminders worker (worker/): push encryption, VAPID, the schedule, the API and the cron.
// Run with `npm test` (after test-logic.mjs). Node's Web Crypto stands in for the Worker's.
import assert from 'node:assert/strict';
import { encrypt, vapidAuth, newVapidKeys, b64u, unb64u } from '../worker/webpush.js';
import { localParts, dueReminders, message } from '../worker/schedule.js';
import worker, { runSchedule } from '../worker/index.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('✓', name); };
const enc = new TextEncoder(), dec = new TextDecoder();
const hkdf = async (salt, ikm, info, bytes) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bytes * 8));
const cat = (...p) => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };

// The phone's side (RFC 8291), written from the spec independently of worker/webpush.js.
async function makeUA() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, pub, auth, sub: { endpoint: 'https://web.push.apple.com/QAbc123', keys: { p256dh: b64u(pub), auth: b64u(auth) } } };
}
async function uaDecrypt(ua, body) {
  const salt = body.slice(0, 16), rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0), idlen = body[20];
  const asPub = body.slice(21, 21 + idlen), cipher = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.kp.privateKey, 256));
  const ikm = await hkdf(ua.auth, shared, cat(enc.encode('WebPush: info\0'), ua.pub, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16), nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher));
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter'); assert.equal(rs, 4096); assert.equal(idlen, 65);
  return dec.decode(plain.slice(0, -1));
}

// ── Crypto ──
await t('push payload decrypts on the phone side (RFC 8291 aes128gcm)', async () => {
  const ua = await makeUA();
  const msg = JSON.stringify({ title: 'Chào buổi sáng!', body: 'Time for today’s lesson. Word of the day: dầu ăn (cooking oil)' });
  assert.equal(await uaDecrypt(ua, await encrypt(ua.sub, msg)), msg);
});
await t('VAPID: signed JWT verifies with the public key; audience is the push service origin', async () => {
  const v = await newVapidKeys();
  const h = await vapidAuth('https://web.push.apple.com/QAbc123', v, 'https://motherland.liet-brandon.workers.dev');
  const [, jwt, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, v.publicKey); assert.equal(unb64u(k).length, 65);
  const [hd, cl, sig] = jwt.split('.');
  const claims = JSON.parse(dec.decode(unb64u(cl)));
  assert.equal(claims.aud, 'https://web.push.apple.com'); assert.ok(claims.exp > Date.now() / 1000);
  const pub = await crypto.subtle.importKey('raw', unb64u(v.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64u(sig), enc.encode(`${hd}.${cl}`)));
});

// ── Schedule ──
const LA = 'America/Los_Angeles';
const at = (iso) => Date.parse(iso);   // UTC instant
await t('local time follows the device time zone', async () => {
  const p = localParts(at('2026-12-01T16:05:00Z'), LA);   // 08:05 in Los Angeles, a Tuesday
  assert.deepEqual([p.date, p.minutes, p.weekday], ['2026-12-01', 8 * 60 + 5, 2]);
});
const dev = (over = {}) => ({ id: 'd', tz: LA, sent: {}, reminders: [{ id: 'r1', kind: 'practice', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], on: true }],
  summary: { practiced: '', streak: 16, due: [], words: [['dầu ăn', 'cooking oil'], ['tóc quăn', 'curly hair']] }, ...over });
await t('a reminder fires in its 30-minute window, once a day, on its days only', async () => {
  assert.equal(dueReminders(dev(), at('2026-12-01T15:55:00Z')).length, 0, 'before');
  assert.equal(dueReminders(dev(), at('2026-12-01T16:05:00Z')).length, 1, 'in window');
  assert.equal(dueReminders(dev(), at('2026-12-01T16:31:00Z')).length, 0, 'after the window');
  assert.equal(dueReminders(dev({ sent: { r1: '2026-12-01' } }), at('2026-12-01T16:05:00Z')).length, 0, 'already sent today');
  assert.equal(dueReminders(dev({ reminders: [{ id: 'r1', kind: 'practice', time: '08:00', days: [1], on: true }] }), at('2026-12-01T16:05:00Z')).length, 0, 'not a Tuesday reminder');
  assert.equal(dueReminders(dev({ reminders: [{ id: 'r1', kind: 'practice', time: '08:00', days: [2], on: false }] }), at('2026-12-01T16:05:00Z')).length, 0, 'off');
});
await t('messages: practice and streak skip after practice; reviews only with cards due; words from the course', async () => {
  const now = at('2026-12-01T16:05:00Z'), local = localParts(now, LA);
  const m = message('practice', dev(), now, local);
  assert.equal(m.title, 'Chào buổi sáng!'); assert.match(m.body, /Word of the day: (dầu ăn|tóc quăn)/);
  assert.equal(message('practice', dev({ summary: { practiced: '2026-12-01', streak: 3 } }), now, local), null);
  assert.equal(message('streak', dev({ summary: { practiced: '2026-12-01', streak: 3 } }), now, local), null);
  assert.match(message('streak', dev(), now, local).title, /16-day streak/);
  assert.equal(message('reviews', dev(), now, local), null, 'nothing due');
  assert.match(message('reviews', dev({ summary: { due: [now - 1000, now - 5, now + 1e7] } }), now, local).body, /^2 cards ready/);
  assert.match(message('word', dev(), now, local).body, / · /);
  assert.equal(message('word', dev({ summary: {} }), now, local), null, 'no words, no word of the day');
});

// ── API and cron, with an in-memory KV ──
function memKV() {
  const m = new Map();
  return { m, async get(k, type) { const v = m.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
    async list({ prefix = '', limit } = {}) { const keys = [...m.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })); return { keys: limit ? keys.slice(0, limit) : keys }; } };
}
const env = { REMINDERS: memKV(), APP_URL: 'https://motherland.liet-brandon.workers.dev', ASSETS: { fetch: async () => new Response('asset') } };
const call = (path, body, headers = {}) => worker.fetch(new Request(`https://motherland.liet-brandon.workers.dev${path}`, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: 'https://motherland.liet-brandon.workers.dev', ...headers } } : {}), env);
const ua = await makeUA();
const ID = 'abcdef0123456789abcd';
await t('API: key is created once and stays the same', async () => {
  const a = await (await call('/api/push/key')).json(), b = await (await call('/api/push/key')).json();
  assert.equal(a.publicKey, b.publicKey); assert.equal(unb64u(a.publicKey).length, 65);
});
await t('API: register checks the id, subscription host, time zone and cleans reminders', async () => {
  assert.equal((await call('/api/push/device', { id: 'short', sub: ua.sub, tz: LA })).status, 400);
  assert.equal((await call('/api/push/device', { id: ID, sub: { ...ua.sub, endpoint: 'https://evil.example/x' }, tz: LA })).status, 400);
  assert.equal((await call('/api/push/device', { id: ID, sub: ua.sub, tz: 'Mars/Base' })).status, 400);
  assert.equal((await call('/api/push/device', { id: ID, sub: ua.sub, tz: LA }, { Origin: 'https://evil.example' })).status, 403, 'other sites');
  const r = await call('/api/push/device', { id: ID, sub: ua.sub, tz: LA, reminders: [{ id: 'r1', kind: 'practice', time: '08:00', days: [2, 9], on: true }, { id: 'x', kind: 'spam', time: '1', days: [] }], summary: { streak: 16, words: [['dầu ăn', 'cooking oil']], due: [1, 'x'] } });
  assert.equal(r.status, 200);
  const d = JSON.parse(env.REMINDERS.m.get(`dev:${ID}`));
  assert.equal(d.reminders.length, 1); assert.deepEqual(d.reminders[0].days, [2]); assert.deepEqual(d.summary.due, [1]);
});
await t('API: assets still come from the static files', async () => {
  assert.equal(await (await worker.fetch(new Request('https://motherland.liet-brandon.workers.dev/index.html'), env)).text(), 'asset');
});
await t('cron: sends due reminders, marks them sent, and the phone can read them', async () => {
  const bodies = [];
  const fakePush = async (url, init) => { bodies.push({ url, init }); return new Response(null, { status: 201 }); };
  const now = at('2026-12-01T16:05:00Z');
  assert.equal(await runSchedule(env, now, fakePush), 1);
  assert.equal(bodies[0].url, ua.sub.endpoint); assert.match(bodies[0].init.headers.Authorization, /^vapid t=/);
  const msg = JSON.parse(await uaDecrypt(ua, bodies[0].init.body));
  assert.equal(msg.title, 'Chào buổi sáng!'); assert.equal(msg.tag, 'practice');
  assert.equal(await runSchedule(env, now + 5 * 60000, fakePush), 0, 'once a day');
});
await t('cron: a gone subscription (410) removes the device; forgotten devices are dropped', async () => {
  const d = JSON.parse(env.REMINDERS.m.get(`dev:${ID}`)); d.sent = {}; env.REMINDERS.m.set(`dev:${ID}`, JSON.stringify(d));
  await runSchedule(env, at('2026-12-08T16:05:00Z'), async () => new Response(null, { status: 410 }));   // the next Tuesday
  assert.ok(!env.REMINDERS.m.has(`dev:${ID}`));
  env.REMINDERS.m.set('dev:old0000000000000000', JSON.stringify({ ...dev(), seen: 0 }));
  await runSchedule(env, Date.now(), async () => new Response(null, { status: 201 }));
  assert.ok(!env.REMINDERS.m.has('dev:old0000000000000000'));
});
console.log(`\n${n} worker tests passed`);
