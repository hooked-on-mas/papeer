import { useLayoutEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { cappedPixelRatio, MAX_SNAPSHOT_PIXELS } from '../canvasBudget';
import type { CaptureBounds } from './canonicalPdfCapturePlan';
import type { CanonicalPdfTextBinding } from './canonicalPdfHighlight';
import { releasePicture } from './pdfPicture';

export function PdfClipPreview({ binding, bounds }: {
  binding: CanonicalPdfTextBinding; bounds: CaptureBounds;
}) {
  const [zoom, setZoom] = useState(100);
  const preview = useRef<HTMLCanvasElement>(null);
  const { width, height, scale, rotation } = binding.renderViewport;
  const w = width * bounds.width / scale, h = height * bounds.height / scale;

  useLayoutEffect(() => {
    const canvas = preview.current, context = canvas?.getContext('2d');
    if (!canvas || !context || !binding.isCurrent()) return;
    const { canvas: source, pdfPage } = binding;
    // Show the reader bitmap immediately. It also serves as a fallback if the
    // page becomes unavailable. Zooming the preview never changes image export.
    const sw = source.width * bounds.width, sh = source.height * bounds.height;
    const ratio = cappedPixelRatio(Math.min(8, 1600 / w), w, h, MAX_SNAPSHOT_PIXELS, 4096);
    canvas.width = Math.max(1, Math.floor(w * ratio));
    canvas.height = Math.max(1, Math.floor(h * ratio));
    context.drawImage(source, source.width * bounds.x, source.height * bounds.y,
      sw, sh, 0, 0, canvas.width, canvas.height);
    if (!pdfPage) return;

    // Render just the selected rectangle at reading resolution, even when the
    // underlying page is fitted to a narrow pane in the two-page view.
    const detail = canvas.ownerDocument.createElement('canvas');
    detail.width = canvas.width;
    detail.height = canvas.height;
    const viewport = pdfPage.getViewport({ scale: ratio, rotation });
    const task = pdfPage.render({ canvas: detail, viewport, background: 'white',
      transform: [1, 0, 0, 1, -bounds.x * viewport.width, -bounds.y * viewport.height] });
    let active = true;
    void task.promise.then(() => {
      if (active) context.drawImage(detail, 0, 0);
    }, () => { /* cancelled or unavailable, leave the bitmap in place */ }).finally(() => releasePicture(detail));
    return () => { active = false; task.cancel(); };
  }, [binding, bounds, h, rotation, w]);

  const maxWidth = Math.max(120, w * 4);
  return <div className="min-w-0 space-y-2 md:sticky md:top-0">
    <div className="flex items-center justify-between">
      <span className="text-sm font-medium">PDFの選択範囲</span>
      <div className="flex items-center rounded-lg bg-muted p-0.5">
        <Button size="icon-sm" variant="ghost" aria-label="画像を縮小" title="縮小"
          disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}><Minus /></Button>
        <Button size="sm" variant="ghost" className="w-14 tabular-nums" title="標準の大きさに戻す"
          aria-label="画像を標準の大きさに戻す" onClick={() => setZoom(100)}>{zoom}%</Button>
        <Button size="icon-sm" variant="ghost" aria-label="画像を拡大" title="拡大"
          disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}><Plus /></Button>
      </div>
    </div>
    <div className="relative max-h-[32dvh] min-h-20 overflow-hidden rounded-md border bg-white md:max-h-[min(72dvh,calc(100dvh-11rem))] md:min-h-40">
      {/* Size the frame at 100% so repeated zoom clicks stay under the pointer. */}
      <div style={{ aspectRatio: w / h, maxWidth }} />
      <div className="absolute inset-0 flex flex-col overflow-auto overscroll-contain">
        <canvas ref={preview} aria-label="切り抜くPDFの範囲" className="m-auto h-auto max-w-none shrink-0"
          style={{ width: zoom + '%', maxWidth: maxWidth * zoom / 100 }} />
      </div>
    </div>
  </div>;
}
