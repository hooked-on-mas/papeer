import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consumeInOrder } from '../src/runtime/edits/readAhead.ts';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('loads run a few ahead of consumption and results are consumed strictly in input order', async () => {
  const items = Array.from({ length: 12 }, (_, index) => index);
  let active = 0, peak = 0; const consumed: number[] = [];
  await consumeInOrder(items, async item => { active++; peak = Math.max(peak, active); await wait(item === 0 ? 20 : 2); active--; return item * 10; },
    (item, result) => { assert.equal(result, item * 10); consumed.push(item); });
  assert.deepEqual(consumed, items);
  assert.ok(peak > 1 && peak <= 3, `three loads at most at once (saw ${peak})`);
});

test('the byte budget holds back further loads, and an item over the budget still loads alone', async () => {
  const sizes = [40, 40, 40, 100, 10];
  let active = 0, peak = 0, activeBytes = 0, peakBytes = 0;
  await consumeInOrder(sizes, async size => { active++; activeBytes += size; peak = Math.max(peak, active); peakBytes = Math.max(peakBytes, activeBytes);
    await wait(3); active--; activeBytes -= size; return size; }, () => undefined, { budget: 100, weight: size => size });
  assert.ok(peak <= 2, `only two 40-byte loads fit the budget (saw ${peak})`);
  assert.ok(peakBytes <= 100 || sizes.includes(peakBytes), 'bytes in flight stay within the budget unless one item alone exceeds it');
});

test('a failed load surfaces at its own turn, after the earlier items were consumed, and never as an unhandled rejection', async () => {
  const consumed: number[] = [];
  await assert.rejects(consumeInOrder([0, 1, 2, 3, 4, 5], async item => { await wait(item === 1 ? 10 : 1); if (item === 3 || item === 4) throw new Error(`load-${item}`); return item; },
    item => { consumed.push(item); }), /load-3/);
  assert.deepEqual(consumed, [0, 1, 2]);
  await wait(30); // Item 4 failed unobserved; the process must not crash on it.
});

test('a failed first item waits for the loads already started and starts no new ones', async () => {
  const started: number[] = [], settled: number[] = [];
  await assert.rejects(consumeInOrder([0, 1, 2, 3, 4, 5], async item => {
    started.push(item);
    if (item === 0) { await wait(1); throw new Error('load-0'); }
    await wait(30); settled.push(item); return item;
  }, () => undefined), /load-0/);
  assert.deepEqual(started, [0, 1, 2], 'only the first three were started');
  assert.deepEqual(settled.sort(), [1, 2], 'the call did not reject before the started loads settled');
  await wait(50);
  assert.deepEqual(started, [0, 1, 2]);
});

test('an empty list does nothing and a consume failure stops the rest', async () => {
  await consumeInOrder([], async () => { throw new Error('unused'); }, () => { throw new Error('unused'); });
  const seen: number[] = [];
  await assert.rejects(consumeInOrder([0, 1, 2], async item => item, item => { seen.push(item); if (item === 1) throw new Error('consume-failed'); }), /consume-failed/);
  assert.deepEqual(seen, [0, 1]);
});
