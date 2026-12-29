import type { LibraryPdfTextExtractor } from './canonicalLibraryCorpus';
import { pdfjs, pdfRenderingOptions } from '../../reader/pdf/pdfRendering';

/** The same PDF.js worker and extraction policy is used by both compositions. */
export const readLibraryPdfText: LibraryPdfTextExtractor = async (resource, pages, signal, idle) => {
  signal.throwIfAborted();
  if (idle) await idle.pause();
  signal.throwIfAborted();
  const loading = pdfjs.getDocument({ ...pdfRenderingOptions, data: Uint8Array.from(resource.bytes) });
  // Never tear down a worker synchronously from the pen's pointerdown handler.
  let destroying: Promise<void> | undefined;
  const destroy = () => destroying ??= loading.destroy().catch(() => {});
  const abort = () => { if (idle) setTimeout(destroy, 0); else void destroy(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await loading.promise, result = idle?.pages ?? new Map<number, string>();
    for (const pageNumber of pages) {
      if (result.has(pageNumber)) continue;
      if (idle) await idle.pause();
      signal.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      try {
        signal.throwIfAborted();
        const content = await page.getTextContent(); signal.throwIfAborted();
        result.set(pageNumber, content.items.map(item => 'str' in item ? `${item.str}${item.hasEOL ? '\n' : ' '}` : '').join(''));
      } finally { page.cleanup(); }
    }
    return result;
  } finally { signal.removeEventListener('abort', abort); await destroy(); }
};
