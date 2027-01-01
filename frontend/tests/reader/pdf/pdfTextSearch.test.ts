import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPdfTextMatches, pdfSearchOrder, PDF_SEARCH_PAGE_LIMIT, type PdfSearchCursor } from '../../../src/features/reader/pdf/pdfTextSearch.ts';

test('search returns original UTF-16 offsets for normalized graphemes and expansions', () => {
  assert.deepEqual(findPdfTextMatches('研究 ＡＢＣ 結果', 'abc').matches, [{ start: 3, end: 6 }]);
  assert.deepEqual(findPdfTextMatches('😀 Cafe\u0301 Ａ ﬃ', 'CAFÉ').matches, [{ start: 3, end: 8 }]);
  assert.deepEqual(findPdfTextMatches('😀 Cafe\u0301 Ａ ﬃ', 'ffi').matches, [{ start: 11, end: 12 }]);
});

test('words are found together where a line ends between them, at their places in the page', () => {
  const text = 'a wheel \nloader and  a ﬁne\r\nwheel loader';
  assert.deepEqual(findPdfTextMatches(text, 'wheel  loader').matches.map(({ start, end }) => text.slice(start, end)), ['wheel \nloader', 'wheel loader']);
  assert.deepEqual(findPdfTextMatches(text, 'fine wheel').matches.map(({ start, end }) => text.slice(start, end)), ['ﬁne\r\nwheel']);
});

test('successive words in the same PDF page keep the original character positions', async () => {
  const { searchPdfPages } = await import('../../../src/features/reader/pdf/pdfTextSearch.ts');
  const source = { text: 'ﬃ 研究 Cafe\u0301', anchors: [] };
  async function* pages() { yield { id: 'p', backgroundRevision: 'r', text: async () => source }; }
  const search = async (text: string) => (await searchPdfPages(pages(), text, new AbortController().signal)).hits.map(hit => [hit.start, hit.end]);
  assert.deepEqual(await search('ffi'), [[0, 1]]);
  assert.deepEqual(await search('café'), [[5, 10]]);
  source.text = 'new page';
  assert.deepEqual(await search('café'), []);
});
test('search reports truncated matches and refuses excessive page text', () => {
  assert.deepEqual(findPdfTextMatches('a a a', 'a', 2), { matches: [{ start: 0, end: 1 }, { start: 2, end: 3 }], limited: true });
  assert.throws(() => findPdfTextMatches('x'.repeat(PDF_SEARCH_PAGE_LIMIT + 1), 'x'), /too-large/);
});

test('incremental search stops stale asynchronous results after cancellation', async () => {
  const { searchPdfPages } = await import('../../../src/features/reader/pdf/pdfTextSearch.ts');
  const controller = new AbortController();
  let finish: (value: { text: string; anchors: [] }) => void = () => {};
  async function* pages() { yield { id: 'p', backgroundRevision: 'r', text: () => new Promise<{ text: string; anchors: [] }>(resolve => { finish = resolve; }) }; }
  const pending = searchPdfPages(pages(), 'a', controller.signal);
  await Promise.resolve(); controller.abort(); finish({ text: 'a', anchors: [] });
  await assert.rejects(pending, { name: 'AbortError' });
});

test('incremental hits preserve page identity and match the text item anchor', async () => {
  const { searchPdfPages } = await import('../../../src/features/reader/pdf/pdfTextSearch.ts');
  async function* pages() { yield { id: 'p', backgroundRevision: 'r', text: async () => ({ text: 'one two', anchors: [{ start: 4, end: 7, x: .1, y: .7, width: .2, height: .05 }] }) }; }
  assert.deepEqual(await searchPdfPages(pages(), 'two', new AbortController().signal),
    { hits: [{ pageId: 'p', backgroundRevision: 'r', start: 4, end: 7, y: .7, rects: [{ x: .1, y: .7, width: .2, height: .05 }] }], limited: false });
});

test('a hit covers only the matched word of its line unless the text cannot be narrowed', async () => {
  const { searchPdfPages } = await import('../../../src/features/reader/pdf/pdfTextSearch.ts');
  const line = { start: 0, end: 8, x: 0, y: .5, width: .8, height: .05 };
  const rects = async (anchor: typeof line & { at?: ((offset: number) => number) | null }) => {
    async function* pages() { yield { id: 'p', backgroundRevision: 'r', text: async () => ({ text: 'one four', anchors: [anchor] }) }; }
    return (await searchPdfPages(pages(), 'four', new AbortController().signal)).hits[0].rects;
  };
  assert.deepEqual(await rects(line), [{ x: .4, y: .5, width: .4, height: .05 }]);
  assert.deepEqual(await rects({ ...line, at: offset => offset === 4 ? .25 : 1 }), [{ x: .2, y: .5, width: .8 * .75, height: .05 }]);
  assert.deepEqual(await rects({ ...line, at: null }), [{ x: 0, y: .5, width: .8, height: .05 }]);
});

test('previous starts at the nearest hit even when the forward results have reached the cap', async () => {
  const { searchPdfPages } = await import('../../../src/features/reader/pdf/pdfTextSearch.ts');
  const pages = Array.from({ length: 150 }, (_, i) => ({ id: String(i + 1), backgroundRevision: 'r',
    text: async () => ({ text: i === 29 ? '' : 'x '.repeat(10), anchors: [] }) }));
  const lookup = (cursor: PdfSearchCursor) => {
    async function* order() { yield* pdfSearchOrder(pages, '30', cursor); }
    return searchPdfPages(order(), 'x', new AbortController().signal, undefined, cursor);
  };
  const forward = await lookup({ backward: false }), previous = await lookup({ backward: true });
  assert.equal(forward.limited, true); assert.equal(forward.hits[0].pageId, '31');
  assert.equal(previous.limited, true); assert.equal(previous.hits[0].pageId, '29');
  assert.equal(previous.hits[0].start, 18);
  const last = forward.hits[forward.hits.length - 1];
  const more = await lookup({ backward: false, from: last });
  assert.equal(more.hits[0].pageId, '131');
  const back = await lookup({ backward: true, from: more.hits[0] });
  assert.deepEqual(back.hits[0], last);
});

test('previous on a dense page keeps the last matches and continues before the selected hit', () => {
  const text = 'x '.repeat(1005);
  const batch = findPdfTextMatches(text, 'x', 3, undefined, true);
  assert.equal(batch.limited, true);
  assert.deepEqual(batch.matches.map(hit => hit.start), [2008, 2006, 2004]);
  assert.deepEqual(findPdfTextMatches(text, 'x', 3, undefined, true, 2004).matches.map(hit => hit.start), [2002, 2000, 1998]);
});
