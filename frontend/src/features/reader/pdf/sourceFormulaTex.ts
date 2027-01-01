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
  const { text, font } = atom;
  const c = text.normalize('NFKC');
  const letter = font === 'MMGreekItalic' ? mmGreek[c] ?? c : c;
  const command = greek.get(text) ?? greek.get(letter);
  if (!command && (font === 'MMGreekItalic' || !/^[a-zA-Z0-9]$/.test(c))) return null;
  const value = command ? '\\' + command : c;
  if (/^MSBM/.test(font) || /^[ℂℍℕℙℚℝℤ]$/.test(text)) return '\\mathbb{' + value + '}';
  if (/^CMSY/.test(font) && /^[A-Z]$/.test(c)) return '\\mathcal{' + c + '}';
  if (/Bold|^RMTMIB/i.test(font)) {
    return (command || /BoldIt/i.test(font) ? '\\boldsymbol{' : '\\mathbf{') + value + '}';
  }
  return value;
}

const mathFace = /^(?:CMMI|CMSY|MSBM|RMTMI|RBLMI|MMGreekItalic)/;
const variableFace = /(?:Italic|[-]It|BoldIt)$/i;
const product = (a: Atom) => /^[A-Z][a-z]$/.test(a.text) && (mathFace.test(a.font) || variableFace.test(a.font));

function scriptPosition(base: Atom, sub: Atom): boolean {
  const dx = (sub.x - base.x - base.width) / base.size, dy = (sub.y - base.y) / base.size;
  return dx >= -.16 && dx <= .25 && Math.abs(dy) >= .06 && Math.abs(dy) <= .67
    && sub.size >= .42 * base.size && sub.size <= .9 * base.size;
}

function scriptPair(first: Atom, second: Atom): string | null {
  const [base, sub] = first.x < second.x ? [first, second] : [second, first];
  if (!scriptPosition(base, sub)) return null;
  const main = product(base) ? Array.from(base.text, text => symbol({ ...base, text })).join('') : symbol(base);
  const script = sub.text === '∗' ? '\\ast' : symbol(sub);
  if (!main || !script || /^[0-9]$/.test(main)) return null;
  return main + (sub.y < base.y ? '_{' : '^{') + script + '}';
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
    if (!mathFace.test(font) || !matrix || matrix[1] || matrix[2] || !glyph?.unicode) {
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

const operators = new Map([['+', '+'], ['−', '-'], ['-', '-'], ['=', '='], ['<', '<'], ['>', '>'],
  ['∈', '\\in '], ['≤', '\\le '], ['≥', '\\ge ']]);

// Parse a single operand. A script can be split across PDF.js items even
// when its base is merged with the preceding factor (e.g. Ax_{k+1}).
function operand(atoms: Atom[], start: number, merged: Map<string, string> | null) {
  const a = atoms[start];
  if (!a) return null;
  const joined = merged?.get(pairKey(a, a.text));
  if (joined) return { tex: joined, end: start + 1 };
  // PDF.js inserts a zero-height spacer even inside some script pairs.
  const next = atoms[start + 1];
  const scriptIndex = next?.text === ' ' && !next.size ? start + 2 : start + 1;
  const b = atoms[scriptIndex];
  let tex = b && scriptPair(a, b);
  if (!tex) {
    if (b && scriptPosition(a, b)) return null;
    const single = symbol(a);
    return single && (single.startsWith('\\') || mathFace.test(a.font) || variableFace.test(a.font))
      ? { tex: single, end: start + 1 } : null;
  }
  let end = scriptIndex + 1;
  const script = a.x < b.x ? b : a;
  const sign = atoms[end], offset = atoms[end + 1];
  // Overlapping sub- and superscripts must not become two separate factors.
  if (sign && scriptPosition(a.x < b.x ? a : b, sign)
    && Math.abs(sign.y - script.y) > .1 * script.size) return null;
  if (sign && /^[+−×-]$/.test(sign.text) && Math.abs(sign.y - script.y) < .05 * script.size) {
    const value = offset && (symbol(offset) ?? (/^\d+$/.test(offset.text) ? offset.text : null));
    if (!value || Math.abs(offset.y - script.y) > .05 * script.size
      || Math.abs(offset.size / script.size - 1) > .12 || Math.abs(sign.x - script.x - script.width) > .3 * script.size
      || Math.abs(offset.x - sign.x - sign.width) > .3 * script.size) return null;
    tex = tex.slice(0, -1) + (sign.text === '×' ? '\\times ' : operators.get(sign.text)) + value + '}';
    end += 2;
  }
  return { tex, end };
}

// A simple argument is sometimes split into three items. If the closing
// delimiter is fused with prose, we cannot bind the whole call safely.
function term(atoms: Atom[], start: number, merged: Map<string, string> | null) {
  const value = operand(atoms, start, merged);
  if (!value || !atoms[value.end]?.text.startsWith('(')) return value;
  const open = atoms[value.end], argument = atoms[value.end + 1], close = atoms[value.end + 2];
  const symbolTex = argument && symbol(argument);
  if (open.text !== '(' || !symbolTex || close?.text !== ')' ||
    [open, argument, close].some(a => Math.abs(a.y - atoms[start].y) > .08 * atoms[start].size)) return null;
  return { tex: value.tex + '(' + symbolTex + ')', end: value.end + 3 };
}

// Keep complete operands selectable individually. Join them only when both
// operands and their connecting operator are actually in the selection.
function connector(atoms: Atom[], start: number, end: number) {
  const skipSpace = (i: number) => atoms[i]?.text === ' ' ? i + 1 : i;
  const previous = atoms[end - 1], factor = atoms[end];
  if (/^[A-Z]$/.test(previous.text) && factor && greek.has(factor.text)
    && Math.abs(factor.x - previous.x - previous.width) < .15 * previous.size
    && Math.abs(previous.y - factor.y) < .05 * previous.size) return { next: end, tex: '' };
  const at = skipSpace(end), op = atoms[at], tex = op && operators.get(op.text);
  const next = skipSpace(at + 1), right = atoms[next], base = atoms[start];
  if (!tex || !right || Math.abs(op.y - base.y) > .08 * base.size || Math.abs(right.y - base.y) > .08 * base.size
    || op.x < previous.x || right.x < op.x) return null;
  return { next, tex };
}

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
  const merged = atoms.some(a => mathFace.test(a.font) && a.text.length === 2)
    ? positionedPairs(await page.getOperatorList(), ops, names) : null;
  if (!current()) return;
  const horizontal = (i: number) => items[i]?.dir === 'ltr' && items[i].height > 0
    && !items[i].transform[1] && !items[i].transform[2];
  // Detect text painted in font order, even across multiple lines. Inspect
  // each visual row in PDF order, allowing local punctuation/script swaps.
  const indices = atoms.map((_, i) => i).filter(i => horizontal(i) && atoms[i].text.trim());
  indices.sort((i, j) => atoms[j].y - atoms[i].y);
  for (let start = 0; start < indices.length;) {
    const top = atoms[indices[start]];
    let end = start + 1;
    while (end < indices.length && top.y - atoms[indices[end]].y < .55 * top.size) end++;
    const row = indices.slice(start, end).sort((i, j) => atoms[i].x - atoms[j].x);
    // Columns and tables can be painted independently at the same height.
    for (let left = 0; left < row.length;) {
      let right = left + 1;
      while (right < row.length) {
        const previous = atoms[row[right - 1]];
        if (atoms[row[right]].x - previous.x - previous.width > 3 * top.size) break;
        right++;
      }
      const run = row.slice(left, right).sort((i, j) => i - j);
      if (run.some((i, j) => j > 0 && atoms[run[j - 1]].x - atoms[i].x > 1.5 * top.size)) {
        for (const i of run) spans[i].dataset.pdfUnresolved = 'true';
      }
      left = right;
    }
    start = end;
  }
  let join: ReturnType<typeof connector> = null;
  for (let i = 0; i < items.length; i++) {
    const atom = atoms[i];
    if (!horizontal(i) || spans[i].dataset.pdfUnresolved) continue;
    const run = term(atoms, i, merged);
    if (!run || items.slice(i, run.end).some((item, j) => item.str.trim() && (!horizontal(i + j)
      || (item.hasEOL && i + j + 1 < run.end)))) {
      if ((mathFace.test(atom.font) && !/^[\s,.;:]*$/.test(atom.text))
        || (variableFace.test(atom.font) && /^[a-zA-Z]$/.test(atom.text))
        || /^(MMRelation|MMVariable|MMEtc)$/.test(atom.font)) spans[i].dataset.pdfUnresolved = 'true';
      continue;
    }
    const nextJoin = connector(atoms, i, run.end);
    const data = spans[i].dataset;
    if (join?.next === i) data.pdfJoin = join.tex;
    else if (run.end === i + 1 && !mathFace.test(atom.font) && !run.tex.startsWith('\\') && !nextJoin) continue;
    join = nextJoin;
    data.pdfTex = run.tex;
    data.pdfPlain = atom.text;
    const rest = atoms.slice(i + 1, run.end);
    if (rest.length) data.pdfContinuation = rest.map(a => a.text).join('');
    // Typeset math may be painted after the punctuation to its right.
    const prior = atoms[i - 1];
    const right = Math.max(atom.x + atom.width, ...rest.map(a => a.x + a.width));
    if (prior && /^[,.;:]$/.test(prior.text) && Math.abs(prior.y - atom.y) < .35 * atom.size
      && prior.x >= right - .12 * atom.size && prior.x < right + .4 * atom.size) data.pdfTrailing = prior.text;
    i = (join?.next ?? run.end) - 1;
  }
}
