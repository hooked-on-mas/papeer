import katex from 'katex';
import 'katex/dist/katex.min.css';
import type { FormulaPart } from '../../lib/pdfSelection';

/** Render math atoms only. Prose from the PDF stays plain React text, even
 * when it contains Markdown links, HTML or dollar signs. */
export function formulaPreview(parts: readonly FormulaPart[], displayMode = false) {
  let valid = true;
  const content = parts.map((part, i) => {
    if (typeof part === 'string') return part;
    const { tex } = part;
    if (tex.trim() && tex.length <= 4096 && !/[$\r\n]/.test(tex)) {
      try {
        const html = katex.renderToString(tex, {
          displayMode, throwOnError: true, trust: false, maxSize: 10, maxExpand: 500,
        });
        return <span key={i} dangerouslySetInnerHTML={{ __html: html }} />;
      } catch { /* Show a safe, editable fallback for incomplete input. */ }
    }
    valid = false;
    return <code key={i} className="text-destructive">{tex || '…'}</code>;
  });
  return { content, valid };
}
