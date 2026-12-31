import { useEffect, useRef } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import type { Page } from '../../../runtime/edits/contracts';
import { cappedPixelRatio } from '../canvasBudget';
import type { PictureDrawing } from '../pdf/pagePictures';
import { drawPdfPicture, releasePicture } from '../pdf/pdfPicture';

/** A few of these are held at once, so each gets at most 32 MB; an A4 page 1150px wide is still sharp at 200% scale. */
const MAX_PIXELS = 2 ** 23;

/** A page's picture alone, without its text or links. The last one stays, stretched, until the next is drawn. */
export function StackedPdfCanvas({ document: pdf, page, width, pixelRatio, onDrawn }: {
  document: PDFDocumentProxy; page: Page; width: number; pixelRatio: number;
  /** `false` once the picture is gone. */
  onDrawn(drawn: boolean): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const report = useRef(onDrawn); report.current = onDrawn;
  const pdfPage = page.background.kind === 'pdf' ? page.background.pdfPage : 0;
  const { widthPt, heightPt } = page;
  useEffect(() => {
    let live = true, drawing: PictureDrawing<HTMLCanvasElement> | undefined;
    const draw = async () => {
      drawing = drawPdfPicture(pdf, { pdfPage, widthPt, heightPt, width,
        pixelRatio: cappedPixelRatio(pixelRatio, width, width * heightPt / widthPt, MAX_PIXELS) });
      const canvas = await drawing.result; if (!canvas) return;
      if (!live || !host.current) { releasePicture(canvas); return; }
      host.current.querySelectorAll('canvas').forEach(releasePicture);
      host.current.append(canvas); report.current(true);
    };
    // A page that only flies past is not drawn, and a zoom is drawn once it has come to rest.
    const timer = setTimeout(() => { void draw(); }, host.current?.firstChild ? 200 : 30);
    return () => { live = false; clearTimeout(timer); drawing?.cancel(); };
  }, [pdf, pdfPage, widthPt, heightPt, width, pixelRatio]);
  useEffect(() => {
    const element = host.current;
    return () => { element?.querySelectorAll('canvas').forEach(releasePicture); report.current(false); };
  }, []);
  return <div ref={host} className="pointer-events-none absolute inset-0 [&>canvas]:h-full [&>canvas]:w-full" />;
}
