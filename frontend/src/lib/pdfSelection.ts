import { formatTex, type FormulaPart } from './texCopy.ts';
export type { FormulaPart } from './texCopy.ts';

const CJK = /[　-ヿ㐀-鿿豈-﫿＀-￯]/;

/**
 * Text selected in a PDF text layer breaks at every visual line.
 * Rejoin the lines: a word split by a line-end hyphen closes up (keeping the hyphen before a capital
 * or digit, as in Monte-Carlo), Japanese joins without a space, anything else with one.
 */
export function cleanPdfSelection(text: string): string {
  return text
    .replace(/(\p{L})-[ \t]*\r?\n\s*(?=\p{Ll})/gu, "$1")
    .replace(/(\p{L})-[ \t]*\r?\n\s*(?=\S)/gu, "$1-")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/(.)\n(?=(.))/gu, (_, before: string, after: string) =>
      before + (CJK.test(before) && CJK.test(after) ? "" : " "))
    .replace(/[ \t ]+/g, " ")
    .trim();
}

/**
 * The cleaned text of a PDF text-layer range. Range.toString() drops the <br> PDF.js puts at each
 * line end, which would glue the words on either side together.
 */
export function pdfRangeText(range: Range): string {
  const common = range.commonAncestorContainer;
  const parent = common?.nodeType === 3 ? common.parentElement : common as HTMLElement;
  if (parent?.dataset?.pdfGlyph && !range.collapsed) return parent.dataset.pdfGlyph;
  const walk = (node: Node): string => {
    if (node.nodeType === 3) return node.nodeValue ?? '';
    if (node.nodeName === 'BR') return '\n';
    // An empty cloned edge span still has the original data attributes.
    const glyph = (node as HTMLElement).dataset?.pdfGlyph;
    return glyph && node.textContent ? glyph : Array.from(node.childNodes, walk).join('');
  };
  return cleanPdfSelection(typeof range.cloneContents === "function" ? walk(range.cloneContents()) : range.toString());
}

/** Keep prose separate so a quote can still escape any Markdown in the PDF.
 * Cloning a Range omits the common ancestor and can truncate its edge spans. */
export function pdfRangeTex(range: Range, mode: 'strict' | 'clip' = 'strict'): {
  text: string; parts: FormulaPart[]; partial?: boolean;
} | null {
  if (typeof range.cloneContents !== 'function') return null;
  const candidates: { start: number; plain: string; tex: string; trailing?: string; join?: string }[] = [];
  const marker = '\uFFFC';
  let raw = '';
  let incomplete = false;
  const walk = (node: Node): void => {
    if (node.nodeType === 3) { raw += node.nodeValue ?? ''; return; }
    if (node.nodeName === 'BR') { raw += '\n'; return; }
    const data = (node as HTMLElement).dataset;
    if (data?.pdfUnresolved || (data?.pdfTex && data.pdfPlain !== node.textContent)) incomplete = true;
    if (!data?.pdfUnresolved && data?.pdfTex && data.pdfPlain && data.pdfPlain === node.textContent) {
      candidates.push({ start: raw.length, plain: data.pdfPlain + (data.pdfContinuation ?? ''), tex: data.pdfTex,
        trailing: data.pdfTrailing, join: data.pdfJoin });
    }
    for (const child of Array.from(node.childNodes)) walk(child);
  };
  const common = range.commonAncestorContainer;
  const parent = common.nodeType === 3 ? common.parentElement : common as HTMLElement;
  const complete = parent?.dataset?.pdfTex && parent.dataset.pdfPlain === range.toString();
  walk(complete ? parent : range.cloneContents());
  if (!candidates.length || (incomplete && mode === 'strict')) return null;
  // A fraction-like run in a URL or DOI must remain part of the link, even
  // when an existing translated PDF supplies TeX metadata for that run.
  const links = Array.from(raw.matchAll(/(?:https?:\/\/|www\.|10\.\d{4,9}\/)[\x21-\x7e]+/gi));
  const formulas: { start: number; end: number; tex: string; trailing?: string }[] = [];
  let cursor = 0;
  for (const { start, plain, tex, trailing, join } of candidates) {
    if (links.some(link => link.index <= start && start < link.index + link[0].length)) continue;
    // A source formula may span several PDF.js nodes. Never include a
    // script or punctuation beyond the user's selection.
    if (start < cursor || !raw.startsWith(plain, start)) {
      if (mode === 'strict') return null;
      incomplete = true;
      continue;
    }
    if (join !== undefined && formulas.length) {
      if (!/^ *[+−=<>∈≤≥:→←⊆⊂⊇⊃≈≠×∉-]? *$/u.test(raw.slice(cursor, start))) {
        if (mode === 'strict') return null;
        incomplete = true;
        continue;
      }
      const previous = formulas[formulas.length - 1];
      previous.tex += join + tex;
      cursor = start + plain.length;
      previous.end = cursor;
      continue;
    }
    cursor = start + plain.length;
    formulas.push({ start, end: cursor, tex, trailing });
  }
  const kept: string[] = [];
  let marked = '';
  cursor = 0;
  for (const [i, { start, end, tex, trailing }] of formulas.entries()) {
    // Do not present a fragment next to an unparsed operator as a formula.
    const before = raw.slice(formulas[i - 1]?.end ?? 0, start).trimEnd();
    const after = raw.slice(end, formulas[i + 1]?.start).trimStart();
    if (mode === 'clip' && (/[\p{Sm}\p{Script=Greek}\p{Cc}$]$/u.test(before)
      || /^[\p{Sm}\p{Script=Greek}\p{Cc}$]/u.test(after)
      || (/[\p{L}\p{N}]\($/u.test(before) && after.startsWith(')')))) {
      incomplete = true;
      continue;
    }
    const move = trailing && start > cursor && raw[start - 1] === trailing;
    marked += raw.slice(cursor, move ? start - 1 : start) + marker + (move ? trailing : '');
    kept.push(tex);
    cursor = end;
  }
  const prose = cleanPdfSelection(marked + raw.slice(cursor)).split(marker);
  if (!kept.length || prose.length !== kept.length + 1) return null;
  incomplete ||= prose.some(text => /[\p{Sm}\p{Script=Greek}\p{Cc}$]/u.test(text));
  // A direct selection has no preview. In the clip dialog the user can
  // review a mixture of complete formulas and unconverted PDF text.
  if (incomplete && mode === 'strict') return null;
  const parts: FormulaPart[] = [prose[0]];
  kept.forEach((tex, i) => {
    parts.push({ tex }, prose[i + 1] || (i + 1 < kept.length ? ' ' : ''));
  });
  return { parts, text: formatTex(parts), ...(incomplete && { partial: true }) };
}

/** Non-space characters in comparable form (NFKC undoes ligatures), each mapped to its span in `text`. */
function comparable(text: string): { chars: string; starts: number[]; ends: number[] } {
  let chars = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const char of text) {
    for (const c of char.normalize("NFKC")) {
      if (/\s/.test(c)) continue;
      chars += c;
      for (let k = 0; k < c.length; k++) {
        starts.push(offset);
        ends.push(offset + char.length);
      }
    }
    offset += char.length;
  }
  return { chars, starts, ends };
}

const ANCHOR = 6;
const MAX_GAP = 300;
/** Near the end of the selection, a short anchor only bridges something the size of inline math. */
const MAX_SHORT_GAP = 40;

/**
 * Follow `selection` through `text` from `start`. Text missing from the selection (the math) is
 * skipped by jumping to the next anchor; selection characters with no place in `text` are dropped.
 */
function align(selection: string, text: string, start: number): { end: number; dropped: number } {
  let i = 0;
  let j = start;
  const runs: string[] = [];
  let run = "";
  while (i < selection.length) {
    if (text[j] === selection[i]) {
      i++;
      j++;
    } else {
      const anchor = selection.slice(i, i + ANCHOR);
      const found = text.indexOf(anchor, j);
      if (found !== -1 && found - j <= (anchor.length === ANCHOR ? MAX_GAP : MAX_SHORT_GAP)) {
        j = found;
      } else {
        run += selection[i++];
        continue;
      }
    }
    if (run) runs.push(run);
    run = "";
  }
  if (run) runs.push(run);
  // Newer translated PDFs also carry the math as invisible text after its paragraph;
  // dropped runs found in and just before the passage are that math out of order, not a mismatch.
  const passage = text.slice(Math.max(0, start - MAX_GAP), j);
  return { end: j, dropped: runs.reduce((sum, r) => sum + (passage.includes(r) ? 0 : r.length), 0) };
}

/**
 * The translated PDF draws inline math as images, so a selection there reads
 * "上記の情報をもとに、 の場合に…". Find the selection in the page's translated `blocks`
 * (math as text) and return that passage instead, or null when it cannot be placed reliably.
 */
export function restoreFormulas(selection: string, blocks: string[]): string | null {
  const wanted = comparable(selection).chars;
  if (wanted.length < 2 || !blocks.length) return null;
  const source = blocks.join("\n\n");
  const text = comparable(source);
  let best: { start: number; end: number; dropped: number } | null = null;
  // Leading characters may sit right before math, so try later starting points as well.
  for (let skip = 0; skip < Math.min(4, wanted.length - 1) && !best; skip++) {
    const rest = wanted.slice(skip);
    const head = rest.slice(0, ANCHOR);
    for (let at = text.chars.indexOf(head); at !== -1; at = text.chars.indexOf(head, at + 1)) {
      const result = align(rest, text.chars, at);
      const dropped = result.dropped + skip;
      if (!best || dropped < best.dropped || (dropped === best.dropped && result.end - at < best.end - best.start)) {
        best = { start: at, end: result.end, dropped };
      }
    }
  }
  if (!best || best.end <= best.start || best.dropped > Math.max(2, wanted.length * 0.15)) return null;
  return cleanPdfSelection(source.slice(text.starts[best.start], text.ends[best.end - 1]));
}

const GRAM = 4;

/**
 * Index of the text in `texts` (the paragraphs of a page) that the selection comes from: the one sharing
 * the most of its 4-character runs, which survives math missing from the selection and line breaks.
 * -1 when no text clearly wins, e.g. a single word found in several paragraphs.
 */
export function paragraphOfSelection(selection: string, texts: string[]): number {
  const wanted = comparable(selection).chars;
  const grams = new Set<string>();
  for (let i = 0; i + GRAM <= wanted.length; i++) grams.add(wanted.slice(i, i + GRAM));
  if (!grams.size) return -1;
  const hits = texts.map((text) => {
    const chars = comparable(text).chars;
    let count = 0;
    for (const gram of grams) if (chars.includes(gram)) count++;
    return count;
  });
  const most = Math.max(0, ...hits);
  if (most < grams.size * 0.3 || hits.filter((count) => count === most).length > 1) return -1;
  return hits.indexOf(most);
}

/** Markdown blockquote of the selection, with the page it came from. */
export function quoteForNote(text: string, source: string): string {
  return text.split("\n").map((line) => `> ${line}`).join("\n") + `\n>\n> — ${source}`;
}
