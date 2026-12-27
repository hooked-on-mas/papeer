import { useEffect, useState } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { initialBackPill, nextBackPill } from './backPill';

/**
 * A small "back to p.N" button shown right after a jump (citation, outline, search, page box...).
 * It is the only way to return without a keyboard (Alt+Left), so it stays until dismissed,
 * used, or the reader is back on that page. Everything but the buttons ignores the pointer.
 */
export function ReaderBackPill({ back, pageNumber, goBack }: {
  back: { pageNumber: number; depth: number; top: object } | null; pageNumber: number; goBack(): void;
}) {
  const [state, setState] = useState(() => initialBackPill(back?.depth ?? 0, back?.top ?? null));
  const depth = back?.depth ?? 0, top = back?.top ?? null, backPageNumber = back?.pageNumber ?? null;
  useEffect(() => {
    setState(current => nextBackPill(current, { type: 'observe', depth, top, pageNumber, backPageNumber }));
  }, [depth, top, pageNumber, backPageNumber]);
  if (!back || !state.visible) return null;
  const dismiss = () => setState(current => nextBackPill(current, { type: 'dismiss' }));
  return <div role="group" aria-label="元の位置に戻る" data-reader-back-pill
    className="pointer-events-none absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 z-30 flex items-center rounded-full bg-popover shadow-float">
    <Button type="button" variant="ghost" className="pointer-events-auto h-9 min-h-9 gap-1.5 rounded-l-full rounded-r-none pl-3 pr-2"
      aria-label={`元の位置（${back.pageNumber}ページ）に戻る`} title="元の位置に戻る（Alt+←）"
      onClick={() => { goBack(); dismiss(); }}>
      <ArrowLeft className="size-4" aria-hidden />p.{back.pageNumber} に戻る
    </Button>
    <Button type="button" variant="ghost" className="pointer-events-auto size-9 min-h-9 rounded-l-none rounded-r-full p-0"
      aria-label="戻るボタンを閉じる" title="閉じる" onClick={dismiss}>
      <X className="size-4" aria-hidden />
    </Button>
  </div>;
}
