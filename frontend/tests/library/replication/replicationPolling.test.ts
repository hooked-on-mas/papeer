import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { REPLICATION_POLL_MS, startReplicationPolling } from '../../../src/features/library/replication/replicationPolling.ts';

const P = REPLICATION_POLL_MS;

function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

test('a long periodic pass schedules the next delay from completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const held = gate(); let calls = 0, running = false;
  const stop = startReplicationPolling(() => running, () => { calls++; running = true; return held.promise.finally(() => { running = false; }); }); t.after(stop);
  t.mock.timers.tick(P); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(P); await settle(); t.mock.timers.tick(P); await settle();
  t.mock.timers.tick(P - 100); held.resolve(); await settle();
  t.mock.timers.tick(100); await settle(); assert.equal(calls, 1, 'no immediate pass at 12 seconds');
  t.mock.timers.tick(P - 101); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(1); await settle(); assert.equal(calls, 2); stop();
});

test('queued tail remains busy after a joined pass and readmission uses the current replica', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const held = gate(); let replica = { running: false }, calls = 0, reads = 0;
  const stop = startReplicationPolling(() => { reads++; return replica.running; }, () => { calls++; return held.promise; }); t.after(stop);
  t.mock.timers.tick(P); await settle(); assert.equal(calls, 1);
  replica.running = true; held.resolve(); await settle();
  t.mock.timers.tick(P); await settle(); assert.equal(calls, 1, 'queued tail is still busy');
  replica = { running: false }; t.mock.timers.tick(P); await settle();
  assert.equal(calls, 2, 'readmitted idle replica permits the next pass'); assert.equal(reads, 3); stop();
});

test('stop before first tick and between tick and microtask prevents synchronization', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }); let calls = 0;
  const stopBefore = startReplicationPolling(() => false, async () => { calls++; }); t.after(stopBefore);
  stopBefore(); t.mock.timers.tick(P); await settle(); assert.equal(calls, 0);
  const stopAfterTick = startReplicationPolling(() => false, async () => { calls++; }); t.after(stopAfterTick);
  t.mock.timers.tick(P); stopAfterTick(); await settle(); t.mock.timers.tick(P); await settle(); assert.equal(calls, 0);
});

test('a rejected pass retries after a bounded delay and stopping prevents rearm', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const held = gate(); let calls = 0;
  const stop = startReplicationPolling(() => false, () => { calls++; return calls === 1 ? Promise.reject(new Error('offline')) : held.promise; }); t.after(stop);
  t.mock.timers.tick(P); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(P - 1); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(1); await settle(); assert.equal(calls, 2);
  stop(); held.resolve(); await settle(); t.mock.timers.tick(P * 3); await settle(); assert.equal(calls, 2);
});

/** Node has no page: a minimal document and window stand in for the events the poller listens to. */
function fakePage(t: { after(fn: () => void): void }) {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as 'visible' | 'hidden' });
  const win = new EventTarget();
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = { document: globals.document, window: globals.window };
  globals.document = doc; globals.window = win;
  // Stop every poller while the stubs are still installed: stopping unhooks through the same globals.
  const stops: (() => void)[] = [];
  t.after(() => { for (const stop of stops) stop(); globals.document = before.document; globals.window = before.window; });
  return { doc, win, track: (stop: () => void) => { stops.push(stop); return stop; } };
}

test('no pass runs while the page is hidden, and showing it again starts one at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { doc, track } = fakePage(t); let calls = 0;
  track(startReplicationPolling(() => false, async () => { calls++; }));
  doc.visibilityState = 'hidden';
  t.mock.timers.tick(P); await settle(); t.mock.timers.tick(P); await settle(); assert.equal(calls, 0, 'hidden pages do not poll');
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); await settle();
  assert.equal(calls, 1, 'foregrounding does not wait for the next period');
  t.mock.timers.tick(P - 1); await settle(); assert.equal(calls, 1);
  t.mock.timers.tick(1); await settle(); assert.equal(calls, 2, 'the period restarts after the immediate pass');
});

test('focus and network return start a pass at once, but not while a pass is in flight', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { win, track } = fakePage(t); const held = gate(); let calls = 0;
  track(startReplicationPolling(() => false, () => { calls++; return calls === 1 ? held.promise : Promise.resolve(); }));
  win.dispatchEvent(new Event('focus')); await settle(); assert.equal(calls, 1);
  win.dispatchEvent(new Event('online')); win.dispatchEvent(new Event('focus')); await settle(); assert.equal(calls, 1, 'no second pass while one is running');
  held.resolve(); await settle(); win.dispatchEvent(new Event('online')); await settle(); assert.equal(calls, 2);
});

test('stopping removes the page listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { doc, win } = fakePage(t); let calls = 0;
  const stop = startReplicationPolling(() => false, async () => { calls++; });
  stop(); doc.dispatchEvent(new Event('visibilitychange')); win.dispatchEvent(new Event('focus')); win.dispatchEvent(new Event('online')); await settle();
  assert.equal(calls, 0);
});

test('foreground joins a background receive once and refreshes without waiting another period', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { win, track } = fakePage(t), receiving = gate();
  let joins = 0, refreshes = 0;
  track(startReplicationPolling(() => true, async () => { joins++; await receiving.promise; refreshes++; }));
  t.mock.timers.tick(P); await settle(); assert.equal(joins, 0);
  win.dispatchEvent(new Event('focus')); win.dispatchEvent(new Event('online')); await settle();
  assert.equal(joins, 1); assert.equal(refreshes, 0);
  receiving.resolve(); await settle(); assert.equal(refreshes, 1);
});
