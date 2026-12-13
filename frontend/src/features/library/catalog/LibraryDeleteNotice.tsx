import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { NOTE_APPEND_NOTICE_MS } from '../../notes/append/NoteAppendDialog';

/** The passing notice after a delete. It leaves by itself like the "added to note" notice, and stays while the pointer or focus is on it. */
export function LibraryDeleteNotice({ id, message, onUndo, onClose }: {
  /** Changes with each delete so a new notice restarts the countdown. */
  id: string; message: string; onUndo?: () => void; onClose: () => void;
}) {
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => { setHover(false); setFocus(false); }, [id]);
  const held = hover || focus;
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => close.current(), NOTE_APPEND_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [held, id]);
  return <div role="status" onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
    onFocus={() => setFocus(true)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocus(false); }}
    className="fixed bottom-4 left-1/2 z-50 flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border bg-background p-2.5 text-sm shadow-lg">
    <span className="min-w-0 flex-1 truncate" title={message}>{message}</span>
    {onUndo && <Button type="button" variant="outline" size="xs" onClick={onUndo}>元に戻す</Button>}
    <Button type="button" variant="ghost" size="icon-xs" aria-label="通知を閉じる" onClick={onClose}>×</Button>
  </div>;
}

/** The overlay shown while a file is dragged over the window. It never takes pointer events, so the drop reaches the page. */
export function LibraryDropOverlay({ folderName }: { folderName: string }) {
  return <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[70] flex items-center justify-center bg-background/70 p-4">
    <div className="absolute inset-3 rounded-xl border-2 border-dashed border-primary/60" />
    <div className="relative space-y-1 text-center">
      <p className="text-base font-semibold text-foreground">PDF をドロップして取り込む</p>
      <p className="text-xs text-muted-foreground">保存先：{folderName}</p>
    </div>
  </div>;
}
