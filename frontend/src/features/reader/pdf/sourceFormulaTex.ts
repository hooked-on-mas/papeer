import type { PDFOperatorList, PDFPageProxy, TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';

type Ops = Pick<typeof import('pdfjs-dist').OPS, 'showText' | 'setTextMatrix' | 'setFont'>;
type Atom = { text: string; font: string; x: number; y: number; width: number; size: number };

// MMGreekItalic uses Latin glyph names even in PDFs where those names become
// the extracted text. Never apply this table to Latin or Unicode math fonts.
const mmGreek: Record<string, string> = {
  a: 'α', b: 'β', d: 'δ', f: 'ε', h: 'η', i: 'θ', l: 'κ', m: 'λ', n: 'μ', p: 'ξ',
  r: 'π', t: 'ρ', v: 'σ', w: 'ς', z: 'ϕ', '{': 'φ', '}': 'ψ',
};
const greekCommands = ('alpha beta gamma delta varepsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma varsigma tau upsilon ' +
  'varphi chi psi omega phi epsilon vartheta Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega').split(' ');
const greek = new Map(Array.from('αβγδεζηθικλμνξπρσςτυφχψωϕϵϑΓΔΘΛΞΠΣΥΦΨΩ', (letter, i) => [letter, greekCommands[i]]));

function symbol(atom: Atom): string | null {
  const c = atom.text.normalize('NFKC');
  const letter = atom.font === 'MMGreekItalic' ? mmGreek[c] ?? c : c;
  const command = greek.get(atom.text) ?? greek.get(letter);
  if (command) return '\\' + command;
  if (atom.font === 'MMGreekItalic' || !/^[a-zA-Z0-9]$/.test(c)) return null;
  return c;
}

function scriptPair(first: Atom, second: Atom): string | null {
  const [base, sub] = first.x < second.x ? [first, second] : [second, first];
  const dx = (sub.x - base.x - base.width) / base.size, dy = (sub.y - base.y) / base.size;
  if (dx < -.16 || dx > .25 || Math.abs(dy) < .06 || Math.abs(dy) > .67
    || sub.size < .42 * base.size || sub.size > .9 * base.size) return null;
  const main = symbol(base), script = symbol(sub);
  if (!main || !script || /^[0-9]$/.test(main)) return null;
  return main + (dy < 0 ? '_{' : '^{') + script + '}';
}

// PDF.js can coalesce a base and its script into one TextItem if both use
// the same face. Only trust a split backed by two positioned glyphs in the
// actual drawing commands. Unsupported transforms simply do not match.
function positionedPairs(list: PDFOperatorList, ops: Ops, names: Map<string, string>) {
  const pairs = new Map<string, string>();
  let font = '', scale = 1;
  let previous: Atom | null = null;
  for (let i = 0; i < list.fnArray.length; i++) {
    const op = list.fnArray[i], args = list.argsArray[i];
    if (op === ops.setFont) {
      font = names.get(args[0]) ?? '';
      scale = args[1];
    }
    if (op !== ops.showText) continue;
    const matrix = list.fnArray[i - 1] === ops.setTextMatrix && list.argsArray[i - 1][0];
    const glyph = args[0]?.length === 1 && args[0][0];
    if (font !== 'MMGreekItalic' || !matrix || matrix[1] || matrix[2] || !glyph?.unicode) {
      previous = null;
      continue;
    }
    const atom: Atom = { text: glyph.unicode, x: matrix[4], y: matrix[5], size: matrix[3] * scale,
      width: glyph.width * matrix[0] * scale / 1000, font };
    if (previous) {
      const tex = scriptPair(previous, atom);
      if (tex) pairs.set(pairKey(previous, previous.text + atom.text), tex);
    }
    previous = atom;
  }
  return pairs;
}

const pairKey = (first: Atom, text: string) => [first.x.toFixed(2), first.y.toFixed(2), text].join(':');

/** Original PDFs have no Papeer metadata. Keep their text layer and highlight
 * geometry intact and attach replacements only to complete, identified runs. */
export async function bindSourceFormulaTex(layer: HTMLElement, content: TextContent, page: PDFPageProxy,
  ops: Ops, current: () => boolean): Promise<void> {
  const items = content.items.filter((item): item is TextItem => 'str' in item && !!item.str);
  const spans = layer.querySelectorAll<HTMLElement>('span[role="presentation"]');
  if (spans.length !== items.length || items.some((item, i) => item.str !== spans[i].textContent)) return;
  const names = new Map<string, string>();
  const atoms = items.map((item): Atom => {
    if (!names.has(item.fontName)) {
      const font = page.commonObjs.has(item.fontName) && page.commonObjs.get(item.fontName);
      names.set(item.fontName, typeof font?.name === 'string' ? font.name.replace(/^[A-Z]{6}\+/, '') : '');
    }
    return { text: item.str, font: names.get(item.fontName)!, size: item.height, width: item.width,
      x: item.transform[4], y: item.transform[5] };
  });
  const merged = atoms.some(a => a.font === 'MMGreekItalic' && a.text.length === 2)
    ? positionedPairs(await page.getOperatorList(), ops, names) : null;
  if (!current()) return;
  const horizontal = (i: number) => items[i]?.dir === 'ltr' && items[i].height > 0
    && !items[i].transform[1] && !items[i].transform[2];
  for (let i = 0; i < items.length; i++) {
    const atom = atoms[i];
    if (!horizontal(i) || atom.text.length > 2) continue;
    const next = !items[i].hasEOL && horizontal(i + 1) ? atoms[i + 1] : null;
    const pair = next && scriptPair(atom, next);
    const single = symbol(atom);
    const tex = pair || merged?.get(pairKey(atom, atom.text)) || (single?.startsWith('\\') ? single : null);
    if (!tex) continue;
    const data = spans[i].dataset;
    data.pdfTex = tex;
    data.pdfPlain = atom.text;
    if (pair && next) data.pdfContinuation = next.text;
    // Typeset math may be painted after the punctuation to its right.
    const prior = atoms[i - 1];
    const right = Math.max(atom.x + atom.width, pair && next ? next.x + next.width : -Infinity);
    if (prior && /^[,.;:]$/.test(prior.text) && Math.abs(prior.y - atom.y) < .35 * atom.size
      && prior.x >= right - .12 * atom.size && prior.x < right + .4 * atom.size) data.pdfTrailing = prior.text;
    if (pair) i++;
  }
}
