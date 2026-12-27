import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryItem } from '../../src/runtime/edits/contracts.ts';
import { deskItems, deskRunningHead } from '../../src/features/workspace/home/deskItems.ts';
import { BrowserRecentItems } from '../../src/adapters/browser/recentItems.ts';
import { readRecent, rememberRecent, withRecent } from '../../src/features/workspace/home/recentItems.ts';

const item = (id: string, value: Partial<LibraryItem> = {}) => ({ id, kind: 'pdf', title: id, read: false, tags: [], metadata: {}, ...value }) as LibraryItem;
const ids = (items: readonly { id: string }[]) => items.map(value => value.id);

test('the desk shows what was opened last, then the unread papers not already there', () => {
  const items = [item('a'), item('b', { read: true }), item('c'), item('note', { kind: 'markdown' })];
  const desk = deskItems(items, ['note', 'c', 'gone']);
  assert.deepEqual(ids(desk.recent), ['note', 'c']);
  assert.deepEqual(ids(desk.unread), ['a']);
  assert.equal(desk.unreadCount, 2, 'the count covers every unread paper, also those shown as recent');
});

test('an attached note opened last brings its paper to the desk once', () => {
  const items = [item('paper'), item('memo', { kind: 'markdown', ownerId: 'paper' })];
  assert.deepEqual(ids(deskItems(items, ['memo', 'paper']).recent), ['paper']);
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
