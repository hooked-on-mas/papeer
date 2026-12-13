import { pyStrip } from '../../lib/pyWhitespace.ts';

/** The part of a pdf.js text item the title guess needs. */
export type PdfTextItem = { str: string; transform: readonly number[]; height?: number; hasEOL?: boolean };

const MIN_LENGTH = 10, MIN_METADATA_LENGTH = 8, MAX_LENGTH = 200; // MAX_LENGTH: the library's item-title limit (EDIT_LIMITS.title)
const CJK = /[぀-ヿ㐀-䶿一-鿿]/u;
const FILE_EXTENSION = /\.(pdf|docx?|dotx?|pptx?|xlsx?|rtf|tex|dvi|ps|indd|qxd|odt|txt|html?)$/i;
const NOT_A_TITLE = /contents lists? available|journal homepage|available online|sciencedirect|www\.|https?:\/\/|^abstract\b|\ball rights reserved|^(research|original|review) (article|paper)$|^article$|^preprint$|^arxiv|^\(?doi\b|^ieee\b|not peer reviewed|^proceedings|^springer|^elsevier/i;

/** Whitespace and control characters folded to single spaces; the result is what an item name may be. */
export function normalizePdfTitle(raw: string): string {
  return pyStrip(raw.replace(/[\u0000-\u001f\u007f-\u009f﻿​-‍]+/g, ' ').replace(/\s+/g, ' '));
}
const stem = (name: string) => name.replace(FILE_EXTENSION, '').trim().toLowerCase();

/** The Title entry of the PDF's document information when it reads like a title, otherwise null. */
export function titleFromMetadata(raw: unknown, fileName: string): string | null {
  if (typeof raw !== 'string') return null;
  const title = normalizePdfTitle(raw);
  const length = Array.from(title).length;
  if (length < MIN_METADATA_LENGTH || length > MAX_LENGTH || !/\p{L}/u.test(title)) return null;
  if (/untitled|^microsoft (word|powerpoint|excel)\b|^(word|powerpoint) document|^adobe |^pdf ?document|^https?:\/\//i.test(title)) return null;
  if (FILE_EXTENSION.test(title)) return null;
  if (!/\s/.test(title) && !CJK.test(title)) return null; // a single token is a file name or an identifier, not a title (Japanese titles have no spaces)
  const lower = title.toLowerCase();
  if (lower === fileName.trim().toLowerCase() || lower === stem(fileName)) return null;
  return title;
}

type Line = { text: string; size: number; chars: number; y: number };

const sizeOf = (item: PdfTextItem) => {
  const [a = 0, b = 0, c = 0, d = 0] = item.transform;
  const scale = Math.max(Math.hypot(c, d), Math.hypot(a, b));
  return scale > 0 ? scale : Math.abs(item.height ?? 0);
};

/** Items in reading order grouped into lines (same baseline, or ended by an explicit line break). */
function linesOf(items: readonly PdfTextItem[]): Line[] {
  const lines: Line[] = [];
  let text = '', size = 0, chars = 0, baseline = Number.NaN, firstY = 0;
  const flush = () => {
    const clean = normalizePdfTitle(text);
    if (clean) lines.push({ text: clean, size, chars: Array.from(clean).length, y: firstY });
    text = ''; size = 0; chars = 0; baseline = Number.NaN;
  };
  for (const item of items) {
    const itemSize = sizeOf(item), y = item.transform[5] ?? 0;
    if (!item.str.trim()) { if (item.hasEOL) flush(); else text += item.str; continue; }
    if (!Number.isNaN(baseline) && Math.abs(y - baseline) > 0.4 * Math.max(itemSize, size)) flush();
    if (Number.isNaN(baseline)) { baseline = y; firstY = y; }
    text += item.str;
    // A line's size is that of its text, so a superscript or an initial cap does not decide it.
    const weight = Array.from(item.str.trim()).length;
    if (weight > chars || size === 0) size = itemSize;
    chars = Math.max(chars, weight);
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

/**
 * The paper's title from the first page's text: the run of consecutive lines in the largest type that reads
 * like a title. Journal headers and the like are skipped by their wording and by length. Null when nothing fits.
 */
export function titleFromTextItems(items: readonly PdfTextItem[]): string | null {
  const lines = linesOf(items).filter(line => line.size > 0);
  if (!lines.length) return null;
  // Body size: the size carrying the most characters.
  const weight = new Map<number, number>();
  for (const line of lines) { const key = Math.round(line.size * 2) / 2; weight.set(key, (weight.get(key) ?? 0) + line.chars); }
  const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const sizes = [...new Set(lines.map(line => Math.round(line.size * 2) / 2))].filter(size => size >= body * 1.15).sort((a, b) => b - a);
  // Candidates: runs of consecutive lines in each of the largest few sizes (within 8% of a level) that read like a title.
  // Of those within 10% of the largest valid size, the longest wins, which keeps a journal's name in nearly the same type from beating the title.
  let best: { title: string; length: number; size: number } | null = null;
  for (const size of sizes.slice(0, 4)) {
    if (best && size < best.size * 0.9) break; // well below the largest valid text: author lines and the like
    const runs: Line[][] = []; let run: Line[] = [];
    for (const line of lines) {
      // A vertical gap of more than a couple of lines ends a run (a header above the title is not part of it).
      if (Math.abs(line.size - size) <= size * 0.08 && !(run.length && Math.abs(run[run.length - 1].y - line.y) > 2.5 * size)) run.push(line);
      else if (Math.abs(line.size - size) <= size * 0.08) { runs.push(run); run = [line]; }
      else if (run.length) { runs.push(run); run = []; }
    }
    if (run.length) runs.push(run);
    for (const candidate of runs) {
      const joined = candidate.reduce((text, line) => !text ? line.text : /[-\u2010\u2011]$/.test(text) ? text + line.text : `${text} ${line.text}`, '');
      const title = normalizePdfTitle(joined).replace(/\s*[*⋆†‡⁎§¶\u2217]+$/u, ''), length = Array.from(title).length;
      if (length < MIN_LENGTH || length > MAX_LENGTH || NOT_A_TITLE.test(title) || !/\p{L}{3}/u.test(title)) continue;
      if (!best) best = { title, length, size: candidate[0].size };
      else if (length > best.length) best = { title, length, size: best.size };
    }
  }
  return best?.title ?? null;
}

/** The name to give an imported PDF: its document-information Title, else the large type on page 1, else null. */
export function choosePdfTitle(info: { title?: unknown; firstPageItems?: readonly PdfTextItem[] }, fileName: string): string | null {
  return titleFromMetadata(info.title, fileName) ?? (info.firstPageItems ? titleFromTextItems(info.firstPageItems) : null);
}
