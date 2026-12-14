import assert from 'node:assert/strict';
import { test } from 'node:test';
import { titleHighlightParts } from '../../src/features/library/catalog/titleHighlight.ts';

test('an empty query leaves the title unmarked', () => {
  assert.deepEqual(titleHighlightParts('Deep Learning', ''), [{ text: 'Deep Learning', hit: false }]);
  assert.deepEqual(titleHighlightParts('Deep Learning', ' 　 '), [{ text: 'Deep Learning', hit: false }]);
  assert.deepEqual(titleHighlightParts('', 'a'), []);
});

test('hits are case-insensitive and keep the original text', () => {
  assert.deepEqual(titleHighlightParts('Reinforcement learning-based', 'LEARN'), [
    { text: 'Reinforcement ', hit: false }, { text: 'learn', hit: true }, { text: 'ing-based', hit: false },
  ]);
});

test('every occurrence of every word is marked, split on ASCII and full-width spaces', () => {
  assert.deepEqual(titleHighlightParts('ab cd ab', 'ab　cd'), [
    { text: 'ab', hit: true }, { text: ' ', hit: false }, { text: 'cd', hit: true }, { text: ' ', hit: false }, { text: 'ab', hit: true },
  ]);
});

test('overlapping and adjacent hits merge', () => {
  assert.deepEqual(titleHighlightParts('abcdef', 'abc cde'), [{ text: 'abcde', hit: true }, { text: 'f', hit: false }]);
  assert.deepEqual(titleHighlightParts('abcd', 'ab cd'), [{ text: 'abcd', hit: true }]);
});

test('regular-expression characters and Japanese text match literally', () => {
  assert.deepEqual(titleHighlightParts('f(x)+1 強化学習', '(x)+ 学習'), [
    { text: 'f', hit: false }, { text: '(x)+', hit: true }, { text: '1 強化', hit: false }, { text: '学習', hit: true },
  ]);
});

test('no match returns the whole title as one plain part', () => {
  assert.deepEqual(titleHighlightParts('abc', 'zzz'), [{ text: 'abc', hit: false }]);
});
