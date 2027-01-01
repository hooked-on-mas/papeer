import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';

type Point = [number, number];
type Box = [number, number, number, number];
type Label = [number, number, string];
type Entry = [Point | null, Box[] | Label];

const point = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const isLabel = (source: Label | Box[]): source is Label => typeof source[2] === 'string';
function entry(value: unknown): value is Entry {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [at, source] = value;
  if (!(at === null || point(at)) || !Array.isArray(source)) return false;
  if (source.length === 3 && typeof source[2] === 'string')
    return Number.isFinite(source[0]) && Number.isFinite(source[1]) && !!source[2];
  return source.length > 0 && source.every(b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite));
}

/** The PDF producer records the next typeset glyph for each inline label
 * and group of preserved equations. Never infer columns from a text layer:
 * a PDF without this map keeps its native order. */
export function orderTranslatedFormulas(layer: HTMLElement, content: TextContent, data: unknown): TextContent {
  if (typeof data !== 'string' || data.length > 1_000_000) return content;
  let rows: unknown;
  try { rows = JSON.parse(data); } catch { return content; }
  if (!Array.isArray(rows) || rows.length > 2000) return content;
  const [start, ...entries] = rows;
  if (!point(start) || !entries.every(entry)) return content;
  if (entries.reduce((n, [, source]) => n + (isLabel(source) ? 1 : source.length), 0) > 2000) return content;
  const items = content.items.filter((item): item is TextItem => 'str' in item);
  if (items.length !== content.items.length) return content;
  // Fractional CropBox origins can offset the PDF.js baseline by up to half a point.
  const locate = ([x, y, text]: Point | Label, end = items.length) => {
    for (let i = end - 1; i >= 0; i--) {
      const item = items[i];
      if (Math.abs(item.transform[4] - x) < .05 && Math.abs(item.transform[5] - y) < .5
        && (text ? item.str === text : !!item.str.trim())) return i;
    }
    return -1;
  };
  // Labels are written in a separate pass. A tall image can put its label
  // at the same coordinates as a word in the next line.
  const labels = new Map<Label, number>();
  for (const [, source] of entries) {
    if (!isLabel(source)) continue;
    const i = locate(source);
    if (i !== -1) labels.set(source, i);
  }
  const textEnd = Math.min(items.length, ...labels.values());
  const first = locate(start, textEnd);
  if (first < 0) return content;

  const insertions = new Map<number, number[]>();
  const moved = new Set<number>(), removed = new Set<number>();
  // A clipped form can expose several copies of the same original glyph.
  const seen = new Set<string>();
  for (const [at, source] of entries) {
    const target = at === null ? items.length : locate(at, textEnd);
    if (target < first) continue;
    const group = insertions.get(target) ?? [];
    if (isLabel(source)) {
      const i = labels.get(source);
      if (i === undefined || moved.has(i)) continue;
      const gap = items[target - 1];
      if (gap?.str === ' ' && !gap.height && !gap.hasEOL) removed.add(target - 1);
      group.push(i);
      moved.add(i);
    } else {
      for (let i = 0; i < first; i++) {
        const item = items[i];
        if (!item.str || moved.has(i) || removed.has(i)) continue;
        // The origin of a delimiter may lie outside its ink box.
        const x = item.transform[4] + item.width / 2, y = item.transform[5];
        if (!source.some(([l, b, r, t]) => l - .5 <= x && x <= r + .5 && b - .5 <= y && y <= t + .5)) continue;
        // Separate clipped forms can round the same PDF coordinate differently.
        const key = JSON.stringify([x.toFixed(3), y.toFixed(3), item.str]);
        if (seen.has(key)) { removed.add(i); continue; }
        seen.add(key);
        group.push(i);
        moved.add(i);
      }
    }
    insertions.set(target, group);
  }
  if (!moved.size || [...insertions.keys()].some(i => moved.has(i))) return content;

  const spans = layer.querySelectorAll<HTMLElement>('span[role="presentation"]');
  const nodes = new Map<number, HTMLElement>();
  let cursor = 0;
  for (const [i, item] of items.entries()) {
    if (!item.str) continue;
    const span = spans[cursor++];
    if (!span || span.textContent !== item.str) return content;
    nodes.set(i, span);
  }
  if (cursor !== spans.length) return content;

  // Move the original DOM nodes and PDF items together, before publishing
  // the selection layer. Metadata never supplies DOM text or markup.
  const ordered: TextItem[] = [];
  for (let index = 0; index <= items.length; index++) {
    const group = insertions.get(index);
    if (group?.length) {
      const elements: Node[] = [];
      for (const i of group) {
        const span = nodes.get(i)!;
        span.dataset.pdfUnresolved = 'true';
        elements.push(span);
        if (i < first && items[i].hasEOL && span.nextSibling?.nodeName === 'BR') elements.push(span.nextSibling);
        ordered.push(i < first ? items[i] : { ...items[i], hasEOL: false });
      }
      const target = nodes.get(index) ?? layer.querySelector('.endOfContent');
      if (target) target.before(...elements);
      else layer.append(...elements);
    }
    if (index === items.length) break;
    if (removed.has(index)) {
      const span = nodes.get(index)!;
      if (items[index].hasEOL && span.nextSibling?.nodeName === 'BR') span.nextSibling.remove();
      span.remove();
    } else if (!moved.has(index)) ordered.push(items[index]);
    else if (index >= first && items[index].hasEOL) ordered.push({ ...items[index], str: '' });
  }
  return { ...content, items: ordered };
}
