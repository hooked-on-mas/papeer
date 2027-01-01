import { pdfRangeTex, pdfRangeText } from '../../../lib/pdfSelection.ts';
import type { CaptureBounds } from './canonicalPdfCapturePlan.ts';
import type { CanonicalPdfTextBinding } from './canonicalPdfHighlight.ts';
import { pdfClipTable, type TableRun } from './pdfClipTable.ts';

export type PdfBoxSelection = {
  text: string; math?: NonNullable<ReturnType<typeof pdfRangeTex>>; table?: string[][]; missingMathInfo?: boolean;
};

/** A rectangle can skip the end of every line, another column or a header.
 * Copy the selected runs in the layer's reading order. A single live Range
 * between the two corners would also include everything in between. */
export function pdfBoxSelection(binding: CanonicalPdfTextBinding, bounds: CaptureBounds): PdfBoxSelection | null {
  if (!binding.isCurrent()) return null;
  const layer = binding.textLayer, page = layer.getBoundingClientRect(), doc = layer.ownerDocument;
  if (!page.width || !page.height) return null;
  const left = page.left + bounds.x * page.width, right = left + bounds.width * page.width;
  const top = page.top + bounds.y * page.height, bottom = top + bounds.height * page.height;
  const inside = (r: DOMRect) => r.left + r.width / 2 >= left && r.left + r.width / 2 <= right
    && r.top + r.height / 2 >= top && r.top + r.height / 2 <= bottom;
  const selected = doc.createElement('div'), range = doc.createRange();
  const runs: TableRun[] = [];
  let gap = '', interrupted = false;
  for (const span of layer.querySelectorAll<HTMLElement>('span[role="presentation"], br')) {
    if (span.nodeName === 'BR') { gap = '\n'; continue; }
    const text = span.textContent ?? '', glyph = span.dataset.pdfGlyph;
    // Zero-height spaces are meaningful inside some PDF.js script pairs.
    if (!glyph && !text.trim()) { if (gap !== '\n') gap += text; continue; }
    const rect = span.getBoundingClientRect();
    let x0 = rect.left, x1 = rect.right;
    let part = '';
    if (rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom) {
      if (rect.left >= left && rect.right <= right && rect.top >= top && rect.bottom <= bottom) {
        part = text;
      } else if (span.childNodes.length === 1 && span.firstChild?.nodeType === 3) {
        // Only measure individual glyphs where the rectangle crosses a run.
        // DOM offsets count UTF-16 units, including both halves of a surrogate.
        let offset = 0;
        x0 = Infinity; x1 = -Infinity;
        for (const c of text) {
          range.setStart(span.firstChild, offset);
          offset += c.length;
          range.setEnd(span.firstChild, offset);
          const glyph = range.getBoundingClientRect();
          if (inside(glyph)) {
            part += c;
            x0 = Math.min(x0, glyph.left);
            x1 = Math.max(x1, glyph.right);
          }
        }
      } else if (inside(rect)) part = text;
    }
    if (!part || (!glyph && !part.trim())) { interrupted = true; continue; }
    runs.push({ text: glyph ?? part, left: x0, right: x1, y: rect.top + rect.height / 2, height: rect.height });
    const run = span.cloneNode(false) as HTMLElement;
    run.textContent = part;
    if (selected.hasChildNodes()) {
      if (interrupted || gap === '\n') {
        selected.append(doc.createElement('br'));
        delete run.dataset.pdfJoin;
      } else if (gap) selected.append(gap);
    }
    selected.append(run);
    gap = '';
    interrupted = false;
  }
  range.selectNodeContents(selected);
  const text = pdfRangeText(range);
  return text ? { text, math: pdfRangeTex(range, 'clip') ?? undefined, table: pdfClipTable(runs),
    missingMathInfo: layer.dataset.pdfMathSource === 'missing' } : null;
}
