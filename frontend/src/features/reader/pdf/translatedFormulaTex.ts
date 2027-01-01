import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';

// Only commands emitted by inline_tex.py. A PDF can be imported from anywhere;
// its metadata must never inject Markdown, links or arbitrary KaTeX commands.
const commands = new Set((
  'alpha beta gamma delta epsilon varepsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma varsigma tau upsilon phi varphi chi psi omega ' +
  'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega vartheta in notin subset subseteq supset supseteq approx equiv nabla partial ' +
  'le ge to gets infty sim ast star otimes sum odot cdot times pm circ cdots ldots forall exists leqslant geqslant wedge vee propto mid ' +
  'simeq cong Vert top langle rangle ne Leftarrow Rightarrow uparrow downarrow mathcal mathbb mathsf mathrm mathbf boldsymbol hat overline frac'
).split(' '));

function supported(tex: string): boolean {
  if (!tex || tex.length > 4096 || !/^[a-zA-Z0-9 {}\\_^()[\]|/<>.,:;!+*=~-]+$/.test(tex)) return false;
  let depth = 0;
  for (const [token] of tex.matchAll(/\\[a-zA-Z]+|\\[{}]|[\\{}]/g)) {
    if (token === '{') depth++;
    else if (token === '}') depth--;
    else if (token !== '\\{' && token !== '\\}' && !commands.has(token.slice(1))) return false;
    if (depth < 0 || depth > 16) return false;
  }
  return depth === 0;
}

/** Bind by position AND search text. Two visually different expressions can
 * have identical plain text, even on the same line. Never alter PDF.js text. */
export function bindFormulaTex(layer: HTMLElement, content: TextContent, data: unknown): void {
  if (typeof data !== 'string' || data.length > 1_000_000) return;
  let entries: unknown;
  try { entries = JSON.parse(data); } catch { return; }
  if (!Array.isArray(entries) || entries.length > 2000) return;
  const items = content.items.filter((item): item is TextItem => 'str' in item && !!item.str);
  const spans = layer.querySelectorAll<HTMLElement>('span[role="presentation"]');
  if (items.length !== spans.length) return;
  const byText = new Map<string, number[]>();
  items.forEach((item, i) => {
    const indices = byText.get(item.str) ?? [];
    indices.push(i);
    byText.set(item.str, indices);
  });
  for (const row of entries) {
    if (!Array.isArray(row) || row.length !== 4) continue;
    const [x, y, plain, tex] = row;
    if (!Number.isFinite(x) || !Number.isFinite(y) || typeof plain !== 'string' || typeof tex !== 'string' || !supported(tex)) continue;
    // Fractional CropBox tops can offset the invisible text baseline by
    // a fraction of a point. Still require the same label, x, and a unique hit.
    const hits = byText.get(plain)?.filter(i =>
      Math.abs(items[i].transform[4] - x) < .05 && Math.abs(items[i].transform[5] - y) < .5);
    if (hits?.length !== 1) continue;
    const span = spans[hits[0]];
    if (span.textContent !== plain) continue;
    delete span.dataset.pdfUnresolved;
    span.dataset.pdfPlain = plain;
    span.dataset.pdfTex = tex;
  }
}
