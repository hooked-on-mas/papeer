import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import { orderTranslatedFormulas } from '../../../src/features/reader/pdf/translatedFormulaOrder.ts';

function run(str: string, x: number, y: number, width: number, height = 10, hasEOL = false): TextItem {
  return { str, dir: 'ltr', transform: [height, 0, 0, height, x, y], width, height, fontName: 'serif', hasEOL };
}

function layerFor(items: TextItem[]) {
  type Span = { textContent: string; dataset: { pdfUnresolved?: string }; before(...others: Span[]): void; remove(): void };
  const nodes: Span[] = items.filter(item => item.str).map(item => ({
    textContent: item.str, dataset: {},
    before(...others: Span[]) {
      for (const span of others) span.remove();
      nodes.splice(nodes.indexOf(this), 0, ...others);
    },
    remove() { nodes.splice(nodes.indexOf(this), 1); },
  }));
  const layer = {
    querySelectorAll: () => nodes.slice(), querySelector: () => null,
    append(...others: Span[]) {
      for (const span of others) span.remove();
      nodes.push(...others);
    },
  } as unknown as HTMLElement;
  const content: TextContent = { items, styles: {}, lang: 'ja' };
  return { layer, content, nodes };
}

test('inline labels follow the recorded order, even on wrapped lines without a Japanese neighbor', () => {
  const { layer, content, nodes } = layerFor([
    run('値が', 10, 60, 20), run(' ', 30, 60, 26, 0), run('になる。', 56, 60, 40, 10, true),
    run(',', 30, 45, 4), run('次の行', 56, 45, 30, 10, true),
    run('x', 36, 44, 4, 6), run('x+1', 31, 59, 22, 8, true), run('x', 10, 44, 4, 6),
  ]);
  const original = structuredClone(content);
  const ordered = orderTranslatedFormulas(layer, content, JSON.stringify([
    [10, 60], [[56, 60], [31, 59, 'x+1']], [[30, 45], [10, 44, 'x']], [[56, 45], [36, 44.3, 'x']],
  ]));
  assert.equal(nodes.map(node => node.textContent).join(''), '値がx+1になる。x,x次の行');
  assert.deepEqual(ordered.items.flatMap(item => 'str' in item && item.str ? [item.str] : []), nodes.map(n => n.textContent));
  assert.equal(nodes[1].dataset.pdfUnresolved, 'true');
  assert.equal(nodes[0].dataset.pdfUnresolved, undefined);
  assert.deepEqual(content, original);
});

test('a preserved continuation precedes the next section, not the header or the other column', () => {
  const { layer, content, nodes } = layerFor([
    run('t; θ(ω))', 9, 65, 32), run(' = x(z, t; ζ(ω)).', 43, 65, 60, 10, true),
    run('A + B', 190, 66, 45), run('(3)', 260, 66, 10, 10, true), run('min J', 165, 35, 32),
    run('ページの見出し', 10, 130, 75, 10, true),
    run('確率変数', 10, 100, 40, 10, true), run('状態の等価な表現は', 10, 78, 90),
    run('確率過程', 10, 50, 45, 10, true),
    run('右の段の文章', 170, 82, 100, 10, true), run('次の文章', 170, 51, 45, 10, true),
    run('x(z,', 100, 78, 14),
  ]);
  const ordered = orderTranslatedFormulas(layer, content, JSON.stringify([
    [10, 130], [[10, 50], [100, 78, 'x(z,']], [[10, 50], [[10, 62, 104, 75]]],
    [[170, 51], [[260, 62, 275, 77], [190, 63, 238, 78]]], [null, [[165, 34, 197, 44]]],
  ]));
  const text = nodes.map(n => n.textContent);
  assert.deepEqual(text.slice(text.indexOf('確率変数'), text.indexOf('確率過程')),
    ['確率変数', '状態の等価な表現は', 'x(z,', 't; θ(ω))', ' = x(z, t; ζ(ω)).']);
  assert.deepEqual(text.slice(-5), ['右の段の文章', 'A + B', '(3)', '次の文章', 'min J']);
  assert.deepEqual(ordered.items.map(item => 'str' in item ? item.str : ''), text);
  assert.equal((ordered.items[text.indexOf(' = x(z, t; ζ(ω)).')] as TextItem).hasEOL, true);
});

test('clipped copies of a source equation are inserted just once', () => {
  const { layer, content, nodes } = layerFor([run('a = b', 12, 70, 35, 10, true), run('a = b', 12.000001, 69.999995, 35, 10, true),
    run('上の行', 10, 90, 95, 10, true), run('下の行', 10, 50, 95, 10, true)]);
  orderTranslatedFormulas(layer, content, JSON.stringify([[10, 90], [[10, 50], [[10, 66, 50, 78]]]]));
  assert.equal(nodes.map(n => n.textContent).join(''), '上の行a = b下の行');
});

test('a search label cannot obscure the next word at the same origin', () => {
  const { layer, content, nodes } = layerFor([run('ここで', 10, 70, 30), run('を得る。', 10, 58, 40),
    run('W', 10, 58.2, 5), run('Q', 42, 70, 8)]);
  orderTranslatedFormulas(layer, content, JSON.stringify([
    [10, 70], [[10, 70], [10, 58.2, 'W']], [[10, 58], [42, 70, 'Q']],
  ]));
  assert.equal(nodes.map(n => n.textContent).join(''), 'WここでQを得る。');
});

test('missing, invalid or mismatched data never triggers guessed ordering or inserts external text', () => {
  const { layer, content, nodes } = layerFor([run('値は', 10, 60, 20), run(' ', 30, 60, 22, 0),
    run('です。', 52, 60, 30), run('x', 31, 60, 7, 8)]);
  for (const raw of [undefined, 'no', '{}', '[]', '[[10,60],null]', '[[10,60],[[52,60],[31,60,"other"]]]',
    '[[10,60],[[52,45],[31,60,"x"]]]', '[[10,60],[[52,60],[[1,2]]]]']) {
    assert.equal(orderTranslatedFormulas(layer, content, raw), content);
  }
  assert.equal(nodes.map(n => n.textContent).join(''), '値は です。x');
  nodes[0].textContent = '違う';
  assert.equal(orderTranslatedFormulas(layer, content, '[[10,60],[[52,60],[31,60,"x"]]]'), content);
});
