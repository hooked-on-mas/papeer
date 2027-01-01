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

test('a tall leading fraction stays with the prose beside it, not the next line', () => {
  const { layer, content, nodes } = layerFor([
    run('射影', 46, 89, 16, 8, true), run('によって得られる。', 46, 74, 72, 8, true),
    run('次の行', 46, 61, 24, 8, true), run('ai := 〈fφi〉', 10, 70, 36, 13),
  ]);
  orderTranslatedFormulas(layer, content);
  assert.equal(nodes.map(n => n.textContent).join(''), '射影ai := 〈fφi〉によって得られる。次の行');
});

test('a comma or accent between two formula images stays in reading order at a line edge', () => {
  const { layer, content, nodes } = layerFor([
    run(',', 15, 60, 3), run(' ', 18, 60, 10, 0), run('のサンプル', 28, 60, 50, 10, true),
    run('このとき、', 10, 45, 50), run(' ', 60, 45, 24, 0), run('ˆ', 84, 45, 4, 10, true),
    run('δ', 10, 60, 5, 7), run('w', 20, 60, 5, 7), run('∥xt −', 60, 44, 23, 8), run('xt∥', 88, 44, 12, 8),
  ]);
  const ordered = orderTranslatedFormulas(layer, content);
  const text = nodes.map(node => node.textContent).join('');
  assert.equal(text, 'δ,wのサンプルこのとき、∥xt −ˆxt∥');
  assert.equal(ordered.items.map(item => 'str' in item ? item.str : '').join(''), text);
});

test('multiple adjacent images stay at the line edge and cannot pull in the other column', () => {
  const { layer, content, nodes } = layerFor([
    run('の場合、', 10, 70, 40, 10, true), run('2', 52, 50, 5), run(' ', 57, 50, 25, 0),
    run('¯', 82, 50, 4), run(' ', 86, 50, 8, 0), run('が成り立つ', 94, 50, 50, 10, true),
    run('x 〜', 50, 70, 20, 8), run(' ', 70, 70, 2, 0), run('N(x)', 72, 68, 35, 10, true),
    run('∥x∥', 10, 48, 40, 12), run('ε', 88, 50, 5, 8), run('Z', 220, 70, 6, 8),
  ]);
  orderTranslatedFormulas(layer, content);
  assert.equal(nodes.map(n => n.textContent).join(''), 'の場合、x 〜N(x)∥x∥2 ¯εが成り立つ Z');
});

test('leave in-order text, unrelated lines and a mismatched layer alone', () => {
  const { layer, content, nodes } = layerFor([run('値は', 10, 60, 20), run(' ', 30, 60, 22, 0),
    run('です。', 52, 60, 30), run('x', 31, 40, 7, 8)]);
  assert.equal(orderTranslatedFormulas(layer, content), content);
  content.items.push(run('z', 31, 60, 8, 7));
  assert.equal(orderTranslatedFormulas(layer, content), content);
  assert.equal(nodes.map(node => node.textContent).join(''), '値は です。x');
});
