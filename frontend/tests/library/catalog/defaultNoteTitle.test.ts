import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultNoteTitle } from '../../../src/features/library/catalog/defaultNoteTitle.ts';

test('a standalone note is offered 無題のノート', () => {
  assert.equal(defaultNoteTitle(null, []), '無題のノート');
});

test('an attached note is named after its document without .pdf', () => {
  assert.equal(defaultNoteTitle('Attention Is All You Need.pdf', []), 'Attention Is All You Need のメモ');
  assert.equal(defaultNoteTitle('論文A', []), '論文A のメモ');
});

test('names already used beside it are skipped with a number', () => {
  assert.equal(defaultNoteTitle(null, ['無題のノート']), '無題のノート 2');
  assert.equal(defaultNoteTitle('論文A.PDF', ['論文A のメモ', '論文A のメモ 2']), '論文A のメモ 3');
  assert.equal(defaultNoteTitle(null, ['無題のノート', '無題のノート 3']), '無題のノート 2');
});

test('an empty document name still gives a usable name', () => {
  assert.equal(defaultNoteTitle('.pdf', []), '無題 のメモ');
});
