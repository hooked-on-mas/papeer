import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import type { Page } from '../../../runtime/edits/contracts';
import { cappedPixelRatio, MAX_SNAPSHOT_PIXELS } from '../canvasBudget';
import { hasPdfPointerContact } from '../input/usePdfPointerInput';
import { PagePictures, untilAtRest, type PictureSpec } from './pagePictures';
import { drawPdfPicture, releasePicture } from './pdfPicture';

/** After the page being read is drawn, its text layer and the reader's next press come first. */
const PREPARE_AFTER_MS = 80;
/** Drawing ahead goes on this long after the last touch or stroke, so that it is not in the way of the next one. */
const REST_MS = 600;

function copyCanvas(from: HTMLCanvasElement | null | undefined, { width, widthPt, heightPt, pixelRatio }: PictureSpec) {
  if (!from?.width || !from.height) return null;
  const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { alpha: false });
  if (!context) return null;
  canvas.width = Math.max(1, Math.floor(width * pixelRatio)); canvas.height = Math.max(1, Math.floor(width * heightPt / widthPt * pixelRatio));
  context.drawImage(from, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Holds pictures of the page being read and of `neighbours`, for a document shown a page at a time.
 * `document` is null while there is none to draw from or the pages are shown one under another.
 */
export function usePagePictures({ document: pdf, resource, page, neighbours, ready, pageRef, paneRef, widthOf, deviceRatio }: {
  document: PDFDocumentProxy | null; /** Changes with the PDF. */ resource: object;
  page: Pick<PictureSpec, 'pdfPage' | 'widthPt' | 'heightPt'> | null; neighbours: readonly Page[];
  /** The page being read is drawn. */ ready: boolean;
  pageRef: RefObject<HTMLElement | null>; paneRef: RefObject<HTMLElement | null>;
  widthOf(ratio: number): number; deviceRatio: number;
}): PagePictures<HTMLCanvasElement> {
  const [pictures] = useState(() => new PagePictures<HTMLCanvasElement>({ release: releasePicture }));
  const spec = ({ pdfPage, widthPt, heightPt }: Pick<PictureSpec, 'pdfPage' | 'widthPt' | 'heightPt'>): PictureSpec => {
    const width = widthOf(heightPt / widthPt);
    return { pdfPage, widthPt, heightPt, width, pixelRatio: cappedPixelRatio(deviceRatio, width, width * heightPt / widthPt, MAX_SNAPSHOT_PIXELS) };
  };
  // Pages are renewed by every stroke; only what is drawn of them counts here.
  const specs = JSON.stringify(!page ? [] : [page, ...neighbours.flatMap(({ background, widthPt, heightPt }) =>
    background.kind === 'pdf' && background.pdfPage !== page.pdfPage ? [{ pdfPage: background.pdfPage, widthPt, heightPt }] : [])].map(spec));
  useEffect(() => {
    const [current, ...others] = JSON.parse(specs) as PictureSpec[];
    if (!pdf || !ready || !current) { pictures.pause(); return; }
    // The touch that turned to this page does not count: only what is seen from here on.
    const busy = untilAtRest(() => hasPdfPointerContact(paneRef.current), REST_MS);
    if (others.length) pictures.keep(current, () => copyCanvas(pageRef.current?.querySelector('canvas'), current));
    pictures.prepare(current.pdfPage, others, value => drawPdfPicture(pdf, value, busy), PREPARE_AFTER_MS, busy);
  }, [pictures, pdf, ready, specs, pageRef, paneRef]);
  const none = !pdf;
  useLayoutEffect(() => () => pictures.clear(), [pictures, resource, none]);
  return pictures;
}

/** What is shown of a page until it has been drawn: its picture if there is one, otherwise nothing. */
export function PagePicture({ pictures, pdfPage, width, height }: { pictures: PagePictures<HTMLCanvasElement>; pdfPage: number; width: number; height: number }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = host.current, canvas = pictures.at(pdfPage); if (!element || !canvas) return;
    element.append(canvas);
    return () => { if (canvas.parentNode === element) canvas.remove(); };
  }, [pictures, pdfPage]);
  // The page itself is drawn in whole pixels, and nothing should move when it takes over.
  return <div ref={host} data-page-picture="" className="pointer-events-none absolute top-0 left-0 [&>canvas]:h-full [&>canvas]:w-full"
    style={{ width: Math.floor(width), height: Math.floor(height) }} />;
}
