// Feature checks: one focused scenario per feature, each in a fresh browser profile. These started as
// one-off checks while building each feature; they live here so later changes can't quietly break them.
//   node tools/qa-features.mjs            (BROWSER=webkit|chromium, CHROME_PATH=… as for qa.mjs)
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, webkit } from 'playwright';
import { ensureServer } from './serve.mjs';
import { watchdog } from './watchdog.mjs';

const engine = (process.env.BROWSER || 'webkit') === 'chromium' ? chromium : webkit;
// Chromium's full build in headless mode, not the default headless shell: the shell can't show
// notifications (it reports permission "denied" whatever is granted), which the Reminders check needs.
const launchOpts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] }
  : engine === chromium ? { channel: 'chromium' } : {};
const require = createRequire(import.meta.url);
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const server = await ensureServer(8123);
const BASE = 'http://localhost:8123/';
const fails = [];
fs.mkdirSync('test-results', { recursive: true });
let passed = 0;
const ok = (cond, name, detail = '') => { if (cond) { passed++; console.log('✓', name); } else { fails.push(`${name}${detail ? ` (${detail})` : ''}`); console.log('✗', name, detail); } };

// Fake Vietnamese voice (works in WebKit too, where speechSynthesis can't be redefined).
const fakeSpeech = () => {
  // Lessons would first ask "Can you listen right now?" (its own check in qa-features); skip it elsewhere.
  try { if (!localStorage.getItem('motherland.listen')) localStorage.setItem('motherland.listen', '{"ask":false}'); } catch { /* storage blocked */ }
  const voices = [{ name: 'Linh', lang: 'vi-VN', voiceURI: 'x', default: false, localService: true }];
  const fake = { getVoices: () => voices, speak(u) { setTimeout(() => u.onend && u.onend(), 20); }, cancel() {}, addEventListener() {} };
  try { Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true }); } catch { /* WebKit */ }
  if (window.speechSynthesis && window.speechSynthesis !== fake) for (const k of Object.keys(fake)) { try { Object.defineProperty(window.speechSynthesis, k, { value: fake[k], configurable: true }); } catch { /* ignore */ } }
  try { window.SpeechSynthesisUtterance = function (t) { this.text = t; }; } catch { /* ignore */ }
};

watchdog('qa:features', 12);
const browser = await engine.launch(launchOpts);
async function scenario(name, fn, ctxOpts = {}, { allowErrors = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, ...ctxOpts });
  await ctx.addInitScript(fakeSpeech);
  const p = await ctx.newPage(); const errs = [];
  // WebKit logs a request cancelled by a reload (often the sw.js update check) as an error; it isn't one.
  const real = t => !/sw\.js due to access control checks/.test(t);
  p.on('pageerror', e => real(e.message) && errs.push(e.message)); p.on('console', m => m.type() === 'error' && real(m.text()) && errs.push(m.text()));
  console.log(`\n— ${name}`);
  try { await fn(p); } catch (e) {
    const why = e.message.split('\n').filter(l => l.trim()).slice(0, 8).join(' / ');   // includes "waiting for locator(...)" and why
    // A picture of the moment it got stuck (CI uploads test-results/ when a run fails).
    await p.screenshot({ path: `test-results/crash-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.png` }).catch(() => {});
    fails.push(`${name}: crashed: ${why}`); console.log('✗ crashed:', why);
  }
  if (!allowErrors) ok(!errs.length, `${name}: no console errors`, errs.slice(0, 2).join(' | '));
  await ctx.close();
}
const seed = (p, fn, arg) => p.evaluate(fn, arg);
const swipe = (p, fromX = 6, dist = 140) => p.evaluate(({ fromX, dist }) => {
  // Plain events carrying touch points: WebKit doesn't allow `new Touch()` outside a real touch screen.
  const t = (type, x) => {
    const touch = { identifier: 7, target: document.body, clientX: x, clientY: 400 };
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(ev, { touches: { value: type === 'touchend' ? [] : [touch] }, changedTouches: { value: [touch] } });
    document.dispatchEvent(ev);
  };
  t('touchstart', fromX); for (let i = 1; i <= 7; i++) t('touchmove', fromX + (dist * i) / 7); t('touchend', fromX + dist);
}, { fromX, dist });
const dueCards = async ({ unit, n }) => { const C = await import('/js/course.js'); const S = await import('/js/store.js'); C.unitItems(unit).slice(0, n).forEach(i => { C.cards()[i.id] = { reps: 1, ivl: 1, ease: 2.5, due: 0, lapses: 0, seen: Date.now() - 864e5, last: Date.now() - 864e5 }; }); S.saveNow(); };

await scenario('Flashcards flip both ways, grades appear', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  await seed(p, async () => { const C = await import('/js/course.js'); const S = await import('/js/store.js'); C.unitItems('u03').slice(0, 6).forEach(i => { C.cards()[i.id] = { reps: 1, ivl: 1, ease: 2.5, due: 0, lapses: 0, seen: Date.now() - 864e5, last: Date.now() - 864e5 }; }); S.saveNow(); });
  await p.reload(); await p.click('.do-flash'); await p.waitForSelector('.flip-card');
  const st = () => p.evaluate(() => ({ f: document.querySelector('.flip-card').classList.contains('flipped'), g: !!document.querySelector('.grades') }));
  await p.mouse.click(196, 140); await p.waitForTimeout(500); const a = await st();
  await p.mouse.click(196, 500); await p.waitForTimeout(500); const b = await st();
  ok(a.f && a.g && !b.f && b.g, 'tap anywhere flips, tap again flips back', JSON.stringify([a, b]));
  const h = await p.$eval('.grades .g2', e => e.getBoundingClientRect().height);
  ok(h >= 60, 'grade buttons are big', `${h}px`);
  await p.click('.grades .g2'); await p.waitForTimeout(300);
  ok(!(await st()).g, 'next card starts on its front');
});

await scenario('Review planner: week chart and daily limit', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  await seed(p, dueCards, { unit: 'u03', n: 6 });
  await seed(p, async () => { const S = await import('/js/store.js'); S.settings().reviewCap = 50; S.day().rev = 47; S.saveNow(); });
  await p.reload(); await p.evaluate(() => { location.hash = '#/review'; }); await p.waitForSelector('.week-plan');
  const r = await p.evaluate(async () => ({
    due: document.querySelector('.stats3 .stat b').textContent, note: document.querySelector('.cap-note')?.textContent || '',
    today: document.querySelector('.wp-bars .today .wp-n').textContent, steps: (await import('/js/exercises.js')).flashSteps().length,
  }));
  ok(r.due === '3' && r.steps === 3, 'the limit caps due-now and the flashcard session', JSON.stringify(r));
  ok(/3 more waiting/.test(r.note), 'says how many wait for tomorrow', r.note);
  ok(r.today === '6', 'the week chart still shows everything due today', r.today);
  await p.click('[data-mode="flash"]'); await p.waitForSelector('.flip-card');
  await p.mouse.click(196, 300); await p.waitForSelector('.grades'); await p.click('.grades .g2'); await p.waitForTimeout(300);
  ok(await p.evaluate(async () => (await import('/js/store.js')).day().rev) === 48, 'grading a due card counts toward the limit');
});

await scenario('Question and answers in the middle; feedback never moves them', async p => {
  await p.goto(BASE + '#/unit/u03'); await p.click('.learn-new'); await p.waitForSelector('.session');
  // Step until a multiple-choice question with a word prompt (skip intros and other exercise types).
  for (let i = 0; i < 20 && !(await p.$('.options .option') && await p.$('.s-body .prompt, .s-body .vi.big, .s-body .en-prompt')); i++) {
    if (await p.$('.options .option')) { await p.click('.options .option'); await p.waitForTimeout(200); await p.click('.s-foot .next').catch(() => {}); }
    else await p.click('.s-foot .btn.primary').catch(() => {});
    await p.waitForTimeout(250);
  }
  await p.waitForTimeout(400);
  const at = () => p.evaluate(() => { const pr = document.querySelector('.s-body > :first-child').getBoundingClientRect(); const o = document.querySelector('.options').getBoundingClientRect(); return { top: Math.round(pr.top), ob: Math.round(o.bottom), ot: Math.round(o.top), h: innerHeight }; });
  const r = await at();
  ok(r.top > r.h / 6 - 40 && r.ob < r.h * 5 / 6 + 40, 'question + answers sit in the middle two-thirds', JSON.stringify(r));
  await p.click('.options .option'); await p.waitForSelector('.s-foot.fb'); await p.waitForTimeout(300);
  const r2 = await at();
  ok(r2.top === r.top && r2.ot === r.ot, 'the feedback panel doesn’t move the question or answers', JSON.stringify([r, r2]));
  ok(await p.evaluate(() => document.querySelector('.options').getBoundingClientRect().bottom <= document.querySelector('.s-foot').getBoundingClientRect().top + 1), 'and doesn’t cover the answers');
});

await scenario('Edit a card, restore it, typo warning', async p => {
  await p.goto(BASE + '#/unit/u03'); await p.waitForSelector('.flag-it');
  await p.click('.word-row .flag-it'); await p.click('.sheet-actions .btn >> text=Edit card'); await p.waitForSelector('.ed-en');
  await p.fill('.ed-en', 'wedding (party)'); await p.click('.sheet-actions .primary'); await p.waitForTimeout(400);
  ok((await p.$eval('.word-row .muted', e => e.textContent)).includes('wedding (party)'), 'edit shows in the list');
  const flags = await p.evaluate(async () => (await import('/js/store.js')).get().flags.map(f => f.note));
  ok(flags.some(n => n.includes('“wedding” → “wedding (party)”')), 'edit is logged as a flag (old → new)', flags.join('|'));
  await p.reload(); await p.waitForSelector('.word-row');
  ok((await p.$eval('.word-row .muted', e => e.textContent)).includes('wedding (party)'), 'edit survives a reload');
  await p.click('.word-row .flag-it'); await p.click('.sheet-actions .btn >> text=Edit card'); await p.waitForSelector('.ed-en');
  await p.click('.sheet-actions .btn >> text=Restore original'); await p.waitForTimeout(400);
  ok((await p.$eval('.word-row .muted', e => e.textContent)).trim() === 'wedding', 'restore original');
  await p.click('.word-row .flag-it'); await p.click('.sheet-actions .btn >> text=Edit card'); await p.waitForSelector('.ed-vi');
  await p.fill('.ed-vi', 'ci'); await p.click('.sheet-actions .primary'); await p.waitForTimeout(400);
  ok((await p.textContent('.sheet-wrap.open .sheet')).includes('should use k-'), 'impossible spelling warns');
  await p.click('.sheet-actions .btn >> text=Cancel'); await p.waitForTimeout(350); await p.click('.sheet-actions .btn >> text=Cancel'); await p.waitForTimeout(350);
  ok((await p.$eval('.word-row .vi', e => e.textContent)) === 'đám cưới', 'cancel leaves the card unchanged');
});

await scenario('Decks: create, add, write, study, remove', async p => {
  await p.goto(BASE + '#/review'); await p.click('.new-deck'); await p.fill('.ask-text', 'Wedding speech'); await p.click('.sheet-actions .primary');
  await p.waitForSelector('.write-card');
  await p.click('a.btn >> text=Add words'); await p.selectOption('.pick-unit', 'u06');
  // Headless WebKit can hang "scrolling into view" right after a <select> change (seen in CI, not
  // reproducible elsewhere). Let the screen settle, then fall back to clicking the button directly.
  await p.waitForFunction(() => !document.getAnimations().some(a => a.effect?.getTiming().iterations !== Infinity && a.playState === 'running'), null, { timeout: 5000 }).catch(() => {});
  await p.click('.add-unit', { timeout: 5000 }).catch(() => p.locator('.add-unit').dispatchEvent('click'));
  await p.waitForTimeout(200);
  await p.click('.back'); await p.waitForSelector('.write-card'); await p.waitForTimeout(300);
  await p.click('.write-card'); await p.fill('.wc-vi', 'kính thưa quý vị'); await p.fill('.wc-en', 'ladies and gentlemen'); await p.click('.sheet-actions .primary'); await p.waitForTimeout(400);
  const total = await p.$$eval('.deck-cards .word-row', r => r.length);
  ok(total >= 20, 'whole unit + a written card are in the deck', `${total}`);
  await p.click('.study'); await p.waitForSelector('.flip-card');
  for (let i = 0; i < 80 && await p.$('.session'); i++) {
    if (await p.$('.finish')) { await p.click('.s-foot .done'); break; }
    if (await p.$('.grades')) { await p.click('.grades .g2'); continue; }
    if (await p.$('.flip-card')) { await p.click('.s-foot .btn.primary'); continue; }
    const o = await p.$$('.options .option'); if (o.length) { await o[0].click(); await p.waitForTimeout(100); const nx = await p.$('.s-foot .next'); if (nx) await nx.click(); continue; }
    break;
  }
  await p.waitForTimeout(300);
  ok((await p.$eval('.stats3', e => e.innerText)).includes('0\nnew') || /0\s*new/.test(await p.$eval('.stats3', e => e.innerText)), 'studying the deck reviews every card');
  await p.click('.deck-cards .word-row .opts'); await p.click('.sheet-actions .btn >> text=Remove from this deck'); await p.waitForTimeout(400);
  ok((await p.$$eval('.deck-cards .word-row', r => r.length)) === total - 1, 'remove a card from the deck');
});

await scenario('My words: add, typo warning, practice, check, delete', async p => {
  await p.goto(BASE + '#/mywords'); await p.waitForSelector('.add-word');
  const add = async (vi, en) => { await p.click('.add-word'); await p.waitForSelector('.mw-vi'); await p.fill('.mw-vi', vi); await p.fill('.mw-en', en); await p.click('.sheet-actions .primary'); await p.waitForTimeout(350); };
  await add('ba má', 'mom and dad'); await add('ci', 'typo');
  ok((await p.textContent('.sheet-wrap.open .sheet').catch(() => '')).includes('should use k-'), 'typo warning before saving');
  await p.click('.sheet-actions .btn >> text=Cancel'); await p.waitForTimeout(350); if (await p.$('.mw-vi')) { await p.click('.sheet-actions .btn >> text=Cancel'); await p.waitForTimeout(350); }
  ok((await p.$$eval('.mine .word-row', r => r.length)) === 1, 'only the valid word was saved');
  await p.click('.practice-mine'); await p.waitForSelector('.session');
  ok((await p.textContent('.s-body')).includes('not yet checked'), 'lesson shows “not yet checked”');
  await p.click('.s-close'); await p.waitForTimeout(300); if (await p.$('.sheet-wrap .danger')) await p.click('.sheet-wrap .danger'); await p.waitForTimeout(200); if (await p.$('.session .done')) await p.click('.session .done'); await p.waitForTimeout(300);
  await p.click('.mine .word-row .opts'); await p.click('.sheet-actions .btn >> text=Checked with family'); await p.waitForTimeout(300);
  ok((await p.textContent('.mine .chip')).includes('checked with family'), 'mark as checked');
});

await scenario('Bury, suspend, Hidden filter, Anki export', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello'); await seed(p, dueCards, { unit: 'u03', n: 6 }); await p.reload();
  await p.goto(BASE + '#/words'); await p.waitForSelector('.bank .opts');
  await p.click('.bank .word-row .opts'); await p.click('.sheet-actions .btn >> text=Hide until tomorrow'); await p.waitForTimeout(300);
  await p.click('.bank .word-row >> nth=1 >> .opts'); await p.click('.sheet-actions .btn >> text=Stop showing this card'); await p.waitForTimeout(400);
  await p.click('.filters button[data-f="hidden"]'); await p.waitForTimeout(150);
  ok((await p.$$eval('.bank .word-row:not(.hidden)', r => r.length)) === 2, 'Hidden lists the buried and the suspended card');
  ok((await p.evaluate(async () => (await import('/js/course.js')).dueItems().length)) === 4, 'hidden cards leave the review queue');
  await p.goto(BASE + '#/settings/data'); await p.waitForSelector('.export-anki', { state: 'visible' });
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('.export-anki')]);
  const txt = fs.readFileSync(await dl.path(), 'utf8');
  ok(txt.startsWith('#separator:tab') && txt.includes('đám cưới\twedding'), 'Anki export file');
});

await scenario('Undo for small changes', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello'); await seed(p, dueCards, { unit: 'u03', n: 3 }); await p.reload();
  await p.goto(BASE + '#/words'); await p.waitForSelector('.bank .opts');
  const id = await p.$eval('.bank .word-row', r => r.dataset.id);
  await p.click('.bank .word-row .opts'); await p.click('.sheet-actions .btn >> text=Hide until tomorrow');
  await p.waitForSelector('#toast.show .toast-action');
  const h = await p.$eval('.toast-action', b => b.getBoundingClientRect().height);
  ok(h >= 44, 'Undo button is a full-size tap target', `${h}px`);
  const t0 = Date.now(); await p.click('.toast-action'); await p.waitForTimeout(300);
  const c = await p.evaluate(async id => (await import('/js/course.js')).card(id), id);
  ok(!c.buriedUntil && c.edited >= t0, 'Undo un-buries, with a fresh edit time for sync', JSON.stringify({ b: c.buriedUntil, e: c.edited, t0 }));
  ok(/Undone/.test(await p.textContent('#toast')), 'confirms the undo');
  // Unflag → Undo brings the flag back under a new id (the old id has a tombstone).
  await seed(p, async () => { const S = await import('/js/store.js'); const C = await import('/js/course.js'); S.flag(C.item('u03-w0'), 'test'); });
  await p.goto(BASE + '#/settings/flags'); await p.waitForSelector('.unflag', { state: 'visible' });
  const oldId = await p.$eval('.unflag', b => b.dataset.id);
  await p.click('.unflag'); await p.waitForSelector('#toast.show .toast-action'); await p.click('.toast-action'); await p.waitForTimeout(300);
  const fl = await p.evaluate(async () => { const S = await import('/js/store.js'); return { ids: S.get().flags.map(f => f.id), tomb: Object.keys(S.get().tomb || {}) }; });
  ok(fl.ids.length === 1 && fl.ids[0] !== oldId && fl.tomb.includes(`f:${oldId}`), 'unflag → Undo restores the flag under a new id', JSON.stringify(fl));
  ok(await p.isVisible('.unflag'), 'the restored flag shows in Settings');
  // Big changes still ask first.
  await p.evaluate(async () => { const D = await import('/js/decks.js'); location.hash = `#/deck/${D.create('Temp').id}`; });
  await p.waitForSelector('.delete'); await p.click('.delete');
  ok(await p.isVisible('.sheet >> text=Delete “Temp”?'), 'deleting a deck still asks “are you sure”');
});

await scenario('Home: next up, needs attention, sync status', async p => {
  // A slow simulated Sheet, so "Syncing…" is visible while it works.
  let fail = true;
  await p.route('https://sheet.test/**', async r => { await new Promise(res => setTimeout(res, 600)); await r.fulfill({ contentType: 'application/json', body: JSON.stringify(fail ? { ok: false, error: 'Wrong password' } : { ok: true, state: null }) }); });
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  ok(await p.isVisible('.next-up .start-lesson.primary') && !(await p.$('.sync-line')), 'new profile: next up is a lesson; no sync line before sync is set up');
  ok(await p.isVisible('.attention .cta-test'), 'new profile: “Find your level” is in Needs attention');
  await seed(p, dueCards, { unit: 'u03', n: 4 });
  await seed(p, async () => { const S = await import('/js/store.js'); S.settings().syncUrl = 'https://sheet.test/exec'; S.settings().syncKey = 'k'; S.saveNow(); });
  await p.reload(); await p.waitForSelector('.sync-line');
  ok(await p.isVisible('.next-up .do-flash') && /Review 4 cards/.test(await p.textContent('.next-up')), 'with cards due: next up is the review');
  ok(await p.isVisible('.next-up .start-lesson'), 'the lesson is still one tap away');
  await p.waitForSelector('.sync-retry', { timeout: 5000 });
  ok(/didn’t work/.test(await p.textContent('.sync-line')), 'a failed sync shows on Home with Retry');
  fail = false; await p.click('.sync-retry');
  await p.waitForFunction(() => /Syncing/.test(document.querySelector('.sync-line').textContent), null, { timeout: 2000 });
  ok(true, 'shows “Syncing…” while it works');
  await p.waitForFunction(() => /Synced just now/.test(document.querySelector('.sync-line').textContent), null, { timeout: 5000 });
  ok(true, 'then “Synced just now”');
  await p.context().setOffline(true); await p.waitForTimeout(200);
  ok(/Offline/.test(await p.textContent('.sync-line')), 'going offline updates the line');
  await p.context().setOffline(false);
}, { serviceWorkers: 'block' });   // WebKit routes requests from SW-controlled pages around Playwright

await scenario('Errors on the phone become flags', async p => {
  await p.goto(BASE + '#/review'); await p.waitForSelector('.page');
  await p.evaluate(() => {
    setTimeout(() => { throw new Error('test boom'); });
    setTimeout(() => { throw new Error('test boom'); }, 20);   // same message again: recorded once
    Promise.reject(new Error('test rejected'));
  });
  await p.waitForTimeout(400);
  const fl = await p.evaluate(async () => (await import('/js/store.js')).get().flags.filter(f => f.itemId === 'app-error'));
  ok(fl.length === 2, 'an uncaught error and a rejected promise are recorded, duplicates once a day', JSON.stringify(fl.map(f => f.en)));
  ok(fl.every(f => /^v\d+\.\d+\.\d+ · #\/review/.test(f.note) && !f.synced), 'each notes the version and screen, ready to sync', fl[0]?.note);
  await p.evaluate(() => { for (let i = 0; i < 8; i++) setTimeout(() => { throw new Error(`loop ${i}`); }, i); }); await p.waitForTimeout(300);
  ok((await p.evaluate(async () => (await import('/js/store.js')).get().flags.filter(f => f.itemId === 'app-error').length)) === 5, 'at most 5 a day');
  await p.goto(BASE + '#/settings/flags'); await p.waitForSelector('.unflag', { state: 'visible' });
  ok(/test boom/.test(await p.textContent('.mini-list')), 'they show in Settings → Flagged items');
}, {}, { allowErrors: true });

await scenario('Can’t listen right now: asks first, swaps listening questions, turns back on', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  const start = () => p.evaluate(async () => {
    const X = await import('/js/exercises.js'), C = await import('/js/course.js'); const u = C.unitItems('u01').filter(i => i.kind === 'word');
    X.run({ steps: [X.mcq(u[0], 'audio2en'), X.dictation(u[1]), X.speakStep(u[2]), X.mcq(u[3], 'vi2en')], activity: 'test' });
  });
  const leave = async () => {
    await p.click('.s-close'); await p.waitForTimeout(300);
    if (await p.$('.sheet-wrap .danger')) await p.click('.sheet-wrap .danger');
    if (await p.$('.session .done')) await p.click('.session .done');
    await p.waitForFunction(() => !document.querySelector('.session'), null, { timeout: 5000 }).catch(() => {});
  };
  const kicker = () => p.textContent('.s-body .kicker');
  const skipFirst = async () => { await p.click('.s-body .option'); await p.click('.s-foot .next'); };
  await p.evaluate(() => localStorage.setItem('motherland.listen', JSON.stringify({ ask: true })));

  // 1. Asked before a session with listening questions; "Not right now" swaps them for reading ones.
  await start(); await p.waitForSelector('.sheet-wrap.open h2');
  ok((await p.textContent('.sheet-wrap h2')).includes('Can you listen'), 'a session with listening questions asks first');
  ok(!(await p.$('.session')), 'the session waits for the answer');
  await p.click('.sheet-wrap .btn:has-text("Not right now")'); await p.waitForSelector('.session .kicker');
  const seen = [];
  for (let i = 0; i < 4 && await p.$('.s-body .option'); i++) { seen.push(await kicker()); await skipFirst(); }
  // A wrong answer adds one retry at the end, so count only what was asked: no sound needed anywhere.
  ok(seen.length >= 3 && !seen.some(k => /listen|hear|out loud/i.test(k)), 'listening and speaking questions are swapped or left out', JSON.stringify(seen));
  await leave();

  // 2. Settings shows it's off and turns it back on.
  await p.evaluate(() => { location.hash = '#/settings/audio'; }); await p.waitForSelector('.listen-off');
  ok((await p.textContent('[data-sec="audio"] summary')).includes('listening off'), 'Settings › Audio says listening is off');
  await p.click('.listen-on'); await p.waitForTimeout(300);
  ok(!(await p.$('.listen-off')) && !(await p.evaluate(async () => (await import('/js/listen.js')).listeningOff())), 'Turn listening back on works');
  ok(await p.$eval('.opt-ask-listen', e => e.checked), 'the ask setting is on');

  // 3. Asked moments ago, so no question; the button on a listening question switches the rest.
  await start(); await p.waitForSelector('.session .kicker');
  ok(!(await p.$('.sheet-wrap.open')) && /Listen/.test(await kicker()), 'not asked again within the hour; sound questions stay');
  await p.click('.s-foot .no-listen'); await p.waitForTimeout(200);
  ok(!/Listen|hear/i.test(await kicker()), '“Can’t listen now” swaps the question on screen', await kicker());
  ok((await p.textContent('#toast')).includes('Listening off until'), 'and says until when');
  await leave();

  // 4. "Yes, sound on" keeps them; the setting can turn the question off.
  await p.evaluate(() => localStorage.setItem('motherland.listen', JSON.stringify({ ask: true })));
  await start(); await p.waitForSelector('.sheet-wrap.open h2');
  await p.click('.sheet-wrap .btn:has-text("Yes, sound on")'); await p.waitForSelector('.session .kicker');
  ok(/Listen/.test(await kicker()), '“Yes, sound on” keeps listening questions');
  await leave();
  await p.evaluate(async () => { localStorage.setItem('motherland.listen', JSON.stringify({ ask: false })); });
  await start(); await p.waitForSelector('.session .kicker');
  ok(!(await p.$('.sheet-wrap.open')), 'with the setting off, it never asks');
  await leave();
});

await scenario('Typing with the keyboard up; grammar examples play', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  await p.evaluate(async () => { const X = await import('/js/exercises.js'), C = await import('/js/course.js'); X.run({ steps: [X.gexplain(C.grammarItems()[0]), X.dictation(C.unitItems('u01')[1])], activity: 'test' }); });
  await p.waitForSelector('.ex-row');
  ok(await p.$eval('.ex-row', e => e.tagName === 'BUTTON' && !!e.querySelector('.ex-say')), 'examples show a speaker and are buttons');
  // Hold the fake voice mid-sentence: its 20 ms "speech" can end before a busy runner looks.
  await p.evaluate(() => { speechSynthesis.speak = () => {}; });
  await p.click('.ex-row'); ok(await p.$eval('.ex-row', e => e.classList.contains('speaking')), 'a tapped example shows it is playing');
  await p.click('.s-foot .btn.primary'); await p.waitForSelector('.dict-input');
  await p.focus('.dict-input'); await p.setViewportSize({ width: 393, height: 470 }); await p.waitForTimeout(400);   // keyboard up
  const k = await p.evaluate(() => ({ input: document.querySelector('.dict-input').getBoundingClientRect().bottom, foot: document.querySelector('.s-foot').getBoundingClientRect(), h: innerHeight, tabs: getComputedStyle(document.getElementById('tabs')).visibility }));
  ok(k.input < k.foot.top && k.foot.bottom <= k.h + 1, 'field and Check stay visible above the keyboard', JSON.stringify(k));
  ok(k.tabs === 'hidden', 'the tab bar doesn’t show through behind a lesson');
  ok(await p.evaluate(() => getComputedStyle(document.getElementById('app')).visibility === 'hidden'), 'nor does the screen the lesson was opened from');
  await p.setViewportSize({ width: 393, height: 852 });
  await p.click('.s-close'); await p.waitForTimeout(300);
  if (await p.$('.sheet-wrap .danger')) await p.click('.sheet-wrap .danger');
  if (await p.$('.session .done')) await p.click('.session .done');   // closing mid-lesson shows the summary first
  await p.waitForFunction(() => !document.querySelector('.session'), null, { timeout: 5000 }).catch(() => {});
  ok(await p.evaluate(() => getComputedStyle(document.getElementById('app')).visibility === 'visible' && getComputedStyle(document.getElementById('tabs')).visibility === 'visible'), 'the screen comes back when the lesson closes');
});

await scenario('Design review fixes (top 10)', async p => {
  await p.goto(BASE + '?demo#/home'); await p.waitForSelector('.hello');
  const axeOn = async route => { await p.evaluate(r => { location.hash = '#/' + r; }, route); await p.waitForTimeout(500); await p.addScriptTag({ content: AXE }); return p.evaluate(async () => (await window.axe.run(document)).violations.map(v => v.id)); };
  for (const r of ['home', 'words', 'review', 'unit/u03']) { const v = await axeOn(r); ok(!v.length, `axe clean: ${r}`, v.join(',')); }
  // Neutral header; status bar colour matches the page.
  await p.evaluate(() => { location.hash = '#/learn'; }); await p.waitForTimeout(400);
  const hdr = await p.evaluate(() => ({ bg: getComputedStyle(document.querySelector('.top')).backgroundColor, brand: getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(), theme: document.querySelector('meta[name="theme-color"]').content, cream: getComputedStyle(document.documentElement).getPropertyValue('--cream').trim(), large: !!document.querySelector('.top-root .large-title h1') }));
  ok(hdr.large && !hdr.bg.includes('200, 16, 46') && hdr.theme.toLowerCase() === hdr.cream.toLowerCase(), 'headers are neutral, tab pages have a large title, status bar matches the page', JSON.stringify(hdr));
  // Word bank belongs to Learn.
  await p.evaluate(() => { location.hash = '#/words'; }); await p.waitForTimeout(400);
  ok(await p.$eval('#tabs .on', e => e.dataset.tab) === 'learn', 'Word bank keeps the Learn tab highlighted');
  ok((await p.$$eval('.bank .dot[role="img"][aria-label]', d => d.length)) > 0 && await p.isVisible('.legend'), 'learning status has a label and a legend');
  // Action sheet.
  await p.click('.bank .word-row .opts'); await p.waitForSelector('.sheet-actions.menu');
  const m = await p.evaluate(() => ({ groups: document.querySelectorAll('.menu-group').length, cancel: !!document.querySelector('.menu-cancel'), minH: Math.min(...[...document.querySelectorAll('.sheet-actions.menu .btn')].map(b => b.getBoundingClientRect().height)) }));
  ok(m.groups === 3 && m.cancel && m.minH >= 44, 'card options are a grouped action sheet with Cancel apart', JSON.stringify(m));
  await p.click('.menu-cancel'); await p.waitForTimeout(300);
  // Settings switches: 44 px rows, real switch size.
  await p.goto(BASE + '?demo#/settings/accent'); await p.waitForSelector('.opt-hanoi', { state: 'visible' });
  const sw = await p.$eval('.opt-hanoi', e => ({ w: e.getBoundingClientRect().width, row: e.closest('label').getBoundingClientRect().height }));
  ok(sw.w >= 50 && sw.row >= 44, 'settings toggles are switches in full-height rows', JSON.stringify(sw));
  // 200% text: titles wrap, the XP ring holds its text.
  await p.addStyleTag({ content: 'html{font-size:200% !important}' });
  await p.evaluate(() => { location.hash = '#/unit/u03'; }); await p.waitForTimeout(500);
  ok(await p.$eval('h1.top-title', e => e.scrollWidth <= e.clientWidth + 1), 'long titles wrap at 200% text instead of being cut off');
  await p.evaluate(() => { location.hash = '#/home'; }); await p.waitForTimeout(500);
  ok(await p.evaluate(() => { const r = document.querySelector('.ring').getBoundingClientRect(), t = document.querySelector('.ring span').getBoundingClientRect(); return t.left >= r.left - 1 && t.right <= r.right + 1 && document.querySelector('.ring span').scrollHeight <= t.height + 1; }), 'the XP ring holds its text at 200%');
});

await scenario('Design review: Word bank by unit, grouped Settings, line icons, recent runs', async p => {
  await p.goto(BASE + '?demo#/words'); await p.waitForSelector('.bank .bank-unit');
  const before = await p.$$eval('.bank .bank-unit:not(.hidden)', h => h.length);
  await p.click('.filters button[data-f="hidden"]'); await p.waitForTimeout(200);
  const after = await p.$$eval('.bank .bank-unit:not(.hidden)', h => h.length);
  ok(before > 1 && after >= 1 && after < before, 'Word bank groups words under unit headings that follow the filter', `${before} → ${after}`);
  await p.goto(BASE + '?demo#/settings'); await p.waitForSelector('.set-group');
  const st = await p.evaluate(() => ({ groups: [...document.querySelectorAll('.set-group')].map(h => h.textContent), emoji: [...document.querySelectorAll('.set-ico')].filter(e => !e.querySelector('svg')).length }));
  ok(st.groups.join('|') === 'Learning|App|Your data' && st.emoji === 0, 'Settings are grouped and use line icons', JSON.stringify(st));
  await p.goto(BASE + '?demo#/play'); await p.waitForSelector('[data-game="speed"]');
  await p.click('[data-game="speed"]'); await p.waitForSelector('.game-intro');
  ok(await p.isVisible('.recent-runs .rr-bars') && !!(await p.$('.game-intro .finish-star svg')), 'game intros show recent runs and a line icon');
});

// Reminders end to end, with the worker's API simulated. Push delivery uses Chromium's DevTools
// protocol, so this one runs in Chromium only (CI runs it there; WebKit has no equivalent).
if (engine === chromium) await scenario('Reminders: turn on, edit, test, receive a push, turn off', async p => {
  const calls = [];
  await p.context().grantPermissions(['notifications'], { origin: BASE });
  await p.context().route('**/api/push/**', async r => {
    const path = new URL(r.request().url()).pathname.replace('/api/push/', '');
    calls.push({ path, body: r.request().postDataJSON?.() || null });
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify(path === 'key' ? { publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' } : { ok: true }) });
  });
  // A stand-in subscription: headless Chromium has no push service to subscribe to.
  await p.addInitScript(() => {
    const fake = { endpoint: 'https://fcm.googleapis.com/fcm/send/test', toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'BKey', auth: 'auth' } }; }, unsubscribe: async () => true };
    let current = null;
    PushManager.prototype.subscribe = async () => (current = fake);
    PushManager.prototype.getSubscription = async () => current;
  });
  await p.goto(BASE + '#/settings/reminders'); await p.waitForSelector('.rem-enable', { state: 'visible' });
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.click('.rem-enable'); await p.waitForSelector('.rem-list');
  const reg = calls.find(c => c.path === 'device')?.body;
  ok(reg && reg.reminders.length === 4 && reg.reminders.filter(r => r.on).length === 2 && reg.tz && Array.isArray(reg.summary.words) && reg.summary.words.length > 0,
    'turning on registers this device with 4 reminders (2 on), its time zone and course words', JSON.stringify(reg && { n: reg.reminders.length, tz: reg.tz }));
  ok(!JSON.stringify(reg).includes('syncKey') && !('cards' in (reg?.summary || {})), 'only what reminders need is sent (no progress, no sync password)');
  const rows = () => p.$$eval('.rem-row', r => r.length);
  await p.click('.rem-row:nth-child(3) .switch'); await p.waitForTimeout(400);
  ok(calls.filter(c => c.path === 'device').at(-1).body.reminders[2].on === true, 'switching a reminder on updates the worker');
  await p.click('.rem-row:first-child .rem-day[data-d="0"]'); await p.waitForTimeout(400);
  ok(!calls.filter(c => c.path === 'device').at(-1).body.reminders[0].days.includes(0), 'days can be changed');
  await p.click('.rem-add'); await p.click('.sheet-actions.menu .btn >> text=Word of the day'); await p.waitForTimeout(400);
  ok(await rows() === 5, 'reminders can be added');
  await p.click('.rem-row:last-child .rem-del'); await p.waitForTimeout(400);
  ok(await rows() === 4, 'and deleted');
  await p.click('.toast-action'); await p.waitForTimeout(500);
  ok(await rows() === 5, 'deleting can be undone');
  const sizes = await p.$eval('.rem-row', r => ({ day: r.querySelector('.rem-day').getBoundingClientRect().height, time: r.querySelector('.rem-time').getBoundingClientRect().height, fs: getComputedStyle(r.querySelector('.rem-time')).fontSize }));
  ok(sizes.day >= 44 && sizes.time >= 44 && sizes.fs === '16px', 'day buttons and time field are 44 px, time field 16 px (no iOS zoom)', JSON.stringify(sizes));
  await p.click('.rem-test'); await p.waitForTimeout(300);
  ok(calls.some(c => c.path === 'test'), 'Send a test asks the worker');
  // A push arrives: the service worker shows it.
  const cdp = await p.context().newCDPSession(p);
  const regId = new Promise(res => cdp.on('ServiceWorker.workerRegistrationUpdated', e => { const r = e.registrations.find(x => x.scopeURL.startsWith(BASE)); if (r) res(r.registrationId); }));
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: BASE.replace(/\/$/, ''), registrationId: await regId, data: JSON.stringify({ title: 'Chào buổi sáng!', body: 'Time for today’s lesson.', url: '#/review', tag: 'practice' }) });
  await p.waitForTimeout(800);
  const shown = await p.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => ({ title: n.title, body: n.body, url: n.data?.url })));
  ok(shown.some(n => n.title === 'Chào buổi sáng!' && n.url.endsWith('#/review')), 'a push shows as a notification that opens the right screen', JSON.stringify(shown));
  await p.click('.rem-off'); await p.waitForSelector('.rem-enable');
  ok(calls.some(c => c.path === 'delete'), 'turning off removes this device from the worker');
});

await scenario('Empty Review and the summary of a lesson with no questions', async p => {
  await p.goto(BASE + '#/review'); await p.waitForSelector('.empty-state');
  ok(!(await p.$('[data-mode]')) && await p.isVisible('.empty-state .start-first'), 'a new user sees one empty state with Start a lesson, not disabled modes');
  await p.evaluate(async () => { const X = await import('/js/exercises.js'), C = await import('/js/course.js'); const w = C.unitItems('u03').filter(i => i.kind === 'word'); X.run({ steps: [X.intro(w[0]), X.intro(w[1])], activity: 't' }); });
  await p.click('.s-foot .btn.primary'); await p.waitForTimeout(400); await p.click('.s-foot .btn.primary'); await p.waitForSelector('.finish');
  const f = await p.textContent('.finish');
  ok(!/accuracy/.test(f) && /2 new words/.test(f), 'no “0% accuracy” after a lesson with no questions', f.replace(/\s+/g, ' ').slice(0, 120));
});

await scenario('Grammar search with and without accents', async p => {
  await p.goto(BASE + '#/grammar'); await p.waitForSelector('.g-search');
  const n = async q => { await p.fill('.g-search', q); await p.waitForTimeout(80); return p.$$eval('.g-link:not(.hidden)', e => e.length); };
  const loose = await n('chua'), exact = await n('chưa'), none = await n('xyzzy');
  ok(loose > exact && exact >= 1, 'accent-free search is looser than accented', `${loose} vs ${exact}`);
  ok(none === 0 && !!(await p.$('.g-empty:not(.hidden)')), 'no results message');
});

await scenario('Settings rows: one open at a time, deep link', async p => {
  await p.goto(BASE + '#/settings'); await p.waitForSelector('.set-sec');
  const open = () => p.$$eval('.set-sec[open]', d => d.map(x => x.dataset.sec).join());
  ok((await open()) === '', 'all rows start closed');
  await p.click('.set-sec[data-sec="study"] > summary'); await p.waitForTimeout(200);
  await p.click('.set-sec[data-sec="audio"] > summary'); await p.waitForTimeout(200);
  ok((await open()) === 'audio', 'opening one closes the other');
  await p.goto(BASE + '#/settings/sync'); await p.reload(); await p.waitForTimeout(600);
  ok((await open()) === 'sync', 'deep link opens its row (even after a re-draw)');
});

await scenario('One-handed: action bar, ⋯ beside Continue, edge swipe', async p => {
  await p.goto(BASE + '#/unit/u03'); await p.waitForSelector('.action-bar .learn-new');
  ok(await p.$eval('.action-bar', e => innerHeight - e.getBoundingClientRect().bottom < 100), 'unit actions sit above the tab bar');
  await swipe(p); await p.waitForTimeout(500);
  ok((await p.evaluate(() => location.hash)) !== '#/unit/u03', 'edge swipe goes back');
  await p.goto(BASE + '#/unit/u03'); await p.reload(); await p.waitForSelector('.unit-hero');
  await swipe(p, 6, 30); await p.waitForTimeout(300); await swipe(p, 150, 150); await p.waitForTimeout(300);
  ok((await p.evaluate(() => location.hash)) === '#/unit/u03', 'short or mid-screen swipes do nothing');
  await p.click('.learn-new'); await p.waitForSelector('.session');
  for (let i = 0; i < 8 && !(await p.$('.options .option')); i++) { await p.click('.s-foot .btn.primary').catch(() => {}); await p.waitForTimeout(250); }
  await p.click('.options .option'); await p.waitForTimeout(300);
  ok(!!(await p.$('.fb-row .fb-more')), '⋯ beside Continue');
  await p.click('.fb-more'); await p.waitForSelector('.sheet-wrap.open'); await swipe(p); await p.waitForTimeout(400);
  ok(!(await p.$('.sheet-wrap.open')) && !!(await p.$('.session')), 'edge swipe closes the sheet first');
}, { isMobile: process.env.BROWSER === 'chromium' || undefined });

await scenario('Placement: stops early, reset takes credit back', async p => {
  await p.goto(BASE + '#/placement'); await p.click('.start'); await p.waitForSelector('.session');
  let asked = 0;
  for (let i = 0; i < 50 && await p.$('.session'); i++) {
    await p.waitForTimeout(200);
    try {
      if (await p.$('.option.idk')) { await p.click('.option.idk', { timeout: 1000 }); asked++; continue; }
      if (await p.$('.tiles')) { const t = await p.$$('.tiles .tile:not([disabled])'); await t[0]?.click(); await p.click('.s-foot .check', { timeout: 1000 }); asked++; continue; }
    } catch { /* re-rendered */ }
  }
  await p.waitForTimeout(500);
  ok(asked <= 12, 'answering “I don’t know” ends the test within the first level', `${asked} questions`);
  await seed(p, async () => {
    const S = await import('/js/store.js'); const C = await import('/js/course.js'); const t = Date.now() - 5 * 864e5, cards = C.cards();
    ['u07', 'u08'].forEach(u => C.unitItems(u).forEach(i => { cards[i.id] = { reps: 1, ivl: 3, ease: 2.5, due: t + 6 * 864e5, lapses: 0, seen: t, last: t }; }));
    cards['u07-w0'].reps = 4; cards['u07-w0'].last = t + 864e5;
    S.lang().placements.push({ at: t, level: 3, label: 'Intermediate', score: 72, c: 21, t: 29, levels: { 1: { c: 8, t: 10 }, 2: { c: 7, t: 10 } }, skills: {}, sections: {}, weak: [] });
    S.saveNow();
  });
  await p.goto(BASE + '#/diagnostics'); await p.reload(); await p.waitForSelector('.reset-placement');
  ok((await p.textContent('.result-hero')).includes('Re-scored'), 'old generous result is re-scored');
  await p.click('.reset-placement'); await p.click('.sheet-actions .danger'); await p.waitForTimeout(500);
  await p.goto(BASE + '#/home'); await p.reload(); await p.waitForSelector('.hello');
  const after = await p.evaluate(async () => { const C = await import('/js/course.js'); const S = await import('/js/store.js'); return { p: S.lang().placements.length, credit: C.unitItems('u08').filter(i => C.cards()[i.id]).length, kept: !!C.cards()['u07-w0'] }; });
  ok(after.p === 0 && after.credit === 0 && after.kept, 'reset removes results + credit, keeps well-reviewed words, survives reload', JSON.stringify(after));
});

await scenario('Test out a unit (failing keeps it unskipped)', async p => {
  await p.goto(BASE + '#/unit/u12'); await p.waitForSelector('.test-out'); await p.click('.test-out'); await p.click('.sheet-actions .primary'); await p.waitForSelector('.session');
  for (let i = 0; i < 40 && await p.$('.session'); i++) {
    await p.waitForTimeout(150);
    try {
      if (await p.$('.option.idk')) { await p.click('.option.idk', { timeout: 1000 }); continue; }
      if (await p.$('.tiles')) { await p.click('.s-foot .check', { timeout: 1000 }).catch(() => {}); const t = await p.$$('.tiles .tile:not([disabled])'); if (t[0]) { await t[0].click(); await p.click('.s-foot .check', { timeout: 1000 }); } continue; }
      const o = await p.$$('.options .option'); if (o.length) { await o[0].click({ timeout: 1000 }); continue; }
    } catch { /* re-rendered */ }
  }
  await p.waitForTimeout(400);
  ok((await p.evaluate(async () => { const C = await import('/js/course.js'); return C.unitItems('u12').filter(i => C.cards()[i.id]).length; })) === 0, 'a failed test-out credits nothing');
});

await scenario('Normal site is never seeded with sample data', async p => {
  await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
  ok((await p.evaluate(async () => Object.keys((await import('/js/course.js')).cards()).length)) === 0, 'normal site is not seeded');
  ok(!(await p.$('.preview-banner')), 'no preview banner');
});

await scenario('Preview sample data (?demo)', async p => {
  await p.goto(BASE + '?demo#/home'); await p.waitForSelector('.preview-banner');
  const s = await p.evaluate(async () => { const C = await import('/js/course.js'); const S = await import('/js/store.js'); const D = await import('/js/decks.js'); const c = C.cards(); return { cards: Object.keys(c).length, leech: Object.values(c).some(x => x.leech), decks: D.list().length, placements: S.lang().placements.length }; });
  ok(s.cards > 100 && s.leech && s.decks === 2 && s.placements === 1, 'sample data has cards, a leech, 2 decks, an old placement', JSON.stringify(s));
  // The missed day is 2 days ago, so on a Monday or Tuesday the freeze was last week's and Home
  // rightly shows no chip. Check the freeze bridged a day, and that Home matches this week.
  const fz = await p.evaluate(async () => (await import('/js/store.js')).streakDetails());
  ok(fz.n > 2 && fz.frozen.length > 0, 'a streak freeze bridges the missed day', JSON.stringify(fz));
  ok((await p.textContent('.hello')).includes('freeze used') === !fz.freezeLeft, 'Home shows the freeze only if it was used this week');
});

for (const scheme of ['light', 'dark']) {
  await scenario(`Language palettes, ${scheme}: contrast`, async p => {
    for (const lang of ['vi', 'ko', 'ja', 'es']) {
      await p.goto(BASE + '#/home'); await p.waitForSelector('.hello');
      await p.evaluate(async l => { const S = await import('/js/store.js'); const T = await import('/js/theme.js'); S.get().lang = l; T.applyTheme(); }, lang);
      const bad = [];
      for (const r of ['home', 'progress', 'settings/study', 'review']) {
        await p.evaluate(r2 => { location.hash = '#/' + r2; }, r); await p.waitForTimeout(350);
        // Mid-transition text is half-transparent and measures as low contrast; wait until the screen settles.
        await p.waitForFunction(() => !document.getAnimations().some(a => a.effect?.getTiming().iterations !== Infinity && a.playState === 'running'), null, { timeout: 5000 }).catch(() => {});
        await p.addScriptTag({ content: AXE });
        const v = await p.evaluate(async () => (await window.axe.run(document, { runOnly: ['color-contrast'] })).violations.flatMap(x => x.nodes.map(n => `${n.target.join(' ')}: ${n.any[0]?.message?.match(/contrast of [\d.]+/)?.[0]}`)));
        if (v.length) bad.push(`${r} (${v.slice(0, 2).join('; ')})`);
      }
      // The toast (with its Undo button) inverts with the theme; check it too.
      await p.evaluate(async () => (await import('/js/ui.js')).undoToast('Buried until tomorrow', () => {})); await p.waitForTimeout(400);
      const tv = await p.evaluate(async () => (await window.axe.run('#toast', { runOnly: ['color-contrast'] })).violations.flatMap(v => v.nodes.map(n => n.any[0]?.message)));
      if (tv.length) bad.push(`toast: ${tv.join(' / ')}`);
      await p.evaluate(() => document.getElementById('toast').classList.remove('show'));
      ok(!bad.length, `${lang} palette has no contrast problems`, bad.join(','));
      await p.evaluate(async () => { (await import('/js/store.js')).get().lang = 'vi'; });
    }
  }, { colorScheme: scheme });
}

await browser.close(); server?.close();
console.log(fails.length ? `\n${fails.length} feature check(s) failed:\n✗ ${fails.join('\n✗ ')}` : `\n✅ All ${passed} feature checks passed`);
process.exitCode = fails.length ? 1 : 0;
