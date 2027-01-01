import { cleanArxivId, cleanDoi, type LibraryBibliographyField } from './canonicalLibraryOperations.ts';
import { titleFromTextItems, type PdfTextItem } from './pdfTitle.ts';

/** What a PDF says of itself: its document information, an entry of its XMP metadata (names in lower case), and page 1. */
export type PdfStatement = { info?: { Author?: unknown; Subject?: unknown } | null; xmp?: (name: string) => unknown; firstPageItems: readonly PdfTextItem[]; title?: string | null };
export type PdfBibliography = Partial<Record<LibraryBibliographyField, string>>;

const YEAR = '((?:19|20)\\d{2})(?!\\d)';
const DOI = /(doi(?:\.org\/|\s*[:：]?\s*)|digital object identifier\s*)?\b(10\.\d{4,9}\/[^\s"<>{}]+)(\s*\n\s*\S)?/gi;
// The stamp arXiv prints down the side of page 1. It is told by its date: "arXiv:1706.03762 [5]" is a paper the text cites.
const ARXIV_STAMP = /\barXiv\s*:\s*((?:\d{4}\.\d{4,5}|[a-z][a-z.-]*(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)\s*(?:\[[^\]\n]{1,40}\]\s*)?\d{1,2}\s+[A-Z][a-z]{2}\s+(?:19|20)\d{2}\b/i;
/** Archives of data and code (Zenodo, figshare, Dryad, OSF, Dataverse): what the paper comes with, not the paper. */
const ARCHIVE = /^10\.(?:5281|6084|5061|17605|7910)\//;
const CJK = /[぀-ヿ㐀-䶿一-鿿]/u;

const texts = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).filter((text): text is string => typeof text === 'string' && !!text.trim());
const line = (text: string) => text.replace(/\s+/gu, ' ').trim();
/** Letters and digits alone, so that accents, spacing and initials set differently in print still compare as the same. */
const fold = (text: string) => text.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

/** The first of the names in one entry; "Surname, Given" stays together. */
function firstName(raw: string): string {
  const name = raw.trim().split(/\s*(?:;|\band\b|&|、|\n)\s*/u, 1)[0], parts = name.split(',');
  return line(parts.length > 2 || parts.length === 2 && (/\s/u.test(parts[0].trim()) || CJK.test(name)) ? parts[0] : name);
}

/**
 * Only a name that page 1 prints as well: the entry often holds whoever made the file. That may be one of the authors,
 * so a name given alone has to be the first one after the title.
 */
function authorOf({ info, xmp, title, firstPageItems }: PdfStatement, page: string): string {
  const printed = fold(page), creators = texts(xmp?.('dc:creator'));
  const titles = [title, titleFromTextItems(firstPageItems)].map(text => fold(text ?? '')).filter(text => text && printed.includes(text));
  for (const entry of [...creators.slice(0, 1), ...texts(info?.Author)]) {
    const name = firstName(entry), [family, given] = name.split(',').map(part => part.trim());
    if (!CJK.test(name) && !/[\s.,]/u.test(name)) continue; // "admin", "user": a word of the text as likely as a name
    for (const form of given ? [`${given} ${family}`] : [name]) {
      const alone = !(entry === creators[0] && creators.length > 1) && name === line(entry);
      if (fold(form).length > 1 && (alone ? titles.some(text => printed.includes(text + fold(form))) : printed.includes(fold(form)))) return form;
    }
  }
  return '';
}

function doiOf({ xmp }: PdfStatement, described: string, page: string, preprint: boolean): string {
  for (const name of ['prism:doi', 'crossmark:doi', 'pdfx:doi', 'dc:identifier'])
    for (const text of texts(xmp?.(name))) { const doi = cleanDoi(text); if (doi) return doi; }
  for (const text of [described, page]) {
    const all = new Set<string>(), labelled = new Set<string>();
    for (const [, label, raw, goesOn] of text.matchAll(DOI)) {
      // Cut by the end of the line, what is left of it would be another paper's or nobody's.
      const doi = goesOn && /[-./_(]$/.test(raw) ? '' : cleanDoi(raw); if (!doi || ARCHIVE.test(doi)) continue;
      // arXiv prints none of its own, so one in the text of a preprint is of something else.
      if (preprint && text === page && !/^10\.48550\//.test(doi)) continue;
      all.add(doi.toLowerCase()); if (label) labelled.add(doi.toLowerCase());
    }
    const own = labelled.size === 1 ? labelled : all.size === 1 ? all : null;
    // As it is printed: a DOI does not distinguish case, but people do.
    if (own) { const [only] = own; for (const match of text.matchAll(DOI)) { const doi = cleanDoi(match[2]); if (doi.toLowerCase() === only) return doi; } }
  }
  return '';
}

/** How journals print the issue at the head of page 1, whatever their name. */
const HEADS = [
  `\\(${YEAR}\\)\\s*\\d+(?:\\s*\\(\\d+\\))?:(?:\\d|\\s+\\d+\\s*[–-]\\s*\\d)`, // "Optim Eng (2018) 19:1003–1030", "Auton Robot (2011) 30: 157–177"
  `\\(${YEAR}\\)\\s*volume\\s*\\d+,\\s*pp`, // "Robotica (2015) volume 33, pp. 209–224"
  `\\d\\s*\\(${YEAR}\\)\\s*\\d+\\s*[–-]\\s*\\d`, // "Computers and Structures 84 (2006) 1589–1603"
  `(?<!\\d)${YEAR};\\s*\\d+(?:\\(\\d+\\))?:\\d`, // "Int. J. Robust. Nonlinear Control 2014; 24:2458–2472"
  // Not the head of the IEEE template, which many preprints leave as it is: "JOURNAL OF LATEX CLASS FILES, VOL. 14, NO. 8, AUGUST 2015".
  `(?<!class files,?\\s*)\\bvol\\.?\\s*\\d+,\\s*no\\.?\\s*\\d+,\\s*[a-z./ -]{3,20}\\s${YEAR}`, // "VOL. 26, NO. 1, FEBRUARY 2010"
];
/** The year of the issue, as the paper is cited, rather than of the first appearance online. The dates of the file say neither. */
function yearOf({ xmp }: PdfStatement, venue: string, described: string, page: string, arxiv: string): string {
  const flat = line(page), find = (text: string, pattern: string) => new RegExp(pattern, 'iu').exec(text)?.[1];
  for (const text of [...texts(xmp?.('prism:coverdate')), ...texts(xmp?.('prism:coverdisplaydate'))]) { const year = find(text, `(?<!\\d)${YEAR}`); if (year) return year; }
  const submitted = /^(?:0[7-9]|[1-9]\d)(?:0[1-9]|1[0-2])\./.test(arxiv) ? `20${arxiv.slice(0, 2)}` : '';
  // Of several, some belong to papers the page cites, as does one from before this one was on arXiv.
  const heads = new Set(HEADS.flatMap(head => [...flat.matchAll(new RegExp(head, 'giu'))].map(match => match[1])).filter(year => year >= submitted));
  const name = venue.split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('[^\\p{L}\\p{N}]*');
  return (name && find(flat, `${name}[^()]{0,24}\\(${YEAR}\\)`)) // "Automation in Construction 21 (2012) 132–147"
    || (heads.size === 1 && [...heads][0])
    || find(flat, `to cite this article:.{3,600}?\\(${YEAR}\\)`)
    || (/10\.\d{4,9}\//.test(described) && find(described, `(?:\\(|;\\s*|,\\s)${YEAR}(?=\\)|;|\\.)`))
    || find(page, `(?:©|copyright)[^\\n\\d]{0,60}${YEAR}`) || find(page, `\\(c\\)\\s*${YEAR}`)
    || find(page, `(?:^|\\n)\\s*(?:published|出版|発行)[^\\n]{0,30}?${YEAR}`) // A line of its own, not "a method published in 2012".
    || submitted;
}

/**
 * Author, year, venue and identifiers as far as the PDF itself states them; nothing is looked up. What is doubtful is
 * left out, since an empty field is noticed and a wrong one is not.
 */
export function pdfBibliography(statement: PdfStatement): PdfBibliography {
  const page = statement.firstPageItems.map(item => item.str + (item.hasEOL ? '\n' : '')).join('');
  const described = [...texts(statement.xmp?.('dc:description')), ...texts(statement.info?.Subject)].map(line)[0] ?? '';
  const venue = line(texts(statement.xmp?.('prism:publicationname'))[0] ?? '');
  const stamp = ARXIV_STAMP.exec(page)?.[1], doi = doiOf(statement, described, page, !!stamp);
  let arxiv = '';
  try { arxiv = cleanArxivId(stamp ?? (/^10\.48550\//.test(doi) ? doi : '')); } catch { /* Not one after all. */ }
  const found: PdfBibliography = { author: authorOf(statement, page), year: yearOf(statement, venue, described, page, arxiv), venue, doi, arxiv_id: arxiv };
  return Object.fromEntries(Object.entries(found).filter(([, value]) => value));
}
