import { useEffect, useRef } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import type { Page } from '../../../runtime/edits/contracts';
import { cappedPixelRatio } from '../canvasBudget';

/** A few of these are held at once, so each gets at most 32 MB; an A4 page 1150px wide is still sharp at 200% scale. */
const MAX_PIXELS = 2 ** 23;
const release = (canvas: HTMLCanvasElement) => { canvas.width = 0; canvas.height = 0; canvas.remove(); };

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
    let live = true, task: RenderTask | undefined;
    const draw = async () => {
      const proxy = await pdf.getPage(pdfPage), natural = proxy.getViewport({ scale: 1 });
      if (!live || Math.abs(natural.width - widthPt) > 0.001 || Math.abs(natural.height - heightPt) > 0.001) return;
      const ratio = cappedPixelRatio(pixelRatio, width, width * heightPt / widthPt, MAX_PIXELS);
      const viewport = proxy.getViewport({ scale: width / natural.width * ratio });
      const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { alpha: false });
      canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
      if (!context) return;
      task = proxy.render({ canvas, canvasContext: context, viewport });
      try { await task.promise; } catch { release(canvas); return; }
      proxy.cleanup();
      if (!live || !host.current) { release(canvas); return; }
      host.current.querySelectorAll('canvas').forEach(release);
      host.current.append(canvas); report.current(true);
    };
    // A page that only flies past is not drawn, and a zoom is drawn once it has come to rest.
    const timer = setTimeout(() => { void draw().catch(() => {}); }, host.current?.firstChild ? 200 : 30);
    return () => { live = false; clearTimeout(timer); task?.cancel(); };
  }, [pdf, pdfPage, widthPt, heightPt, width, pixelRatio]);
  useEffect(() => {
    const element = host.current;
    return () => { element?.querySelectorAll('canvas').forEach(release); report.current(false); };
  }, []);
  return <div ref={host} className="pointer-events-none absolute inset-0 [&>canvas]:h-full [&>canvas]:w-full" />;
}
