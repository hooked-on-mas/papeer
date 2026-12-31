import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryItem } from '../../src/runtime/edits/contracts.ts';
import { deskItems, deskRunningHead, latestReading, readingState } from '../../src/features/workspace/home/deskItems.ts';
import { BrowserRecentItems } from '../../src/adapters/browser/recentItems.ts';
import { readRecent, rememberRecent, withRecent } from '../../src/features/workspace/home/recentItems.ts';

const item = (id: string, value: Partial<LibraryItem> = {}) => ({ id, kind: 'pdf', title: id, read: false, tags: [], metadata: {}, ...value }) as LibraryItem;
const ids = (items: readonly { id: string }[]) => items.map(value => value.id);

test('the newest other-device position on an available paper is offered even without local history', () => {
  const items = [item('paper'), item('notebook', { kind: 'notebook' }), item('memo', { kind: 'markdown' })];
  const shelf = { elsewhere: (documentId: string) => ({ documentId, time: documentId === 'paper' ? 5 : 10,
    surface: 'original' as const, place: null, number: 3, total: 6, revision: 'version', pageId: 'page', device: 'iPad' as const }) };
  assert.equal(latestReading(items, shelf)?.item.id, 'notebook');
  assert.equal(latestReading([items[0]], shelf)?.item.id, 'paper');
  assert.equal(latestReading(items, { elsewhere: () => undefined }), undefined);
});

test('the desk shows what was opened last and nothing else, up to a few', () => {
  const items = [item('a'), item('b', { read: true }), item('c'), item('note', { kind: 'markdown' })];
  assert.deepEqual(ids(deskItems(items, ['note', 'c', 'gone'])), ['note', 'c']);
  assert.deepEqual(ids(deskItems(items, ['c', 'b', 'a'], 2)), ['c', 'b']); assert.deepEqual(deskItems(items, []), []);
});

test('an attached note opened last brings its paper to the desk once', () => {
  const items = [item('paper'), item('memo', { kind: 'markdown', ownerId: 'paper' })];
  assert.deepEqual(ids(deskItems(items, ['memo', 'paper'])), ['paper']);
});

test('a paper opened before is being read until it is marked read; notes have no reading state', () => {
  assert.deepEqual([readingState(item('a'), false), readingState(item('a'), true), readingState(item('a', { read: true }), true), readingState(item('n', { kind: 'notebook' }), true)],
    ['未読', '読みかけ', '既読', '']);
});

test('a running head names the venue and year, or the kind of note', () => {
  assert.equal(deskRunningHead(item('a', { metadata: { venue: 'ICRA', year: '2021' } })), 'ICRA  2021');
  assert.equal(deskRunningHead(item('a')), '');
  assert.equal(deskRunningHead(item('n', { kind: 'notebook' })), '手書きノート');
});

test('recently opened items are kept per library, newest first and without repeats', () => {
  const saved = new Map<string, string>();
  const store = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); } };
  const scope = { accountId: 'account', libraryId: 'one', epoch: 'epoch' }, port = new BrowserRecentItems(scope, store);
  assert.deepEqual(readRecent(port), []);
  for (const id of ['a', 'b', 'a']) rememberRecent(port, id);
  assert.deepEqual(readRecent(port), ['a', 'b']);
  assert.deepEqual(readRecent(new BrowserRecentItems({ ...scope, libraryId: 'two' }, store)), []);
  assert.equal(withRecent(Array.from({ length: 40 }, (_, index) => String(index)), 'new').length, 24);
});

test('unreadable or refused storage leaves the desk empty instead of failing', () => {
  const scope = { accountId: 'account', libraryId: 'one', epoch: 'epoch' };
  assert.deepEqual(readRecent(new BrowserRecentItems(scope, { getItem: () => '{broken', setItem: () => {} })), []);
  assert.doesNotThrow(() => rememberRecent(new BrowserRecentItems(scope, { getItem: () => null, setItem: () => { throw new Error('full'); } }), 'a'));
  assert.deepEqual(readRecent(undefined), []);
  assert.doesNotThrow(() => rememberRecent(undefined, 'a'));
});
