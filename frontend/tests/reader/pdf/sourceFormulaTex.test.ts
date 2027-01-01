import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PDFPageProxy, TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import { bindSourceFormulaTex } from '../../../src/features/reader/pdf/sourceFormulaTex.ts';
import { pdfBoxSelection } from '../../../src/features/reader/pdf/pdfBoxSelection.ts';
import { pdfRangeTex, pdfRangeText } from '../../../src/lib/pdfSelection.ts';

const ops = { setFont: 1, setTextMatrix: 2, showText: 3 };
function run(str: string, x: number, width: number, size = 9, y = 72, fontName = 'roman'): TextItem {
  return { str, transform: [size, 0, 0, size, x, y], fontName, width, height: size, dir: 'ltr', hasEOL: false };
}
function example(items: TextItem[], breaks: number[] = []) {
  const content: TextContent = { items, styles: {}, lang: 'en' };
  const spans = items.map((item, i) => ({ nodeType: 1, dataset: {}, textContent: item.str,
    nextSibling: breaks.includes(i) ? { nodeType: 1, nodeName: 'BR' } : null,
    childNodes: [{ nodeType: 3, nodeValue: item.str }] }));
  const layer = { querySelectorAll: () => spans } as unknown as HTMLElement;
  const page = { commonObjs: new Map([['greek', { name: 'ABCDEF+MMGreekItalic' }], ['roman', { name: 'Times-Roman' }],
    ['italic', { name: 'CMMI10' }], ['bold', { name: 'MinionPro-BoldIt' }], ['set', { name: 'MSBM10' }],
    ['cal', { name: 'STIXMathCalligraphy-Regular' }], ['stix', { name: 'STIXMath-Italic' }],
    ['mt', { name: 'ABCDEF+MTMI', differences: { 4: 'Theta1', 9: 'Omega1' } }]]),
    async getOperatorList() {
      return { fnArray: [ops.setFont, ops.setTextMatrix, ops.showText, ops.setTextMatrix, ops.showText],
        argsArray: [['greek', 1], [[7.65, 0, 0, 7.65, 35, 72]], [[{ unicode: 't', width: 613 }]],
          [[4.74, 0, 0, 4.74, 40, 71.3]], [[{ unicode: 'w', width: 600 }]]] };
    } } as unknown as PDFPageProxy;
  const range = (from = 0, to = spans.length) => ({ commonAncestorContainer: { nodeType: 1 },
    cloneContents: () => ({ childNodes: spans.slice(from, to).flatMap(s => s.nextSibling ? [s, s.nextSibling] : [s]) }) }) as unknown as Range;
  return { spans, range, bind: (active = true) => bindSourceFormulaTex(layer, content, page, ops, () => active) };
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

test('keep the whole offset in the index and the subscript on the last factor', async () => {
  const { bind, range } = example([
    run('x', 0, 5, 9, 72, 'italic'), run('i', 5, 2, 6, 70), run('+', 7, 5, 6, 70), run('1', 12, 3, 6, 70),
    run(' ', 15, 2, 0), run('=', 17, 6), run(' ', 23, 2, 0),
    run('Ax', 25, 11, 9, 72, 'italic'), run('i', 36, 2, 6, 70), run('+', 40, 6),
    run('Bu', 48, 11, 9, 72, 'italic'), run('i', 59, 2, 6, 70),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range())?.text, '$x_{i+1}=Ax_{i}+Bu_{i}$');
  assert.equal(pdfRangeText(range()), 'xi+1 = Axi+Bui');
  assert.equal(pdfRangeTex(range(0, 4))?.text, '$x_{i+1}$');
  assert.equal(pdfRangeTex(range(7, 9))?.text, '$Ax_{i}$');
  assert.equal(pdfRangeTex(range(0, 2)), null);
  assert.equal(pdfRangeTex(range(0, 3)), null);
});

test('a comma at index height belongs to the subscript, a baseline comma separates variables', async () => {
  for (const index of [true, false]) {
    const size = index ? 6 : 9, y = index ? 70 : 72;
    const { bind, range } = example([
      run('x', 20, 6, 9, 72, 'italic'), run('i', 26, 3, 6, 70, 'italic'),
      run(',', 29, 2, size, y), run('j', 31, 3, size, y, 'italic'),
    ]);
    await bind();
    assert.equal(pdfRangeTex(range())?.text, index ? '$x_{i,j}$' : '$x_{i}$,$j$');
    if (index) assert.equal(pdfRangeTex(range(0, 2)), null);
  }
});

test('a zero-height space or multiplication inside a superscript cannot end a formula early', async () => {
  const { bind, range } = example([
    run('θ', 0, 4, 10), run(' ', 4, .1, 0), run('∗', 5, 3, 7, 76), run(' or ', 8, 12),
    run('R', 20, 7, 10, 72, 'set'), run('n', 27, 4, 7, 76), run('×', 31, 5, 7, 76), run('m', 36, 5, 7, 76),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range(0, 1)), null);
  assert.equal(pdfRangeTex(range(0, 3))?.text, '$\\theta^{\\ast}$');
  assert.equal(pdfRangeTex(range(4, 6)), null);
  assert.equal(pdfRangeTex(range(4))?.text, '$\\mathbb{R}^{n\\times m}$');
});

test('a line drawn in font order can omit operands even when a selection looks complete', async () => {
  const { bind, range } = example([
    run('vector ', 0, 28), run('i', 28, 4, 8, 72, 'greek'), run(' is Gaussian: ', 32, 47),
    run('Normal ( , )', 94, 42), run('b C', 112, 17), run('+', 84, 7),
  ]);
  await bind();
  assert.equal(pdfRangeText(range(0, 4)), 'vector i is Gaussian: Normal ( , )');
  assert.equal(pdfRangeTex(range(0, 4)), null);
});

test('reject stacked and unresolved scripts without losing independent simple subscripts', async () => {
  const { bind, range } = example([
    run('χ', 0, 5, 9), run('2', 6, 3, 6, 75), run('n', 5, 3, 6, 69, 'italic'), run('x', 8, 2, 5, 68),
    run('R', 20, 7, 9, 72, 'set'), run('ell', 27, 6, 6, 75),
    run('n', 44, 5, 9, 72, 'italic'), run('x', 49, 4, 6, 70),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range(0, 4)), null);
  assert.equal(pdfRangeTex(range(4, 6)), null);
  assert.equal(pdfRangeTex(range(6))?.text, '$n_{x}$');
});

test('a function on the right of an equation retains its argument', async () => {
  const { bind, range } = example([
    run('x', 0, 5), run('0', 5, 3, 6, 70), run('=', 10, 7), run('x', 19, 5, 9, 72, 'italic'),
    run('(', 24, 3), run('k', 27, 4), run(')', 31, 3),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range())?.text, '$x_{0}=x(k)$');
  assert.equal(pdfRangeTex(range(0, 4)), null);
});

test('mixed paragraphs use the actual font encoding, including STIX sets and multi-letter indices', async () => {
  const { bind, range } = example([
    run('sets ', 0, 20), run('\x09', 20, 7, 9, 72, 'mt'), run('⊆', 27, 7), run('\x04', 34, 7, 9, 72, 'mt'),
    run(' and ', 42, 20), run('𝑔', 62, 4, 9, 72, 'stix'), run('∈', 68, 6), run('\ue233', 75, 6, 9, 72, 'cal'),
    run(' with ', 82, 22), run('𝑝', 104, 4, 9, 72, 'stix'), run('𝑃 𝑉', 108, 8, 6, 70, 'stix'),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range(), 'clip')?.text, 'sets $\\Omega\\subseteq \\Theta$ and $g\\in \\mathcal{G}$ with $p_{PV}$');
  assert.equal(pdfRangeText(range()).endsWith('𝑝𝑃 𝑉'), true);
});

test('a visible MTMI glyph encoded as a tab is selectable in a rectangle', async () => {
  const { spans, bind } = example([run('\t', 20, 7, 9, 72, 'mt')]);
  await bind();
  const bounds = { x: 0, y: 0, width: 1, height: 1 };
  const rect = () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 });
  const childNodes: unknown[] = [];
  const selected = { childNodes, hasChildNodes: () => !!childNodes.length, append: (node: unknown) => childNodes.push(node) };
  const textLayer = {
    dataset: {}, getBoundingClientRect: rect,
    querySelectorAll: () => [{ ...spans[0], getBoundingClientRect: rect, cloneNode: () => ({ ...spans[0] }) }],
    ownerDocument: { createElement: () => selected, createRange: () => ({
      selectNodeContents() {}, commonAncestorContainer: selected, cloneContents: () => selected,
    }) },
  };
  const result = pdfBoxSelection({ textLayer, isCurrent: () => true } as unknown as Parameters<typeof pdfBoxSelection>[0], bounds);
  assert.equal(result?.text, 'Ω');
  assert.equal(result?.math?.text, '$\\Omega$');
});

test('a script glued to prose and a nested index painted before the base keep the prose and punctuation', async () => {
  const { bind, range } = example([
    run('state ', 0, 20), run('x', 20, 4, 9, 72, 'italic'), run('0 also has density ', 24, 60, 5.6, 71.3),
    run('.', 96, 2), run('x', 90, 3, 5.6, 71.3, 'italic'), run('0', 93, 2, 4, 70.9),
    run('t', 85, 4.7, 7.65, 72, 'greek'),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range(), 'clip')?.text, 'state $x_{0}$ also has density $\\rho_{x_{0}}$.');
  assert.equal(pdfRangeTex(range(0, 2), 'clip'), null);
});

test('an index interval and paired up/down reserves stay complete in mixed prose', async () => {
  const { bind, range } = example([
    run('𝑖', 0, 3, 8, 72, 'stix'), run(' ', 3, 2, 0),
    run('= [0', 5, 14, 8, 72, 'stix'), run(', 𝐾', 19, 9, 8, 72, 'stix'), run(']', 28, 3, 8, 72, 'stix'),
    run(' and ', 31, 19), run('𝑅', 50, 6, 8, 72, 'stix'), run('↑', 56, 3, 6, 76),
    run('𝑔', 56, 3, 6, 70, 'stix'), run(' ', 59, 1, 0), run(', 𝑅', 60, 9, 8, 72, 'stix'), run('↓', 69, 3, 6, 76),
    run('𝑔', 69, 3, 6, 70, 'stix'),
  ], [7, 11]);
  await bind();
  assert.equal(pdfRangeTex(range(), 'clip')?.text, '$i=[0,K]$ and $R_{g}^{\\uparrow},R_{g}^{\\downarrow}$');
  assert.equal(pdfRangeTex(range(6, 8), 'clip'), null);
  assert.equal(pdfRangeTex(range(0, 4), 'clip'), null);
});

test('keep vector and set typefaces, reject damaged or unresolved equations', async () => {
  const { bind, range } = example([
    run('x', 0, 5, 9, 72, 'bold'), run('k', 5, 3, 6, 70), run('∈', 10, 6),
    run('R', 18, 7, 9, 72, 'set'), run('n', 25, 4, 6, 75),
    run('\x14', 31, 6), run('σ', 39, 6), run(' ∼ N (0, σ2)', 45, 35),
  ]);
  await bind();
  assert.equal(pdfRangeTex(range(0, 5))?.text, '$\\boldsymbol{x}_{k}\\in \\mathbb{R}^{n}$');
  assert.equal(pdfRangeTex(range(0, 6)), null);
  assert.equal(pdfRangeTex(range(6)), null);
});
