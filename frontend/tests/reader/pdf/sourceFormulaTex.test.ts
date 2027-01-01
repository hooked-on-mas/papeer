import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PDFPageProxy, TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import { bindSourceFormulaTex } from '../../../src/features/reader/pdf/sourceFormulaTex.ts';
import { pdfRangeTex, pdfRangeText } from '../../../src/lib/pdfSelection.ts';

const ops = { setFont: 1, setTextMatrix: 2, showText: 3 };
function run(str: string, x: number, width: number, size = 9, y = 72, fontName = 'roman'): TextItem {
  return { str, transform: [size, 0, 0, size, x, y], fontName, width, height: size, dir: 'ltr', hasEOL: false };
}
function example(items: TextItem[]) {
  const content: TextContent = { items, styles: {}, lang: 'en' };
  const spans = items.map(item => ({ nodeType: 1, dataset: {}, textContent: item.str,
    childNodes: [{ nodeType: 3, nodeValue: item.str }] }));
  const layer = { querySelectorAll: () => spans } as unknown as HTMLElement;
  const page = { commonObjs: new Map([['greek', { name: 'ABCDEF+MMGreekItalic' }], ['roman', { name: 'Times-Roman' }]]),
    async getOperatorList() {
      return { fnArray: [ops.setFont, ops.setTextMatrix, ops.showText, ops.setTextMatrix, ops.showText],
        argsArray: [['greek', 1], [[7.65, 0, 0, 7.65, 35, 72]], [[{ unicode: 't', width: 613 }]],
          [[4.74, 0, 0, 4.74, 40, 71.3]], [[{ unicode: 'w', width: 600 }]]] };
    } } as unknown as PDFPageProxy;
  const range = (from = 0, to = spans.length) => ({ commonAncestorContainer: { nodeType: 1 },
    cloneContents: () => ({ childNodes: spans.slice(from, to) }) }) as unknown as Range;
  return { range, bind: (active = true) => bindSourceFormulaTex(layer, content, page, ops, () => active) };
}

test('the source text layer preserves ordinary text, but TeX follows visual script and punctuation order', async () => {
  const { bind, range } = example([
    run('given ', 0, 15), run(',', 29, 2), run('w', 25, 4, 5.6, 71.3), run('t', 20, 4.7, 7.65, 72, 'greek'),
    run(' ', 31, 4), run(',', 43, 2), run('tw', 35, 8, 7.65, 72, 'greek'), run(' and ', 45, 17),
    run(',', 70, 2), run('t', 62, 4.7, 7.65, 72, 'greek'), run('i', 67, 3, 4.74, 71.3, 'greek'), run(' respectively', 73, 50),
  ]);
  await bind();
  assert.equal(pdfRangeText(range()), 'given ,wt ,tw and ,ti respectively');
  assert.equal(pdfRangeTex(range())?.text, 'given $\\rho_{w}$, $\\rho_{\\varsigma}$, and $\\rho_{\\theta}$, respectively');
  assert.equal(pdfRangeTex(range(2, 4))?.text, '$\\rho_{w}$');
  assert.equal(pdfRangeTex(range(1, 3)), null);
});

test('a script needs compatible positions and size, and ordinary Latin text is not Greek', async () => {
  const { bind, range } = example([
    run('tw', 0, 7), run(' t ', 7, 6), run('w', 13, 4), run('x', 23, 5), run('2', 28, 4, 6, 75),
    run(' or ', 33, 13), run('ρ', 46, 5), run('θ', 51, 3, 6, 70),
  ]);
  await bind(false);
  assert.equal(pdfRangeTex(range()), null);
  await bind();
  assert.equal(pdfRangeTex(range())?.text, 'tw t w$x^{2}$ or $\\rho_{\\theta}$');
});
