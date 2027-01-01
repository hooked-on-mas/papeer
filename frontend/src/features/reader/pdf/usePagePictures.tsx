import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import type { Page } from '../../../runtime/edits/contracts';
import { cappedPixelRatio, MAX_SNAPSHOT_PIXELS } from '../canvasBudget';
import { hasPdfPointerContact } from '../input/usePdfPointerInput';
import type { OpenPdf } from './openPdfs';
import { untilAtRest, type PagePictures, type PictureSpec } from './pagePictures';
import { drawPdfPicture } from './pdfPicture';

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
 * Holds pictures of the page being read and of `neighbours`, for a document shown a page at a time, and then one of the
 * page `other` shows in its place. They stay with their PDF, so that whoever shows it next has them from the start.
 * `document` is null while there is none to draw from.
 */
export function usePagePictures({ pictures, document: pdf, page, neighbours, other, ready, pageRef, paneRef, widthOf, deviceRatio }: {
  /** Null for a view that only looks at a PDF someone else reads. */ pictures: PagePictures<HTMLCanvasElement> | null;
  document: PDFDocumentProxy | null;
  page: Pick<PictureSpec, 'pdfPage' | 'widthPt' | 'heightPt'> | null; neighbours: readonly Page[];
  /** The other language of this page. */ other: { pdf: OpenPdf; page: Page } | null;
  /** The page being read is drawn. */ ready: boolean;
  pageRef: RefObject<HTMLElement | null>; paneRef: RefObject<HTMLElement | null>;
  widthOf(ratio: number): number; deviceRatio: number;
}): void {
  const spec = ({ pdfPage, widthPt, heightPt }: Pick<PictureSpec, 'pdfPage' | 'widthPt' | 'heightPt'>): PictureSpec => {
    const width = widthOf(heightPt / widthPt);
    return { pdfPage, widthPt, heightPt, width, pixelRatio: cappedPixelRatio(deviceRatio, width, width * heightPt / widthPt, MAX_SNAPSHOT_PIXELS) };
  };
  const specsOf = (pages: readonly Page[]) => pages.flatMap(({ background, widthPt, heightPt }) =>
    background.kind === 'pdf' ? [spec({ pdfPage: background.pdfPage, widthPt, heightPt })] : []);
  // Pages are renewed by every stroke; only what is drawn of them counts here.
  const specs = JSON.stringify(!page ? [] : [spec(page), ...specsOf(neighbours).filter(value => value.pdfPage !== page.pdfPage)]);
  const shown = useRef<PictureSpec | null>(null); shown.current = pdf && ready && page ? spec(page) : null;
  useEffect(() => {
    if (!pictures) return;
    const [current, ...others] = JSON.parse(specs) as PictureSpec[];
    if (!pdf || !ready || !current) { pictures.pause(); return; }
    // The touch that turned to this page does not count: only what is seen from here on.
    const busy = untilAtRest(() => hasPdfPointerContact(paneRef.current), REST_MS);
    if (others.length) pictures.keep(current, () => copyCanvas(pageRef.current?.querySelector('canvas'), current));
    pictures.prepare(current.pdfPage, others, value => drawPdfPicture(pdf, value, busy), PREPARE_AFTER_MS, busy);
  }, [pictures, pdf, ready, specs, pageRef, paneRef]);
  // What was on the screen last is there again when the reader comes back.
  useLayoutEffect(() => () => {
    if (!pictures) return;
    const last = shown.current; if (last) pictures.keep(last, () => copyCanvas(pageRef.current?.querySelector('canvas'), last));
    pictures.pause();
  }, [pictures, pageRef]);

  const otherPdf = other && other.pdf.pictures !== pictures ? other.pdf : null, otherSpec = JSON.stringify(other ? specsOf([other.page]) : []);
  useEffect(() => {
    const [value] = JSON.parse(otherSpec) as PictureSpec[];
    if (!pictures || !otherPdf || !ready || !value) return;
    let live = true;
    const busy = untilAtRest(() => hasPdfPointerContact(paneRef.current), REST_MS);
    // It is only a convenience: if the PDF cannot be opened, that is told where it is shown.
    void otherPdf.load().then(document => {
      if (live) otherPdf.pictures.prepare(value.pdfPage, [value], one => drawPdfPicture(document, one, busy), PREPARE_AFTER_MS, () => busy() || pictures.busy);
    }, () => {});
    return () => { live = false; otherPdf.pictures.pause(); };
  }, [pictures, otherPdf, otherSpec, ready, paneRef]);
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
