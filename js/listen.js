// "Can't listen right now": a lesson can ask before it starts, and any listening question has a
// button for it. Listening then stays off for an hour (long enough for a commute or a meeting,
// short enough that it never silently drops listening practice for good).
//
// Stored under its own key, not in the synced state: whether you can listen depends on where this
// device is right now, so an iPhone on the bus shouldn't mute the iPad at home.
const KEY = 'motherland.listen';
export const OFF_FOR = 60 * 60000;
const ASK_AGAIN = 60 * 60000;   // after a "yes", don't ask again for an hour either

function load() {
  try { return { ask: true, offUntil: 0, askedAt: 0, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ask: true, offUntil: 0, askedAt: 0 }; }
}
function save(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode: just ask next time */ } }

export const listeningOff = (now = Date.now()) => load().offUntil > now;
export const offUntil = () => load().offUntil;
export const offUntilLabel = () => new Date(offUntil()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const askBeforeLessons = () => load().ask !== false;
export function setAsk(on) { save({ ...load(), ask: !!on }); }

// Ask only if the setting is on, listening isn't already off, and you weren't just asked.
export function shouldAsk(now = Date.now()) {
  const p = load();
  return p.ask !== false && !(p.offUntil > now) && now - (p.askedAt || 0) >= ASK_AGAIN;
}
export function answered(canListen, now = Date.now()) {
  save({ ...load(), askedAt: now, offUntil: canListen ? 0 : now + OFF_FOR });
}
export const turnOff = (now = Date.now()) => answered(false, now);
export function turnOn() { save({ ...load(), offUntil: 0 }); }
