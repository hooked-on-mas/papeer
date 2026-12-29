import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PdfTextCache } from '../../../src/features/library/query/pdfTextCache.ts';

const text = new Map([[1, 'sleep']]), signal = new AbortController().signal;

test('temporary failures back off and retry from memory while cached reads remain available', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let attempts = 0;
  const cache = new PdfTextCache({
    read: async () => text,
    write: async () => { if (++attempts <= 2) throw new Error('temporary'); },
  });
  const retry = () => cache.maintain(new Set(), new Set(['first']), new Set(), signal);
  await cache.save('file:first', 'first', text);
  assert.equal(cache.get('file:first'), text);
  assert.equal(await cache.read('other:second', 'second'), text);
  const delay = cache.retryIn;
  await retry(); assert.equal(attempts, 1);
  t.mock.timers.tick(delay); await retry();
  assert.equal(attempts, 2); assert.ok(cache.retryIn > delay);
  t.mock.timers.tick(cache.retryIn); await retry();
  assert.equal(attempts, 3); assert.equal(cache.paused, false);
  await retry(); assert.equal(attempts, 3);
});

test('quota pressure removes obsolete PDF text first, retries the failed write and keeps recent text', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const disk = new Set(['recent', 'older', 'replaced']);
  let writes = 0;
  const cache = new PdfTextCache({
    read: async sha => disk.has(sha) ? text : undefined,
    write: async sha => {
      if (++writes === 1) throw new DOMException('full', 'QuotaExceededError');
      disk.add(sha);
    },
    remove: async hashes => { for (const hash of hashes) disk.delete(hash); },
  });
  await cache.save('file:new', 'new', text);
  t.mock.timers.tick(cache.retryIn);
  await cache.maintain(new Set(disk), new Set(['recent', 'older', 'new']), new Set(['recent']), signal);
  assert.deepEqual([...disk], ['recent', 'older', 'new']);
  assert.equal(writes, 2);
});

test('a low space estimate prevents background writes and protects recently read papers', async () => {
  const removed: string[] = [];
  let writes = 0;
  const cache = new PdfTextCache({
    read: async () => text, write: async () => { writes++; },
    lowSpace: async () => true, remove: async hashes => { removed.push(...hashes); },
  });
  const all = new Set(['recent', 'old']);
  await cache.maintain(new Set(all), all, new Set(['recent']), signal);
  await cache.save('new', 'new', text);
  assert.deepEqual(removed, ['old']); assert.equal(writes, 0);
  assert.equal(cache.get('new'), text);
  assert.equal(await cache.read('recent', 'recent'), text);
});
