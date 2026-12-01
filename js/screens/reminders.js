// Settings › Reminders: turn notifications on, and add, time and switch individual reminders.
import * as N from '../notify.js';
import { $, $$, esc, toast } from '../util.js';
import { icon } from '../icons.js';
import { sheet, undoToast } from '../ui.js';
import { isPreview } from '../demo.js';

const DAYS = [['S', 'Sunday'], ['M', 'Monday'], ['T', 'Tuesday'], ['W', 'Wednesday'], ['T', 'Thursday'], ['F', 'Friday'], ['S', 'Saturday']];
const TIME = { practice: '08:00', reviews: '12:00', streak: '20:00', word: '09:00' };
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
const fmt = hm => { const [h, m] = hm.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };

export function remindersLine() {
  const p = N.load();
  if (!p.enabled) return 'Off';
  const on = p.reminders.filter(r => r.on);
  return on.length ? `${on.length} on · ${on.map(r => fmt(r.time)).slice(0, 2).join(', ')}${on.length > 2 ? '…' : ''}` : 'All paused';
}

function body() {
  const p = N.load();
  if (isPreview()) return '<p class="muted small">Reminders are off on preview links, so test data never sends you notifications.</p>';
  if (!N.supported() || (isIOS() && !N.installed())) {
    return isIOS() ? `<p class="muted small">iPhone only sends notifications to apps on the Home Screen. In Safari, tap Share › <b>Add to Home Screen</b>, open Motherland from there, and turn reminders on here.</p>`
      : '<p class="muted small">This browser can’t show notifications.</p>';
  }
  if (N.permission() === 'denied') return '<p class="muted small">Notifications are turned off for Motherland. Turn them on in iPhone <b>Settings › Notifications › Motherland</b>, then come back here.</p>';
  if (!p.enabled) {
    return `<p class="muted small">Get a nudge at the times you choose: a daily lesson, reviews when cards are waiting, a streak saver in the evening, or a word of the day. Each can be switched on and off.</p>
      <button class="btn primary rem-enable">Turn on reminders</button>`;
  }
  return `<ul class="rem-list">${p.reminders.map(r => { const k = N.KINDS[r.kind]; return `
    <li class="rem-row${r.on ? '' : ' off'}" data-id="${esc(r.id)}">
      <label class="switch"><span class="grow"><b>${k.name}</b><small class="muted">${k.hint}</small></span><input type="checkbox" class="rem-toggle" ${r.on ? 'checked' : ''}></label>
      <div class="rem-when">
        <input type="time" class="rem-time" value="${esc(r.time)}" aria-label="Time for ${k.name}">
        <span class="grow"></span>
        <button class="icon-btn rem-del" aria-label="Delete this ${k.name} reminder">${icon('x')}</button>
      </div>
      <div class="rem-days" role="group" aria-label="Days for ${k.name}">${DAYS.map(([d, full], i) => `<button class="rem-day${r.days.includes(i) ? ' on' : ''}" data-d="${i}" aria-pressed="${r.days.includes(i)}" aria-label="${full}">${d}</button>`).join('')}</div>
    </li>`; }).join('')}</ul>
    ${p.reminders.length ? '' : '<p class="muted small">No reminders yet.</p>'}
    <div class="btn-row"><button class="btn ghost small rem-add">+ Add reminder</button><button class="btn ghost small rem-test">Send a test</button></div>
    <button class="btn danger small wide rem-off">Turn off reminders</button>`;
}

export const remindersSection = open => `
    <details class="card set-sec" name="settings" data-sec="reminders" ${open ? 'open' : ''}>
      <summary><span class="set-ico" aria-hidden="true">${icon('bell')}</span><span class="grow"><b>Reminders</b><small class="muted">${esc(remindersLine())}</small></span><span class="set-chev" aria-hidden="true">${icon('chevron')}</span></summary>
      <div class="set-body rem-body">${body()}</div>
    </details>`;

// Wire the section. `redraw` re-renders Settings with this section open.
export function wireReminders(root, redraw) {
  const sec = $('[data-sec="reminders"]', root);
  if (!sec) return;
  const save = async list => {
    try { await N.setReminders(list); } catch (e) { toast(e.message, 4500); }
    redraw();
  };
  const edit = (id, fn) => save(N.load().reminders.map(r => (r.id === id ? fn({ ...r }) : r)));
  $('.rem-enable', sec)?.addEventListener('click', async e => {
    e.currentTarget.disabled = true; e.currentTarget.textContent = 'Turning on…';
    try { await N.enable(); toast('Reminders on 🔔'); } catch (err) { toast(err.message, 5000); }
    redraw();
  });
  $('.rem-off', sec)?.addEventListener('click', async () => { await N.disable(); toast('Reminders off'); redraw(); });
  $('.rem-test', sec)?.addEventListener('click', async e => {
    e.currentTarget.disabled = true;
    try { await N.sendTest(); toast('Sent. It should arrive in a few seconds.'); } catch (err) { toast(err.message, 4500); }
    redraw();
  });
  $('.rem-add', sec)?.addEventListener('click', async () => {
    const kind = await sheet({ title: 'Add a reminder', menu: true, actions: [
      ...Object.entries(N.KINDS).map(([k, v]) => ({ label: v.name, value: k, icon: { practice: 'book', reviews: 'cards', streak: 'bolt', word: 'speaker' }[k] })),
      { label: 'Cancel', value: null }] });
    if (kind) save([...N.load().reminders, { id: Math.random().toString(36).slice(2, 10), kind, time: TIME[kind], days: [0, 1, 2, 3, 4, 5, 6], on: true }]);
  });
  $$('.rem-row', sec).forEach(row => {
    const id = row.dataset.id;
    $('.rem-toggle', row).onchange = e => edit(id, r => ({ ...r, on: e.target.checked }));
    $('.rem-time', row).onchange = e => { if (/^\d{2}:\d{2}$/.test(e.target.value)) edit(id, r => ({ ...r, time: e.target.value })); };
    $$('.rem-day', row).forEach(b => b.onclick = () => edit(id, r => {
      const d = +b.dataset.d, days = r.days.includes(d) ? r.days.filter(x => x !== d) : [...r.days, d].sort();
      return { ...r, days };
    }));
    $('.rem-del', row).onclick = async () => {
      const before = N.load().reminders;
      await save(before.filter(r => r.id !== id));
      undoToast('Reminder deleted', () => { N.setReminders(before).catch(() => {}); setTimeout(redraw, 0); });
    };
  });
}
