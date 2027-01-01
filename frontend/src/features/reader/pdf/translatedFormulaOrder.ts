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
  // A comma, accent or number between images can be a separate run.
  // Follow those runs to either end of the same Japanese line.
  const anchors = new Set(prose);
  for (const j of anchors) {
    for (const step of [-1, 1]) {
      const next = items[j + step];
      const gap = next?.str === ' ' && next.height === 0 ? next : undefined;
      const index = j + step * (gap ? 2 : 1), neighbor = items[index];
      if (anchors.has(index) || !neighbor?.str.trim() || !horizontal(neighbor)) continue;
      const first = step === 1 ? items[j] : neighbor;
      const last = step === 1 ? neighbor : items[j];
      const tolerance = items[j].height * .1;
      if (first.hasEOL || gap?.hasEOL || Math.abs(first.transform[5] - last.transform[5]) >= tolerance) continue;
      if (Math.abs(right(first) - left(gap ?? last)) < tolerance && (!gap || left(last) <= right(gap) + tolerance))
        anchors.add(index);
    }
  }
  const last = prose[prose.length - 1];
  for (let i = last + 1; i < items.length; i++) {
    const formula = items[i];
    if (anchors.has(i) || !formula.str.trim() || !horizontal(formula)) continue;
    let position: Placement | undefined;
    for (const j of anchors) {
      const line = items[j];
      const em = line.height;
      // Search labels are vertically centered on their images. A fraction
      // has a lower baseline than prose on the same line, even when aligned.
      const baseline = line.transform[5] - formula.transform[5];
      const extraHeight = Math.max(0, formula.height - em);
      if (Math.abs(baseline - .4 * extraHeight) > em * .45) continue;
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
    // A line can end in several adjacent images with no intervening prose.
    if (!position) {
      const previous = items[i - 1]?.str === ' ' && items[i - 1].height === 0 ? i - 2 : i - 1;
      const prior = placements.get(previous);
      if (prior?.side === 'after') {
        const prev = items[previous], em = items[prior.index].height;
        const distance = left(formula) - right(prev);
        if (!prev.hasEOL && distance >= -.05 * em && distance <= .5 * em
          && Math.abs(prev.transform[5] - formula.transform[5]) < .45 * em) position = prior;
      }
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
