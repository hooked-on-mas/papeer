import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { bindFormulaTex } from '../../../src/features/reader/pdf/translatedFormulaTex.ts';
import { pdfRangeTex, pdfRangeText } from '../../../src/lib/pdfSelection.ts';

const text = (value: string) => ({ nodeType: 3, nodeValue: value });
function span(value: string) {
  return { nodeType: 1, textContent: value, dataset: {} as Record<string, string>, childNodes: [text(value)] };
}
function range(...childNodes: unknown[]) {
  return { commonAncestorContainer: { nodeType: 1 }, cloneContents: () => ({ childNodes }) } as unknown as Range;
}
function example() {
  const spans = [span('fICNN'), span('から'), span('fICNN')];
  const layer = { querySelectorAll: () => spans } as unknown as HTMLElement;
  const content: TextContent = { lang: 'ja', styles: {}, items: spans.map((node, i) => ({
    str: node.textContent, dir: 'ltr', transform: [10, 0, 0, 10, i * 40, 715], height: 10, width: 30, fontName: 'serif', hasEOL: false,
  })) };
  return { spans, layer, content };
}

test('repeated search strings on one line use the formula at their own PDF position', () => {
  const { layer, spans, content } = example();
  bindFormulaTex(layer, content, JSON.stringify([
    [80.0002, 715, 'fICNN', '\\hat{f}_{\\mathrm{ICNN}}'], [0, 715, 'fICNN', 'f_{\\mathrm{ICNN}}'],
  ]));
  const selection = range(...spans, text('を'), { nodeName: 'BR' }, text('得る'));
  assert.equal(pdfRangeText(selection), 'fICNNからfICNNを得る');
  assert.equal(pdfRangeTex(selection)?.text, '$f_{\\mathrm{ICNN}}$から$\\hat{f}_{\\mathrm{ICNN}}$を得る');
  const only = { commonAncestorContainer: { nodeType: 3, parentElement: spans[0] },
    toString: () => 'fICNN', cloneContents: () => ({ childNodes: [text('fICNN')] }) } as unknown as Range;
  assert.equal(pdfRangeTex(only)?.text, '$f_{\\mathrm{ICNN}}$');
  const partial = { ...span('ICNN'), dataset: spans[0].dataset };
  assert.equal(pdfRangeTex(range(partial)), null);
  assert.equal(pdfRangeTex(range(partial, spans[1], spans[2])), null);
});

test('a cloned empty span at the end of the selection does not contribute its decoded glyph', () => {
  const glyph = span('\t');
  glyph.dataset.pdfGlyph = 'Ω';
  assert.equal(pdfRangeText(range(text('本文'), glyph)), '本文Ω');
  assert.equal(pdfRangeText(range(text('本文'), { ...span(''), dataset: glyph.dataset })), '本文');
});

test('a DOI stays usable even when the PDF marks a fragment of the URL as a formula', () => {
  const doi = span('10.1016/j'), variable = span('x');
  doi.dataset = { pdfPlain: doi.textContent, pdfTex: '10.1016/\\mathrm{j}' };
  variable.dataset = { pdfPlain: 'x', pdfTex: 'x' };
  const link = [text('https://doi.org/'), doi, text('.epsr.2026.113659')];
  for (const mode of ['strict', 'clip'] as const) {
    assert.equal(pdfRangeTex(range(...link), mode), null);
    assert.equal(pdfRangeTex(range(...link, text(' where '), variable), mode)?.text,
      'https://doi.org/10.1016/j.epsr.2026.113659 where $x$');
  }
});

test('missing, malformed, displaced or unsafe PDF metadata leaves plain copy alone', () => {
  const { layer, spans, content } = example();
  for (const data of [undefined, 'bad json', '{}', JSON.stringify([
    [0, 715, 'wrong', 'x'], [10, 715, 'fICNN', 'y'], [0, 720, 'fICNN', 'z'],
    [0, 715, 'fICNN', 'x$[link](url)$'], [0, 715, 'fICNN', '\\href{a}{b}'], [0, 715, 'fICNN', 'x_{a'],
  ])]) {
    bindFormulaTex(layer, content, data);
    assert.equal(pdfRangeTex(range(...spans)), null);
    assert.equal(pdfRangeText(range(...spans)), 'fICNNからfICNN');
  }
});

test('an unbound formula in the selection prevents a partial TeX copy', () => {
  const { layer, spans, content } = example();
  spans[0].dataset.pdfUnresolved = spans[2].dataset.pdfUnresolved = 'true';
  bindFormulaTex(layer, content, JSON.stringify([[0, 715, 'fICNN', 'f_{ICNN}']]));
  assert.equal(pdfRangeTex(range(...spans)), null);
  assert.equal(pdfRangeTex(range(spans[0]))?.text, '$f_{ICNN}$');
  assert.equal(pdfRangeText(range(...spans)), 'fICNNからfICNN');
  const clip = pdfRangeTex(range(...spans), 'clip');
  assert.equal(clip?.text, '$f_{ICNN}$からfICNN');
  assert.equal(clip?.partial, true);
  assert.equal(pdfRangeTex(range(spans[2]), 'clip'), null);
  assert.equal(pdfRangeTex(range(spans[0], text(' = '), spans[2]), 'clip'), null);
});

test('an incomplete label in a rectangle cannot replace text outside the rectangle', () => {
  const { layer, spans, content } = example();
  bindFormulaTex(layer, content, JSON.stringify([[0, 715, 'fICNN', 'f_{ICNN}'], [80, 715, 'fICNN', 'f_{ICNN}']]));
  const partial = { ...span('fIC'), dataset: spans[0].dataset };
  const clip = pdfRangeTex(range(partial, spans[1], spans[2]), 'clip');
  assert.equal(clip?.text, 'fICから$f_{ICNN}$');
  assert.equal(clip?.partial, true);
  assert.equal(pdfRangeTex(range(partial), 'clip'), null);
});

test('a fractional CropBox offset is accepted only for a unique search label', () => {
  const { layer, spans, content } = example();
  const data = JSON.stringify([[0, 714.701, 'fICNN', 'f_{ICNN}']]);
  bindFormulaTex(layer, content, data);
  assert.equal(pdfRangeTex(range(spans[0]))?.text, '$f_{ICNN}$');
  const ambiguous = example();
  const duplicate = ambiguous.content.items[2];
  assert.ok('transform' in duplicate);
  duplicate.transform[4] = 0;
  duplicate.transform[5] = 714.65;
  bindFormulaTex(ambiguous.layer, ambiguous.content, data);
  assert.equal(pdfRangeTex(range(...ambiguous.spans)), null);
});
