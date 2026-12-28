import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { FileArrivals, isStorageFull } from '../../src/runtime/edits/fileArrivals.ts';
import type { ResourceMetadata } from '../../src/runtime/edits/contracts.ts';
import { arrivalsText, fileArrivalText } from '../../src/features/library/files/fileArrivalText.ts';
import { arrivalOrder, itemFiles } from '../../src/features/library/files/itemFiles.ts';

const MB = 1_000_000;
const file = (id: string, byteLength = MB, mediaType = 'application/pdf', sha256 = id): ResourceMetadata => ({ id, sha256, mediaType, byteLength });
/** Files that arrive one by one, when the test says so. */
function receiver(arrivals: FileArrivals) {
  const started: string[] = [], held = new Map<string, { resolve(): void; reject(error: Error): void }>(), group = new AbortController();
  const attached = { start: () => { if (!arrivals.busy) void arrivals.run(metadata => new Promise((resolve, reject) => { started.push(metadata.id); held.set(metadata.id, { resolve, reject }); }), group.signal); } };
  const step = async (action: () => void) => { action(); await settle(); await settle(); };
  return { started, attached, group, open: () => step(() => { arrivals.attach(attached); attached.start(); }),
    finish: (id: string) => step(() => held.get(id)!.resolve()), fail: (id: string, error: Error = new Error('lost')) => step(() => held.get(id)!.reject(error)) };
}

test('files come in the given order, a few at a time; pictures first, unnamed ones last', async () => {
  const arrivals = new FileArrivals(), line = receiver(arrivals);
  arrivals.setMissing([file('translation', 20 * MB), file('b'), file('a'), file('summary', 2 * MB, 'text/html'), file('picture', 1000, 'image/png')]);
  arrivals.setOrder(['a', 'b', 'summary', 'gone']);
  await line.open(); assert.deepEqual(line.started, ['picture', 'a', 'b']);
  await line.finish('picture'); await line.finish('a'); assert.deepEqual(line.started, ['picture', 'a', 'b', 'summary', 'translation']);
  for (const id of ['b', 'summary', 'translation']) await line.finish(id);
  assert.equal(arrivals.getSnapshot().missing.size, 0); assert.equal(arrivals.busy, false);
});

test('a large file waits for room instead of filling the memory of a tablet', async () => {
  const arrivals = new FileArrivals(), line = receiver(arrivals);
  arrivals.setMissing([file('a', 20 * MB), file('b', 20 * MB), file('c', MB)]); arrivals.setOrder(['a', 'b', 'c']);
  await line.open(); assert.deepEqual(line.started, ['a']); await line.finish('a'); assert.deepEqual(line.started, ['a', 'b', 'c']);
});

test('what is opened comes at once, before all the rest, and the last one opened first', async () => {
  const arrivals = new FileArrivals(), line = receiver(arrivals);
  arrivals.setMissing(['a', 'b', 'c', 'd', 'e', 'f'].map(id => file(id, 12 * MB))); arrivals.setOrder(['a', 'b', 'c', 'd', 'e', 'f']);
  await line.open(); assert.deepEqual(line.started, ['a', 'b']);
  let read = 0; const want = async (id: string) => { await arrivals.want(id); read++; };
  const f = want('f'); await settle(); assert.deepEqual(line.started, ['a', 'b', 'f']);
  await line.finish('a'); assert.deepEqual(line.started, ['a', 'b', 'f'], 'the line is left to the open screen');
  const e = want('e'), d = want('d'); await settle(); assert.deepEqual(line.started, ['a', 'b', 'f', 'e']);
  await line.finish('f'); await f; assert.equal(read, 1); assert.deepEqual(line.started.slice(-1)[0], 'd');
  await line.finish('e'); await line.finish('d'); await Promise.all([e, d]);
  await arrivals.want('d'); assert.equal(line.started.slice(-1)[0], 'c');
});

test('with the rest held back, only what is opened or chosen comes, and the choice is remembered', async () => {
  let saved = false; const preference = { read: () => saved, write: (paused: boolean) => { saved = paused; } };
  const arrivals = new FileArrivals(preference), line = receiver(arrivals);
  arrivals.setMissing(['a', 'b', 'c'].map(id => file(id))); arrivals.setPaused(true); assert.equal(new FileArrivals(preference).getSnapshot().paused, true);
  await line.open(); assert.deepEqual(line.started, []);
  arrivals.prefer(['c', 'unknown']); await settle(); assert.deepEqual(line.started, ['c']); assert.equal(arrivals.getSnapshot().chosen, 1);
  await line.finish('c'); assert.equal(arrivals.getSnapshot().chosen, 0); assert.deepEqual(line.started, ['c']);
  arrivals.setPaused(false); await settle(); assert.deepEqual(line.started, ['c', 'a', 'b']);
});

test('a file that cannot be had does not hold up the others and is tried again later; a lost connection ends every wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const arrivals = new FileArrivals(), line = receiver(arrivals);
  await assert.rejects(arrivals.want('a'), /file-not-here/, 'nothing to receive from');
  arrivals.setMissing(['a', 'b', 'c', 'd'].map(id => file(id))); arrivals.setOrder(['a', 'b', 'c', 'd']);
  await line.open(); await line.fail('a'); assert.deepEqual(line.started, ['a', 'b', 'c', 'd']);
  for (const id of ['b', 'c', 'd']) await line.finish(id);
  assert.equal(arrivals.busy, false); assert.deepEqual([...arrivals.getSnapshot().missing.keys()], ['a']);
  await line.open(); assert.equal(line.started.length, 4); t.mock.timers.setTime(Date.now() + 10_000); await line.open(); assert.equal(line.started.length, 5);
  const wait = assert.rejects(arrivals.want('a'), /file-not-here/); arrivals.detach({ start: () => {} }); assert.equal(arrivals.getSnapshot().online, true);
  arrivals.detach(line.attached); await wait; assert.equal(arrivals.getSnapshot().online, false);
});

test('an opened file is asked for however many failed before it, and every wait gets an answer', async () => {
  const arrivals = new FileArrivals(), line = receiver(arrivals), ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  arrivals.setMissing(ids.map(id => file(id))); arrivals.setOrder(ids); await line.open(); assert.deepEqual(line.started, ['a', 'b', 'c']);
  await line.finish('a'); for (const id of ['b', 'c']) await line.fail(id); assert.deepEqual(line.started, ['a', 'b', 'c', 'd', 'e', 'f']);
  await line.fail('e'); assert.equal(line.started.length, 6, 'the rest waits'); assert.equal(arrivals.busy, true);
  const waits = ['g', 'b', 'c'].map(id => assert.rejects(arrivals.want(id), /lost/)); await settle(); assert.deepEqual(line.started.slice(6), ['g', 'b']);
  await line.fail('d'); await line.fail('f'); await line.fail('g'); assert.equal(line.started.slice(-1)[0], 'c'); await line.fail('b'); await line.fail('c'); await Promise.all(waits);
  assert.equal(arrivals.busy, false);
});

test('while everything fails, the rest is tried less and less often, whatever file is next', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const arrivals = new FileArrivals(), started: string[] = [], group = new AbortController();
  const attached = { start: () => { if (!arrivals.busy) void arrivals.run(async ({ id }) => { started.push(id); throw new Error('lost'); }, group.signal); } };
  arrivals.setMissing(Array.from({ length: 570 }, (_, index) => file(`file-${index}`, 4 * MB)));
  for (let second = 0; second < 3600; second += 10) { arrivals.attach(attached); attached.start(); for (let turn = 0; turn < 4; turn++) await settle(); t.mock.timers.setTime(Date.now() + 10_000); }
  assert.ok(started.length > 20 && started.length < 60, `${started.length} tries in an hour`);
  const before = started.length; arrivals.detach(attached); arrivals.attach(attached); attached.start(); await settle(); assert.ok(started.length > before, 'a new connection starts afresh');
});

test('a full device stops the rest until the reader goes on; an opened file is still tried and says why it cannot be kept', async () => {
  const full = Object.assign(new Error('no room'), { name: 'QuotaExceededError' }), arrivals = new FileArrivals(), line = receiver(arrivals), ids = ['a', 'b', 'c', 'd', 'e'];
  arrivals.setMissing(ids.map(id => file(id))); arrivals.setOrder(ids); await line.open(); await line.fail('a', full); assert.equal(arrivals.getSnapshot().full, true);
  await line.finish('b'); await line.finish('c'); await line.open(); assert.deepEqual(line.started, ['a', 'b', 'c'], 'nor does the next pass go on');
  const e = assert.rejects(arrivals.want('e'), (error: unknown) => isStorageFull(error)); await settle(); assert.equal(line.started.slice(-1)[0], 'e'); await line.fail('e', full); await e;
  arrivals.goOn(); await settle(); assert.equal(arrivals.getSnapshot().full, false); assert.deepEqual(line.started.slice(4), ['a', 'd', 'e']);
});

test('a login that comes while the one before is still winding down takes over from it', async () => {
  const arrivals = new FileArrivals(), before = receiver(arrivals), after = receiver(arrivals); arrivals.setMissing([file('a')]);
  await before.open(); before.group.abort(); arrivals.detach(before.attached); await after.open(); const a = arrivals.want('a'); await settle(); assert.deepEqual(after.started, []);
  await before.fail('a'); assert.deepEqual(after.started, ['a']); await after.finish('a'); await a;
});

test('one content completes every file that has it', async () => {
  const arrivals = new FileArrivals(), line = receiver(arrivals);
  arrivals.setMissing([file('a', MB, 'application/pdf', 'same'), file('b', MB, 'application/pdf', 'same')]);
  await line.open(); assert.equal(line.started.length, 1); const b = arrivals.want('b'); await line.finish('a'); await b; assert.equal(arrivals.getSnapshot().missing.size, 0);
});

test('the list says what is still to come, and an open paper why it is not shown yet', () => {
  const state = { missing: new Map([['a', file('a', 34 * MB)], ['b', file('b', 1200 * MB)]]), active: new Set<string>(), chosen: 0, online: true, paused: false, full: false };
  assert.deepEqual(arrivalsText(state), { text: '残り2件（1.2GB）を受信中', action: '止める' });
  assert.equal(arrivalsText({ ...state, paused: true })!.action, 'すべて受信'); assert.equal(arrivalsText({ ...state, online: false })!.action, '');
  assert.match(arrivalsText({ ...state, chosen: 1 })!.text, /^選んだ1件を先に受信中/);
  assert.deepEqual(arrivalsText({ ...state, chosen: 1, paused: true, full: true }), { text: '端末の空きが足りず停止中・残り2件（1.2GB）', action: '再開' });
  assert.equal(arrivalsText({ ...state, missing: new Map() }), null); assert.equal(arrivalsText(undefined), null);
  assert.equal(fileArrivalText(state, 'a'), 'PDFを受け取っています…（34MB）'); assert.match(fileArrivalText({ ...state, online: false }, 'a'), /まだこの端末にありません/);
  assert.equal(fileArrivalText(state, 'c'), ''); assert.equal(fileArrivalText(undefined, 'a'), '');
});

test('papers come before their summaries, the ones opened last first; choosing a paper takes in what belongs to it', async () => {
  const item = (id: string, kind: 'pdf' | 'attachment' | 'markdown', ownerId: string | null = null) => ({ id, kind, ownerId, ...(kind === 'markdown' ? {} : { resourceId: `file-${id}` }) });
  const items = [item('a', 'pdf'), item('a-summary', 'attachment', 'a'), item('b', 'pdf'), item('note', 'markdown'), item('c', 'pdf')];
  assert.deepEqual(arrivalOrder(items, ['c', 'gone']), ['file-c', 'file-a', 'file-b', 'file-a-summary']);
  assert.deepEqual(await itemFiles({ read: async () => { throw new Error('unreadable'); } }, ['a'], items), ['file-a', 'file-a-summary']);
});
