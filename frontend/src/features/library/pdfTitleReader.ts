import { pdfjs, pdfRenderingOptions } from '../reader/pdf/pdfRendering';
import { choosePdfTitle, type PdfTextItem } from './pdfTitle';

const READ_LIMIT_MS = 8000;

/**
 * A guess at the paper's title for the name of an imported PDF (document-information Title, else the large type
 * on page 1). Only page 1 is read. Any failure, or a PDF slow to open, gives null so the caller keeps the file name.
 * The bytes are copied because pdf.js hands its buffer to a worker; the caller's array stays usable.
 */
export async function guessPdfTitle(bytes: Uint8Array, fileName: string): Promise<string | null> {
  const loading = pdfjs.getDocument({ ...pdfRenderingOptions, data: Uint8Array.from(bytes) });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guess = async (): Promise<string | null> => {
    try {
      const pdf = await loading.promise;
      const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
      const fromMetadata = choosePdfTitle({ title: info?.Title }, fileName);
      if (fromMetadata) return fromMetadata;
      const page = await pdf.getPage(1);
      try {
        const content = await page.getTextContent();
        const items = content.items.filter((item): item is typeof item & PdfTextItem => 'str' in item);
        return choosePdfTitle({ firstPageItems: items }, fileName);
      } finally { page.cleanup(); }
    } catch { return null; }
  };
  try {
    return await Promise.race([guess(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), READ_LIMIT_MS); })]);
  } finally {
    clearTimeout(timer);
    // A stuck worker may never answer the destroy, so it is only a cleanup that nobody waits for.
    void loading.destroy().catch(() => {});
  }
}
