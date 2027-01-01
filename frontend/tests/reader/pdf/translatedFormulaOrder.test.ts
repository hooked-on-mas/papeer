import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import { orderTranslatedFormulas } from '../../../src/features/reader/pdf/translatedFormulaOrder.ts';

function run(str: string, x: number, y: number, width: number, height = 10, hasEOL = false): TextItem {
  return { str, dir: 'ltr', transform: [height, 0, 0, height, x, y], width, height, fontName: 'serif', hasEOL };
}

function layerFor(items: TextItem[]) {
  type Span = { textContent: string; replaceWith(...others: Span[]): void; before(...others: Span[]): void; after(...others: Span[]): void };
  const nodes: Span[] = items.filter(item => item.str).map(item => ({
    textContent: item.str, dataset: {},
    replaceWith(...others: typeof nodes) { move(this, 0, 1, others); },
    before(...others: typeof nodes) { move(this, 0, 0, others); },
    after(...others: typeof nodes) { move(this, 1, 0, others); },
  }));
  function move(node: typeof nodes[number], offset: number, count: number, moved: typeof nodes) {
    for (const span of moved) nodes.splice(nodes.indexOf(span), 1);
    nodes.splice(nodes.indexOf(node) + offset, count, ...moved);
  }
  const layer = { querySelectorAll: () => nodes.slice() } as unknown as HTMLElement;
  const content: TextContent = { items, styles: {}, lang: 'ja' };
  return { layer, content, nodes };
}

test('an equation in the trailing search layer replaces only its own gap in the Japanese sentence', () => {
  const { layer, content, nodes } = layerFor([
    run('値が', 10, 60, 20), run(' ', 30, 60, 26, 0), run('になる。', 56, 60, 40, 10, true),
    run('次の行', 10, 45, 30), run(' ', 40, 45, 25, 0), run('です', 65, 45, 20, 10, true),
    run('x+1', 31, 59, 22, 8, true), run('y', 41, 44, 4, 6),
  ]);
  const original = structuredClone(content);
  const ordered = orderTranslatedFormulas(layer, content);
  const text = nodes.map(node => node.textContent);
  assert.equal(text.join(''), '値がx+1になる。次の行yです');
  assert.deepEqual(ordered.items.flatMap(item => 'str' in item && item.str ? [item.str] : []), text);
  assert.deepEqual(content, original);
});

test('equations at both edges stay on the line they belong to', () => {
  const { layer, content, nodes } = layerFor([
    run('のとき', 26, 60, 30, 10, true), run('次の行', 10, 45, 30, 10, true),
    run('x', 15, 59, 7, 8), run('y', 57, 60, 5, 7),
  ]);
  const result = orderTranslatedFormulas(layer, content);
  assert.equal(nodes.map(node => node.textContent).join(''), 'xのときy次の行');
  assert.equal((result.items[2] as TextItem).hasEOL, true);
});

test('a line-leading equation can be much wider than its flattened search label', () => {
  const { layer, content, nodes } = layerFor([
    run('と異なる。', 10, 60, 50, 9, true), run('である。', 71, 48, 36, 9, true),
    run('z(k + 1) = z1', 10, 47, 36, 7),
  ]);
  orderTranslatedFormulas(layer, content);
  assert.equal(nodes.map(node => node.textContent).join(''), 'と異なる。z(k + 1) = z1である。');
});

test('leave in-order text, unrelated lines and a mismatched layer alone', () => {
  const { layer, content, nodes } = layerFor([run('値は', 10, 60, 20), run(' ', 30, 60, 22, 0),
    run('です。', 52, 60, 30), run('x', 31, 40, 7, 8)]);
  assert.equal(orderTranslatedFormulas(layer, content), content);
  content.items.push(run('z', 31, 60, 8, 7));
  assert.equal(orderTranslatedFormulas(layer, content), content);
  assert.equal(nodes.map(node => node.textContent).join(''), '値は です。x');
});
