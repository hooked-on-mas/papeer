import type { LibraryCorpusPlace, LibraryCorpusSegment } from './LibraryQuerySession.ts';

/** One line of context around the first place a search word was found. */
export type LibrarySnippet = {
  before: string; hit: string; after: string; kind: LibraryCorpusSegment['kind'];
  place?: LibraryCorpusPlace;
  /** How often it is found elsewhere on the same side (original or translation), counted as `countLibraryMatches` does. */
  more: number;
  /** The words are nowhere together as they were typed, so each of them was counted. */ apart?: true;
};

const CONTEXT = 20;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

/** Normalized text with, for each of its UTF-16 units, the offset of the source character it came from. */
function mapped(text: string) {
  const whole = normalize(text);
  if (whole.length === text.length) return { text: whole, starts: null as number[] | null };
  let out = ''; const starts: number[] = [];
  for (let at = 0; at < text.length;) {
    const point = text.codePointAt(at)!, source = String.fromCodePoint(point), piece = normalize(source);
    for (let index = 0; index < piece.length; index++) starts.push(at);
    out += piece; at += source.length;
  }
  return { text: out, starts };
}

const occurrences = (text: string, part: string) => { let count = 0; for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) count++; return count; };
/** How often the words stand together as they were typed, and how often each of them stands anywhere. `text` is normalized. */
export function countLibraryMatches(text: string, tokens: readonly string[]): { together: number; words: number } {
  const words = tokens.reduce((sum, token) => sum + occurrences(text, token), 0);
  return { together: tokens.length === 1 ? words : words && occurrences(text.replace(/\s+/gu, ' '), tokens.join(' ')), words };
}

/**
 * The excerpt for the first segment holding the words together (else every word, else any). The words are matched the way the search matched
 * them (NFKC, lower case); the shown text is the original, with line breaks folded into spaces.
 */
export function findLibrarySnippet(segments: readonly LibraryCorpusSegment[] | undefined, tokens: readonly string[]): LibrarySnippet | null {
  if (!segments?.length || !tokens.length) return null;
  let best: { flat: string; segment: LibraryCorpusSegment; rank: number } | undefined;
  // A translation says the same again, so the two sides are never added up.
  const counts = new Map<string | undefined, { together: number; words: number }>();
  for (const segment of segments) {
    const flat = segment.text.replace(/\s+/gu, ' '), text = normalize(flat);
    const found = tokens.filter(token => text.includes(token)).length;
    if (!found) continue;
    const count = countLibraryMatches(text, tokens), side = segment.place?.surface, sum = counts.get(side);
    counts.set(side, { together: count.together + (sum?.together ?? 0), words: count.words + (sum?.words ?? 0) });
    const rank = count.together ? 2 : found === tokens.length ? 1 : 0;
    if (!best || rank > best.rank) best = { flat, segment, rank };
  }
  if (!best) return null;
  const { together, words } = counts.get(best.segment.place?.surface)!;
  const { text, starts } = mapped(best.flat);
  // The words as typed, if they appear together, are shown as one highlight.
  const phrase = tokens.join(' ');
  let at = text.indexOf(phrase), length = phrase.length;
  if (at < 0) for (const token of tokens) {
    const index = text.indexOf(token);
    if (index >= 0 && (at < 0 || index < at)) { at = index; length = token.length; }
  }
  if (at < 0) return null;
  const from = starts ? starts[at] : at;
  const to = starts ? (starts[at + length] ?? best.flat.length) : at + length;
  // Never cut a surrogate pair in half.
  const low = (index: number) => { const code = best!.flat.charCodeAt(index); return code >= 0xdc00 && code <= 0xdfff; };
  let start = Math.max(0, from - CONTEXT), end = Math.min(best.flat.length, to + CONTEXT);
  if (start > 0 && low(start)) start++;
  if (end < best.flat.length && low(end)) end--;
  const head = best.flat.slice(start, from).replace(/^\s+/u, ''), tail = best.flat.slice(to, end).replace(/\s+$/u, '');
  return { before: `${start > 0 ? '…' : ''}${head}`, hit: best.flat.slice(from, to), after: `${tail}${end < best.flat.length ? '…' : ''}`,
    kind: best.segment.kind, ...(best.segment.place ? { place: best.segment.place } : {}), more: (together || words) - 1, ...(together ? {} : { apart: true }) };
}
