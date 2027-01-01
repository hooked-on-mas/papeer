/** Search offsets refer to the original UTF-16 text, never normalized-string offsets. */
export type PdfTextMatch = { start: number; end: number };
export const PDF_SEARCH_PAGE_LIMIT = 1_000_000;
export const PDF_SEARCH_MATCH_LIMIT = 1000;

/** Normalize complete grapheme clusters so composition and compatibility expansions retain source offsets. */
type SearchIndex = { text: string; starts?: number[]; ends?: number[] };
export function normalizePdfSearchText(source: string): SearchIndex {
  const index = normalizedCharacters(source);
  if (!/[^\S ]|\s{2}/u.test(index.text)) return index;
  // Words stand together also where a line of the page ends between them.
  const starts: number[] = [], ends: number[] = [];
  let text = '';
  for (let at = 0; at < index.text.length;) {
    let to = at + 1;
    const blank = /\s/u.test(index.text[at]); if (blank) while (to < index.text.length && /\s/u.test(index.text[to])) to++;
    text += blank ? ' ' : index.text[at];
    starts.push(index.starts?.[at] ?? at); ends.push(index.ends?.[to - 1] ?? to); at = to;
  }
  return { text, starts, ends };
}
function normalizedCharacters(source: string): SearchIndex {
  // Plain Latin and Japanese text without combining marks or ligatures keeps
  // one UTF-16 unit per character. No offset tables are needed for these pages.
  if (/^[\t\n -~\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff\uff01-\uff5e]*$/u.test(source))
    return { text: source.normalize('NFKC').toLowerCase() };
  const starts: number[] = [], ends: number[] = [];
  let text = '';
  const Segmenter = (Intl as unknown as { Segmenter: new (locale: string | undefined, options: { granularity: 'grapheme' }) => {
    segment(input: string): Iterable<{ segment: string; index: number }> } }).Segmenter;
  const segments = new Segmenter(undefined, { granularity: 'grapheme' }).segment(source);
  for (const segment of segments) {
    const normalized = segment.segment.normalize('NFKC').toLowerCase();
    text += normalized;
    for (let i = 0; i < normalized.length; i++) { starts.push(segment.index); ends.push(segment.index + segment.segment.length); }
  }
  return { text, starts, ends };
}

export type PdfSearchCursor = { backward: boolean; from?: PdfSearchHit };

export function pdfSearchOrder<T extends { id: string }>(pages: readonly T[], current: string, cursor: PdfSearchCursor) {
  const start = Math.max(0, pages.findIndex(page => page.id === (cursor.from?.pageId ?? current)));
  const order = cursor.backward
    ? [...pages.slice(0, start + 1).reverse(), ...pages.slice(start + 1).reverse()]
    : [...pages.slice(start), ...pages.slice(0, start)];
  // Continuing a capped search: after wrapping, also search the other part of the starting page.
  if (cursor.from && order.length) order.push(order[0]);
  return order;
}

/** A page over the limit is rejected explicitly, rather than silently reporting incomplete results. */
export function findPdfTextMatches(source: string, query: string, limit = PDF_SEARCH_MATCH_LIMIT, page?: object,
  backward = false, after?: number): { matches: PdfTextMatch[]; limited: boolean } {
  if (source.length > PDF_SEARCH_PAGE_LIMIT) throw new Error('pdf-search-page-too-large');
  if (query.length > 4096) throw new Error('pdf-search-query-too-large');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PDF_SEARCH_MATCH_LIMIT) throw new Error('pdf-search-limit');
  const needle = query.normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ');
  if (!needle.trim()) return { matches: [], limited: false };
  const saved = page && indexes.get(page);
  const index = saved && saved.source === source ? saved.index : normalizePdfSearchText(source);
  if (page && index !== saved?.index) indexes.set(page, { source, index });
  const matches: PdfTextMatch[] = [];
  let from = 0, count = 0;
  while (from <= index.text.length - needle.length) {
    const at = index.text.indexOf(needle, from); if (at < 0) break;
    from = at + needle.length;
    const start = index.starts?.[at] ?? at;
    if (after !== undefined && (backward ? start >= after : start <= after)) {
      if (backward) break;
      continue;
    }
    if (!backward && count === limit) return { matches, limited: true };
    // Use the same non-overlapping matches both ways. Keep only the last batch when going back.
    matches[count % limit] = { start, end: index.ends?.[from - 1] ?? from };
    count++;
  }
  if (backward) {
    if (count > limit) matches.push(...matches.splice(0, count % limit));
    matches.reverse();
  }
  return { matches, limited: count > limit };
}

// The reader's page cache owns the text. Evicting a page releases its index too.
const indexes = new WeakMap<object, { source: string; index: SearchIndex }>();

export type PdfSearchRect = { x: number; y: number; width: number; height: number };
/** One text item. `at` gives the fraction of its width before a character; null keeps the whole box (rotated text). */
export type PdfSearchAnchor = { start: number; end: number; at?: ((offset: number) => number) | null } & PdfSearchRect;
export type PdfSearchPage = { id: string; backgroundRevision: string; text(): Promise<{ text: string; anchors: PdfSearchAnchor[] }> };

function matchedPart({ start, end, at, x, y, width, height }: PdfSearchAnchor, match: PdfTextMatch): PdfSearchRect {
  const length = end - start;
  if (at === null || length <= 0) return { x, y, width, height };
  const place = at ?? ((offset: number) => offset / length);
  const left = place(Math.max(0, match.start - start)), right = place(Math.min(length, match.end - start));
  return { x: x + width * left, y, width: width * (right - left), height };
}
export type PdfSearchHit = PdfTextMatch & { pageId: string; backgroundRevision: string; y?: number; rects?: PdfSearchRect[] };
/** Retains only bounded hits and one page of text. The caller owns aborting its PDF loading task. */
export async function searchPdfPages(pages: AsyncIterable<PdfSearchPage>, query: string, signal: AbortSignal,
  onPage?: (pageId: string, hits: readonly PdfSearchHit[]) => void, cursor?: PdfSearchCursor): Promise<{ hits: PdfSearchHit[]; limited: boolean }> {
  const hits: PdfSearchHit[] = [];
  let from = cursor?.from;
  signal.throwIfAborted();
  for await (const page of pages) {
    signal.throwIfAborted();
    const source = await page.text(); signal.throwIfAborted();
    const found = findPdfTextMatches(source.text, query, PDF_SEARCH_MATCH_LIMIT - hits.length || 1, source,
      cursor?.backward, from?.pageId === page.id ? from.start : undefined);
    from = undefined;
    for (const match of found.matches) {
      if (hits.length === PDF_SEARCH_MATCH_LIMIT) return { hits, limited: true };
      // Anchors follow text order. Binary search prevents a page with many text items and hits
      // from multiplying the work; cap visible boxes for exceptionally long matches.
      let low = 0, high = source.anchors.length;
      while (low < high) { const middle = (low + high) >>> 1; if (source.anchors[middle].end <= match.start) low = middle + 1; else high = middle; }
      const anchors: typeof source.anchors = [];
      while (low < source.anchors.length && source.anchors[low].start < match.end && anchors.length < 128) anchors.push(source.anchors[low++]);
      hits.push({ pageId: page.id, backgroundRevision: page.backgroundRevision, ...match,
        ...(anchors.length ? { y: anchors[0].y, rects: anchors.map(anchor => matchedPart(anchor, match)) } : {}) });
    }
    onPage?.(page.id, hits);
    if (found.limited) return { hits, limited: true };
  }
  signal.throwIfAborted();
  return { hits, limited: false };
}
