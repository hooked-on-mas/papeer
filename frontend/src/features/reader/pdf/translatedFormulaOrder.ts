import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';

const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}、。]/u;
const left = (item: TextItem) => item.transform[4];
const right = (item: TextItem) => left(item) + item.width;
const horizontal = (item: TextItem) => item.dir === 'ltr' && !item.transform[1] && !item.transform[2] && item.width > 0;

type Placement = { index: number; side: 'before' | 'after' | 'replace' };

/** Papeer paints inline equations as images, then writes their searchable text at
 * the end of the page. Match that text to a gap in the Japanese line, without
 * sorting paragraphs, columns or the original display equations. */
function translatedFormulaPlacements(items: TextItem[]) {
  const placements = new Map<number, Placement>();
  const prose = items.flatMap((item, i) => horizontal(item) && japanese.test(item.str) ? [i] : []);
  if (!prose.length) return placements;
  const last = prose[prose.length - 1];
  for (let i = last + 1; i < items.length; i++) {
    const formula = items[i];
    if (!formula.str.trim() || !horizontal(formula)) continue;
    let position: Placement | undefined;
    for (const j of prose) {
      const line = items[j];
      const em = line.height;
      if (Math.abs(line.transform[5] - formula.transform[5]) > em * .45) continue;
      const after = left(formula) - right(line), before = left(line) - right(formula);
      if (after < -.05 * em && before < -.05 * em) continue;
      const side = after >= before ? 'after' : 'before';
      const adjacent = j + (side === 'after' ? 1 : -1), gap = items[adjacent];
      // PDF.js emits a zero-height space where the image separates two text runs.
      if (gap?.str === ' ' && gap.height === 0 && left(formula) >= left(gap) - .05 * em
        && right(formula) <= right(gap) + .05 * em && Math.abs(gap.transform[5] - line.transform[5]) < .1 * em) {
        position = { index: adjacent, side: 'replace' };
        break;
      }
      // At a line boundary there is no spacer. The search text starts
      // at the left of the image but can be shorter than the image.
      const boundary = !gap || !gap.str || (side === 'after' ? line : gap).hasEOL
        || Math.abs(gap.transform[5] - line.transform[5]) > em;
      const slack = side === 'after' ? .5 * em : Math.min(3 * em, em + formula.width * .5);
      if (boundary && Math.max(after, before) <= slack) position = { index: j, side };
    }
    if (position) placements.set(i, position);
  }
  return placements;
}

/** Move the actual selection spans and their PDF items together, before the
 * reader records the rendered layer. Keep PDF.js's shared text data untouched. */
export function orderTranslatedFormulas(layer: HTMLElement, content: TextContent): TextContent {
  const items = content.items.filter((item): item is TextItem => 'str' in item);
  if (items.length !== content.items.length) return content;
  const placements = translatedFormulaPlacements(items);
  if (!placements.size) return content;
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
  const groups = new Map<number, number[]>();
  for (const [i, { index }] of placements) {
    // Search labels are flattened. Only a verified TeX binding can restore them.
    nodes.get(i)!.dataset.pdfUnresolved = 'true';
    const group = groups.get(index) ?? [];
    group.push(i);
    groups.set(index, group);
  }
  const ordered: TextItem[] = [];
  items.forEach((item, index) => {
    if (placements.has(index)) {
      // A break, if present, belongs to the old location.
      if (item.hasEOL) ordered.push({ ...item, str: '' });
      return;
    }
    const group = groups.get(index);
    if (!group) { ordered.push(item); return; }
    group.sort((a, b) => left(items[a]) - left(items[b]));
    const target = nodes.get(index)!;
    const before = group.filter(i => placements.get(i)!.side === 'before');
    const after = group.filter(i => placements.get(i)!.side === 'after');
    const replace = placements.get(group[0])!.side === 'replace';
    if (replace) target.replaceWith(...group.map(i => nodes.get(i)!));
    else {
      if (before.length) target.before(...before.map(i => nodes.get(i)!));
      if (after.length) target.after(...after.map(i => nodes.get(i)!));
    }
    const line = replace ? group : [...before, index, ...after];
    line.forEach((i, offset) => ordered.push({ ...items[i], hasEOL: item.hasEOL && offset === line.length - 1 }));
  });
  return { ...content, items: ordered };
}
