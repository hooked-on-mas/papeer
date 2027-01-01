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
// MTMI subsets assign different character codes to capital Greek letters.
// Match the PDF encoding name, never a fixed control code (as in inline_tex.py).
const capitals = new Map(Array.from('ΓΔΘΛΞΠΣΥΦΨΩ', letter => [greek.get(letter) + '1', letter]));

function symbol(atom: Atom): string | null {
  const { text, font } = atom;
  if (font.startsWith('STIXMathCalligraphy') && /^[\ue22d-\ue246]$/.test(text)) {
    return '\\mathcal{' + String.fromCharCode(65 + text.charCodeAt(0) - 0xe22d) + '}';
  }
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

const mathFace = /^(?:CMMI|CMSY|MSBM|RMTMI|RBLMI|MTMI$|MMGreekItalic)/;
const variableFace = /(?:Italic|[-]It|BoldIt)$/i;
const product = (a: Atom) => /^[A-Z][a-z]$/.test(a.text) && (mathFace.test(a.font) || variableFace.test(a.font));

function scriptPosition(base: Atom, sub: Atom): boolean {
  const dx = (sub.x - base.x - base.width) / base.size, dy = (sub.y - base.y) / base.size;
  return dx >= -.16 && dx <= .25 && Math.abs(dy) >= .06 && Math.abs(dy) <= .67
    && sub.size >= .42 * base.size && sub.size <= .9 * base.size;
}

function scriptPair(first: Atom, second: Atom, merged?: Map<string, string> | null): string | null {
  const [base, sub] = first.x < second.x ? [first, second] : [second, first];
  if (!scriptPosition(base, sub)) return null;
  const main = product(base) ? Array.from(base.text, text => symbol({ ...base, text })).join('') : symbol(base);
  const label = sub.text.normalize('NFKC').replace(/ /g, '');
  const script = merged?.get(pairKey(sub, sub.text)) ??
    (sub.text === '∗' ? '\\ast' : sub.font.startsWith('STIXMath-Italic') && /^[A-Z]{2,4}$/.test(label) ? label : symbol(sub));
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
  ['∈', '\\in '], ['≤', '\\le '], ['≥', '\\ge '], [':', ':'], ['→', '\\to '], ['←', '\\gets '],
  ['⊆', '\\subseteq '], ['⊂', '\\subset '], ['⊇', '\\supseteq '], ['⊃', '\\supset '],
  ['≈', '\\approx '], ['≠', '\\ne '], ['×', '\\times '], ['∉', '\\notin ']]);

// A reserve variable can have both a direction above it and an index
// below it. Do not treat the index as a new, independent variable.
function indexedSymbol(base: Atom, upper?: Atom, lower?: Atom) {
  const sign = upper?.text === '↑' ? '\\uparrow' : upper?.text === '↓' ? '\\downarrow' : upper?.text === '∗' ? '\\ast' : null;
  if (!sign || !upper || !lower || upper.y <= base.y || lower.y >= base.y
    || !scriptPosition(base, upper) || !scriptPosition(base, lower)
    || Math.abs(upper.x - lower.x) > .14 * base.size) return null;
  const value = symbol(base), index = symbol(lower);
  return value && index ? value + '_{' + index + '}^{' + sign + '}' : null;
}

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
  const stacked = indexedSymbol(a, b, atoms[scriptIndex + 1]);
  if (stacked) {
    const end = scriptIndex + 2;
    const comma = atoms[end]?.text === ' ' && !atoms[end].size ? end + 1 : end;
    const following = atoms[comma];
    // PDF.js may put the comma and the second base into a single item.
    if (following?.text.startsWith(',') && Math.abs(following.y - a.y) < .08 * a.size) {
      const second = indexedSymbol({ ...following, text: following.text.slice(1).trim() }, atoms[comma + 1], atoms[comma + 2]);
      if (second) return { tex: stacked + ',' + second, end: comma + 3 };
    }
    return { tex: stacked, end };
  }
  let tex = b && scriptPair(a, b, merged);
  if (!tex) {
    // A reduced digit and the following prose sometimes share a PDF.js
    // item ("0 also has ..."). Consume only the positioned digit.
    const digit = b?.text.match(/^(\d)(?=\s+\p{L})/u)?.[1];
    if (digit && b.x > a.x && (mathFace.test(a.font) || variableFace.test(a.font))) {
      const pair = scriptPair(a, { ...b, text: digit });
      if (pair) return { tex: pair, end: scriptIndex + 1, prefix: digit };
    }
    if (b && scriptPosition(a, b)) return null;
    const single = symbol(a);
    return single && (single.startsWith('\\') || mathFace.test(a.font) || variableFace.test(a.font))
      ? { tex: single, end: start + 1 } : null;
  }
  let end = scriptIndex + 1;
  const script = a.x < b.x ? b : a;
  const sign = atoms[end], offset = atoms[end + 1];
  // Some publishers paint a complete nested index before its base.
  // Both levels need independent position and size evidence.
  if (sign && a.x < b.x && scriptPosition(sign, a)) {
    const base = symbol(sign);
    if (base) return { tex: base + (a.y < sign.y ? '_{' : '^{') + tex + '}', end: end + 1 };
  }
  // Overlapping sub- and superscripts must not become two separate factors.
  if (sign && scriptPosition(a.x < b.x ? a : b, sign)
    && Math.abs(sign.y - script.y) > .1 * script.size) return null;
  const indexComma = sign?.text === ',' && Math.abs(sign.size / script.size - 1) <= .12;
  if (sign && (indexComma || /^[+−×-]$/.test(sign.text)) && Math.abs(sign.y - script.y) < .05 * script.size) {
    const value = offset && (symbol(offset) ?? (/^\d+$/.test(offset.text) ? offset.text : null));
    if (!value || Math.abs(offset.y - script.y) > .05 * script.size
      || Math.abs(offset.size / script.size - 1) > .12 || Math.abs(sign.x - script.x - script.width) > .3 * script.size
      || Math.abs(offset.x - sign.x - sign.width) > .3 * script.size) return null;
    const separator = indexComma ? ',' : sign.text === '×' ? '\\times ' : operators.get(sign.text);
    tex = tex.slice(0, -1) + separator + value + '}';
    end += 2;
  }
  return { tex, end };
}

// A simple argument is sometimes split into three items. If the closing
// delimiter is fused with prose, we cannot bind the whole call safely.
function term(atoms: Atom[], start: number, merged: Map<string, string> | null) {
  const value = operand(atoms, start, merged);
  if (!value || value.prefix) return value;
  // An index interval may be split by typeface instead of by symbol.
  const at = atoms[value.end]?.text === ' ' ? value.end + 1 : value.end;
  if (atoms[at]?.text.startsWith('=')) {
    const line = atoms.slice(at, at + 3);
    const interval = line.map(item => item.text).join('').normalize('NFKC').replace(/ /g, '');
    if (/^=\[\d+,[A-Za-z0-9]+\]$/.test(interval) && line.every(item => item.font.startsWith('STIXMath')
      && Math.abs(item.y - atoms[start].y) < .08 * atoms[start].size)) {
      return { tex: value.tex + interval, end: at + line.length };
    }
  }
  if (!atoms[value.end]?.text.startsWith('(')) return value;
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
    const font = names.get(item.fontName)!;
    let text = item.str;
    if (font === 'MTMI' && /^[\x00-\x1f]$/.test(text)) {
      const name = page.commonObjs.get(item.fontName)?.differences?.[text.charCodeAt(0)];
      text = capitals.get(name) ?? text;
    }
    return { text, font, size: item.height, width: item.width,
      x: item.transform[4], y: item.transform[5] };
  });
  const merged = atoms.some(a => mathFace.test(a.font) && a.text.length === 2)
    ? positionedPairs(await page.getOperatorList(), ops, names) : null;
  if (!current()) return;
  // A subset can use the tab character for a visible letter such as Ω.
  // Keep PDF.js offsets intact and supply the decoded letter for plain copy.
  atoms.forEach(({ text }, i) => {
    if (text !== items[i].str) spans[i].dataset.pdfGlyph = text;
  });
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
    const nextJoin = run.prefix ? null : connector(atoms, i, run.end);
    const data = spans[i].dataset;
    if (join?.next === i) data.pdfJoin = join.tex;
    else if (run.end === i + 1 && !mathFace.test(atom.font) && !variableFace.test(atom.font)
      && !run.tex.startsWith('\\') && !nextJoin) continue;
    join = nextJoin;
    data.pdfTex = run.tex;
    data.pdfPlain = items[i].str;
    const rest = atoms.slice(i + 1, run.end);
    // PDF.js inserts a BR for an empty EOL item between a superscript and
    // subscript. Include it in the exact match without changing the text layer.
    if (rest.length) data.pdfContinuation = items.slice(i + 1, run.end).map((item, j) => {
      const before = spans[i + j].nextSibling?.nodeName === 'BR' ? '\n' : '';
      return before + (j === rest.length - 1 ? run.prefix ?? item.str : item.str);
    }).join('');
    // Typeset math may be painted after the punctuation to its right.
    const prior = atoms[i - 1];
    const right = Math.max(atom.x + atom.width, ...rest.map(a => a.x + a.width));
    if (prior && /^[,.;:]$/.test(prior.text) && Math.abs(prior.y - atom.y) < .35 * atom.size
      && prior.x >= right - .12 * atom.size && prior.x < right + .4 * atom.size) data.pdfTrailing = prior.text;
    i = (join?.next ?? run.end) - 1;
  }
}
