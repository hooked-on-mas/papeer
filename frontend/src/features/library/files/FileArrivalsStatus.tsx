import { Button } from '@/components/ui/button';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import { arrivalsText } from './fileArrivalText';
import { useArrivals } from './useFileArrivals';

const titles = { 止める: '残りは止めて、開いた資料だけを受け取ります', すべて受信: '残りのPDFなどもすべて受け取ります', 再開: '端末の空きを増やしてから押すと、続きを受け取ります' };

/** The list is complete before its files are. Says what is still to come, and lets the reader hold the rest back. */
export function FileArrivalsStatus({ repository }: { repository: Pick<ContentRepository, 'arrivals'> }) {
  const text = useArrivals(repository, state => arrivalsText(state)?.text ?? ''), action = useArrivals(repository, state => arrivalsText(state)?.action ?? '');
  if (!text) return null;
  return <div className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-xs leading-snug text-muted-foreground">
    <span className="min-w-0 flex-1 tabular-nums">{text}</span>
    {action && <Button type="button" variant="outline" size="xs" className="shrink-0" title={titles[action]}
      onClick={() => { if (action === '再開') repository.arrivals?.goOn(); else repository.arrivals?.setPaused(action === '止める'); }}>{action}</Button>}
  </div>;
}
