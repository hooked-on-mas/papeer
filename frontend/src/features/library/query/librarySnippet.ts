import type { LibraryCorpusPlace, LibraryCorpusSegment } from './LibraryQuerySession.ts';

/** One line of context around the first place a search word was found. */
export type LibrarySnippet = {
  before: string; hit: string; after: string; kind: LibraryCorpusSegment['kind'];
  place?: LibraryCorpusPlace;
  /** Other pieces of text of the same item that also contain a search word. */
  more: number;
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

/**
 * The excerpt for the first segment holding every word (else any word). The words are matched the way the search matched
 * them (NFKC, lower case); the shown text is the original, with line breaks folded into spaces.
 */
export function findLibrarySnippet(segments: readonly LibraryCorpusSegment[] | undefined, tokens: readonly string[]): LibrarySnippet | null {
  if (!segments?.length || !tokens.length) return null;
  let best: { flat: string; segment: LibraryCorpusSegment; all: boolean } | undefined, count = 0;
  for (const segment of segments) {
    const flat = segment.text.replace(/\s+/gu, ' '), text = normalize(flat);
    const found = tokens.filter(token => text.includes(token)).length;
    if (!found) continue;
    count++;
    const all = found === tokens.length;
    if (!best || all && !best.all) best = { flat, segment, all };
  }
  if (!best) return null;
  const { text, starts } = mapped(best.flat);
  // The words as typed, if they appear together, are shown as one highlight.
  const phrase = tokens.join(' '), together = text.indexOf(phrase);
  let at = together, length = phrase.length;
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
    kind: best.segment.kind, ...(best.segment.place ? { place: best.segment.place } : {}), more: count - 1 };
}
