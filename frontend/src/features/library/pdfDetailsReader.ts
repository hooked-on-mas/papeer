import { pdfjs, pdfRenderingOptions } from '../reader/pdf/pdfRendering';
import type { LibraryPdfDetails } from './LibrarySession';
import { pdfBibliography } from './pdfBibliography';
import { choosePdfTitle, type PdfTextItem } from './pdfTitle';

const READ_LIMIT_MS = 8000;

/**
 * What an imported PDF says of itself: a guess at the paper's title for its name (document-information Title, else the
 * large type on page 1), and its bibliography. Only page 1 is read. After a failure, or when a PDF is slow to open, it is
 * what was found until then, so without a title the caller keeps the file name.
 * The bytes are copied because pdf.js hands its buffer to a worker; the caller's array stays usable.
 */
export async function readPdfDetails(bytes: Uint8Array, fileName: string): Promise<LibraryPdfDetails> {
  const loading = pdfjs.getDocument({ ...pdfRenderingOptions, data: Uint8Array.from(bytes) });
  const found: LibraryPdfDetails = { title: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<void> => {
    try {
      const pdf = await loading.promise;
      const about = await pdf.getMetadata().catch(() => null), info = about?.info as { Title?: unknown; Author?: unknown; Subject?: unknown } | undefined;
      found.title = choosePdfTitle({ title: info?.Title }, fileName);
      const page = await pdf.getPage(1);
      try {
        const content = await page.getTextContent();
        const firstPageItems = content.items.filter((item): item is typeof item & PdfTextItem => 'str' in item);
        found.title ??= choosePdfTitle({ firstPageItems }, fileName);
        found.metadata = pdfBibliography({ info, xmp: name => about?.metadata?.get(name), firstPageItems, title: found.title });
      } finally { page.cleanup(); }
    } catch { /* What was found until here is kept. */ }
  };
  try {
    await Promise.race([read(), new Promise<void>(resolve => { timer = setTimeout(resolve, READ_LIMIT_MS); })]);
    return { ...found };
  } finally {
    clearTimeout(timer);
    // A stuck worker may never answer the destroy, so it is only a cleanup that nobody waits for.
    void loading.destroy().catch(() => {});
  }
}
