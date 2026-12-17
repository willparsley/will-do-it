import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const { watchWorkspaceRefresh } = loadTypeScript('lib/workspace-refresh.ts');
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

function setup(t, refresh) {
  const win = new EventTarget(), doc = new EventTarget(), nav = { onLine: true };
  doc.visibilityState = 'visible';
  const saved = ['window', 'document', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of [['window', win], ['document', doc], ['navigator', nav]]) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const stop = watchWorkspaceRefresh(refresh);
  t.after(() => {
    stop(); t.mock.timers.reset();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { win, doc, nav, stop, async tick(ms) { t.mock.timers.tick(ms); await flush(); } };
}

test('tab wake events coalesce, visible tabs refresh each minute, hidden/offline tabs stay quiet', async t => {
  let reads = 0;
  const ui = setup(t, async () => { ++reads; });
  ui.win.dispatchEvent(new Event('focus'));
  ui.doc.dispatchEvent(new Event('visibilitychange'));
  await ui.tick(250);
  assert.equal(reads, 1);
  await ui.tick(60_000); await ui.tick(250);
  assert.equal(reads, 2);
  ui.doc.visibilityState = 'hidden';
  ui.win.dispatchEvent(new Event('focus'));
  await ui.tick(120_000); await ui.tick(250);
  assert.equal(reads, 2);
  ui.doc.visibilityState = 'visible'; ui.nav.onLine = false;
  ui.doc.dispatchEvent(new Event('visibilitychange'));
  await ui.tick(60_000); await ui.tick(250);
  assert.equal(reads, 2);
  ui.nav.onLine = true; ui.win.dispatchEvent(new Event('online'));
  await ui.tick(250);
  assert.equal(reads, 3);
  ui.win.dispatchEvent(new Event('pageshow'));
  await ui.tick(250);
  assert.equal(reads, 4);
  ui.stop(); ui.win.dispatchEvent(new Event('focus'));
  await ui.tick(120_000);
  assert.equal(reads, 4);
});

test('slow refreshes never overlap; missed wake is reconciled once; failures retry on next wake', async t => {
  let reads = 0, release;
  const ui = setup(t, async () => {
    ++reads;
    if (reads === 1) await new Promise(resolve => { release = resolve; });
    if (reads === 2) throw new Error('offline');
  });
  ui.win.dispatchEvent(new Event('focus')); await ui.tick(250);
  ui.win.dispatchEvent(new Event('focus')); await ui.tick(250);
  ui.win.dispatchEvent(new Event('online')); await ui.tick(250);
  assert.equal(reads, 1);
  release(); await flush(); await ui.tick(250);
  assert.equal(reads, 2);
  ui.win.dispatchEvent(new Event('focus')); await ui.tick(250);
  assert.equal(reads, 3);
});

test('cleanup prevents a pending timer or an in-flight refresh from scheduling more work', async t => {
  let reads = 0, release;
  const ui = setup(t, async () => { ++reads; await new Promise(resolve => { release = resolve; }); });
  ui.win.dispatchEvent(new Event('focus')); await ui.tick(250);
  ui.win.dispatchEvent(new Event('focus')); await ui.tick(250);
  ui.stop(); release(); await flush(); await ui.tick(120_000);
  assert.equal(reads, 1);
});

test('overnight refresh follows each active source timezone and ignores same-day wakes', () => {
  const { hasNewRecurrenceDay } = loadTypeScript('lib/workspace-refresh.ts');
  const before = new Date('2026-12-20T04:59:00Z');
  const after = new Date('2026-12-20T05:00:00Z');
  const east = { recurrence_timezone: 'America/New_York' };
  const west = { recurrence_timezone: 'America/Los_Angeles' };
  assert.equal(hasNewRecurrenceDay(before, [west, east], after), true);
  assert.equal(hasNewRecurrenceDay(before, [west, { ...east, stopped_at: '2026-12-18' }], after), false);
  assert.equal(hasNewRecurrenceDay(after, [west, east], after), false);
});

test('promotion checks either date in the source timezone and only backlog statuses', () => {
  const { hasDueBacklog } = loadTypeScript('lib/workspace-refresh.ts');
  const now = new Date('2026-12-20T05:01:00Z');
  const card = { status: 'backlog', recurrence_timezone: 'America/New_York', due_at: '2026-12-20T22:00:00Z' };
  assert.equal(hasDueBacklog([card], now), true);
  assert.equal(hasDueBacklog([{ ...card, recurrence_timezone: 'America/Los_Angeles' }], now), false);
  assert.equal(hasDueBacklog([{ ...card, status: 'priority_backlog', due_at: '2027-01-01T05:00:00Z', remind_at: card.due_at }], now), true);
  assert.equal(hasDueBacklog([{ status: 'backlog' }], now), false);
  for (const status of ['waiting','research','in_progress','complete','canceled']) {
    assert.equal(hasDueBacklog([{ ...card, status }], now), false);
  }
});
