import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import type { ResourceMetadata } from '../../../runtime/edits/contracts';
import type { CanonicalPdfAsset } from './canonicalPdfResource';
import { KeptOpen, type Opened } from './keptOpen';
import type { PagePictures } from './pagePictures';

/** A PDF whose bytes have been verified, with its PDF.js document and the pictures drawn of its pages. */
export interface OpenPdf extends Opened {
  readonly url: string; readonly metadata: Readonly<ResourceMetadata>;
  /** Null until `load` has succeeded. */ readonly document: PDFDocumentProxy | null;
  load(): Promise<PDFDocumentProxy>;
  readonly pictures: PagePictures<HTMLCanvasElement>;
}
/** The asset of a page to be shown, with the open PDF it is drawn from. */
export type OpenPdfAsset = CanonicalPdfAsset & { readonly pdf: OpenPdf };

const MB = 1024 * 1024;
/** Each PDF kept open costs its bytes twice and a worker, and a tablet's browser closes a page that takes too much. */
const tablet = navigator.maxTouchPoints > 1 && window.matchMedia('(pointer: coarse)').matches;
/** Shared by every view of a document, so that a PDF shown in two places is opened once. Opening them is openPdf.ts:
 * the library is on the screen before PDF.js is loaded, and it only says how long they are kept. */
export const openPdfs = new KeptOpen<OpenPdf>(tablet ? { count: 2, bytes: 32 * MB, settleMs: 1000 } : { count: 3, bytes: 96 * MB, settleMs: 1000 });
/** The side not shown is opened ahead only for PDFs up to this size. */
export const OTHER_SIDE_BYTES = (tablet ? 32 : 96) * MB;
