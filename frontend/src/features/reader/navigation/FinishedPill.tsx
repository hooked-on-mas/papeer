import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';

const DONE_MS = 6000;
/** The way back stands where the button just was: the second press of a double one is not meant for it. */
const DOUBLE_PRESS_MS = 500;

/**
 * On a paper's last page: marks it read where one is, instead of in the list. Closed, it stays away while the paper is open.
 * Mount it anew (`key`) for another document.
 */
export function FinishedPill({ read, setRead, atEnd, raised }: {
  read: boolean; setRead(read: boolean): Promise<boolean>; atEnd: boolean; /** Another button has the bottom row. */ raised: boolean;
}) {
  const [state, setState] = useState<'offer' | 'saving' | 'done' | 'closed'>('offer'), [failed, setFailed] = useState(false);
  const doneAt = useRef(0);
  useEffect(() => {
    if (state !== 'done') return;
    const timer = setTimeout(() => setState('closed'), DONE_MS); return () => clearTimeout(timer);
  }, [state]);
  if (state === 'closed' || !atEnd || read && state === 'offer') return null;
  const change = (value: boolean) => {
    setFailed(false); setState('saving');
    void setRead(value).catch(() => false).then(changed => {
      setFailed(!changed); doneAt.current = Date.now();
      if (changed) setState(value ? 'done' : 'closed'); else setState(value ? 'offer' : 'done');
    });
  };
  const done = state === 'done';
  return <div role="group" aria-label="読書状態" data-finished-pill=""
    // It takes every press on it, also while it saves: nothing reaches the pen and the page underneath.
    className={`absolute right-3 z-30 flex items-center rounded-full bg-popover shadow-float ${raised
      ? 'bottom-[max(0.75rem,env(safe-area-inset-bottom))] max-sm:bottom-[calc(max(0.75rem,env(safe-area-inset-bottom))+2.75rem)]' : 'bottom-[max(0.75rem,env(safe-area-inset-bottom))]'}`}>
    {done && <span role="status" className="flex items-center gap-1.5 pl-3.5 text-sm"><Check className="size-4 text-primary" aria-hidden />既読にしました</span>}
    {failed && <span role="alert" className="pl-3.5 text-sm text-destructive">変更できませんでした</span>}
    <Button type="button" variant="ghost" disabled={state === 'saving'} className={`h-9 min-h-9 gap-1.5 rounded-l-full rounded-r-none pr-2 pl-3 ${done ? 'text-muted-foreground' : ''}`}
      onClick={() => { if (!done || Date.now() - doneAt.current > DOUBLE_PRESS_MS) change(!done); }}>
      {done ? '取り消す' : <><Check className="size-4" aria-hidden />既読にする</>}
    </Button>
    <Button type="button" variant="ghost" className="size-9 min-h-9 rounded-l-none rounded-r-full p-0"
      aria-label="既読のボタンを閉じる" title="閉じる" onClick={() => setState('closed')}>
      <X className="size-4" aria-hidden />
    </Button>
  </div>;
}
