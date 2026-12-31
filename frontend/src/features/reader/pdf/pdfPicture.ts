import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api';
import type { PictureDrawing, PictureSpec } from './pagePictures';

export const releasePicture = (canvas: HTMLCanvasElement) => { canvas.width = 0; canvas.height = 0; canvas.remove(); };

/** How often a drawing held back by `held` looks again. */
const HELD_MS = 60;

/**
 * A page's picture alone, without its text or links. Resolves with null where there is none to show: it was cancelled,
 * or the PDF's page is not of the size it should be. While `held` says so (a pen is down) the drawing waits.
 */
export function drawPdfPicture(pdf: PDFDocumentProxy, { pdfPage, widthPt, heightPt, width, pixelRatio }: PictureSpec,
  held?: () => boolean): PictureDrawing<HTMLCanvasElement> {
  let live = true, task: RenderTask | undefined;
  const draw = async () => {
    const proxy = await pdf.getPage(pdfPage), natural = proxy.getViewport({ scale: 1 });
    if (!live || Math.abs(natural.width - widthPt) > 0.001 || Math.abs(natural.height - heightPt) > 0.001) return null;
    const viewport = proxy.getViewport({ scale: width / natural.width * pixelRatio });
    const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { alpha: false });
    canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
    if (!context) return null;
    task = proxy.render({ canvas, canvasContext: context, viewport });
    if (held) task.onContinue = (next: () => void) => {
      const proceed = () => { if (live && held()) setTimeout(proceed, HELD_MS); else next(); };
      proceed();
    };
    try { await task.promise; } catch { releasePicture(canvas); return null; }
    proxy.cleanup();
    if (!live) { releasePicture(canvas); return null; }
    return canvas;
  };
  return { result: draw().catch(() => null), cancel() { live = false; task?.cancel(); } };
}
