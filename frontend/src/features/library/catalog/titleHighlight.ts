export type TitlePart = { text: string; hit: boolean };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Splits a title so that every occurrence of every search word (case-insensitive) is marked as a hit. */
export function titleHighlightParts(title: string, query: string): TitlePart[] {
  const words = [...new Set(query.split(/[\s　]+/).filter(Boolean))];
  if (!title) return [];
  const ranges: [number, number][] = [];
  for (const word of words) {
    const pattern = new RegExp(escapeRegExp(word), 'gi');
    for (let match = pattern.exec(title); match; match = pattern.exec(title)) ranges.push([match.index, match.index + match[0].length]);
  }
  if (!ranges.length) return [{ text: title, hit: false }];
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]); else merged.push([...range]);
  }
  const parts: TitlePart[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ text: title.slice(cursor, start), hit: false });
    parts.push({ text: title.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < title.length) parts.push({ text: title.slice(cursor), hit: false });
  return parts;
}
