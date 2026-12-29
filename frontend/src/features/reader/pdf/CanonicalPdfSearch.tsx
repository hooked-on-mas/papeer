import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import type { Page } from '../../../runtime/edits/contracts';
import type { ContentRepository } from '../../../runtime/edits/ports';
import { canonicalPdfSearchPages } from './canonicalPdfSearchPages';
import { searchPdfPages, type PdfSearchHit } from './pdfTextSearch';
import { onScreen } from '../navigation/pageTurn';
import { cn } from '@/lib/utils';

export function CanonicalPdfSearch({ pages, currentPageId, resources, navigate, clear }: { pages: readonly Page[]; currentPageId: string;
  resources: Pick<ContentRepository, 'scope' | 'readResource'>; navigate(hit: PdfSearchHit): boolean; clear(): void }) {
  const [query, setQuery] = useState(''), [open, setOpen] = useState(false), [index, setIndex] = useState(-1);
  const [result, setResult] = useState<{ hits: PdfSearchHit[]; limited: boolean } | null>(null);
  const [status, setStatus] = useState('');
  const waiting = useRef(0); // The direction asked for while the search was still running.
  const trigger = useRef<HTMLButtonElement>(null), field = useRef<HTMLInputElement>(null);
  // The field floats over the corner of the page, as a browser's own does: the toolbar has no room to spare for it.
  const [host, setHost] = useState<Element | null>(null);
  const show = () => { setHost(trigger.current?.closest('[data-reader-root]')?.querySelector('#original') ?? null); setOpen(true); };
  // Ctrl+F (⌘F) opens this search. A text editor beside the page keeps its own, as do dialogs.
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f') return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[contenteditable]:not([contenteditable=false]), textarea, [role=dialog]')) return;
      if (!trigger.current || !onScreen(trigger.current)) return;
      event.preventDefault(); show(); field.current?.select();
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);
  useEffect(() => {
    const controller = new AbortController(); setResult(null); setIndex(-1);
    if (!open || !query.trim()) { setStatus(''); return () => controller.abort(); }
    setStatus('検索中…');
    const hide = () => { controller.abort(); setOpen(false); }; window.addEventListener('pagehide', hide);
    const timer = window.setTimeout(() => {
      void searchPdfPages(canonicalPdfSearchPages(pages, resources, controller.signal), query, controller.signal).then(value => {
        if (!controller.signal.aborted) { setResult(value); setStatus(value.limited ? '結果の上限に達しました' : ''); }
      }, () => { if (!controller.signal.aborted) setStatus('本文を取得できませんでした'); });
    }, 250);
    return () => { window.clearTimeout(timer); window.removeEventListener('pagehide', hide); controller.abort(); };
  }, [pages, resources, query, open]);
  /** The first match from the page being read, in the direction asked for. */
  const fromHere = (hits: PdfSearchHit[], amount: number) => {
    const order = new Map(pages.map((page, position) => [page.id, position])), here = order.get(currentPageId) ?? 0;
    const of = (hit: PdfSearchHit) => order.get(hit.pageId) ?? 0;
    if (amount > 0) return Math.max(0, hits.findIndex(hit => of(hit) >= here));
    for (let at = hits.length - 1; at >= 0; at--) if (of(hits[at]) <= here) return at;
    return hits.length - 1;
  };
  const step = (amount: number) => {
    if (!result) { waiting.current = amount; return; }
    if (!result.hits.length) return;
    const next = index < 0 ? fromHere(result.hits, amount) : (index + amount + result.hits.length) % result.hits.length;
    if (navigate(result.hits[next])) setIndex(next); else setStatus('移動できませんでした');
  };
  useEffect(() => {
    const amount = waiting.current;
    if (!result || !amount) return;
    waiting.current = 0; step(amount);
    // Only the arrival of results runs a step asked for earlier.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);
  const panel = <div className={cn('flex items-center gap-0.5 rounded-lg text-xs', host
    ? 'absolute top-2 right-4 z-20 max-w-[calc(100%-2rem)] bg-popover p-1.5 text-popover-foreground shadow-float' : 'shrink-0 bg-muted p-0.5')}>
      <Input ref={field} aria-label="PDF本文検索" placeholder="本文を検索…" className="h-8 w-48 min-w-24 text-[0.8125rem] touch:h-10" value={query} autoFocus
        onChange={event => { clear(); waiting.current = 0; setQuery(event.target.value); }}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
          else if (event.key === 'Escape') { event.preventDefault(); clear(); setOpen(false); }
        }} />
      <Button type="button" variant="ghost" size="icon-sm" aria-label="前の結果" title="前の結果" disabled={!result?.hits.length} onClick={() => step(-1)}>
        <ChevronUp />
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="次の結果" title="次の結果" disabled={!result?.hits.length} onClick={() => step(1)}>
        <ChevronDown className="size-3.5" />
      </Button>
      <span role="status" className="px-1 text-xs text-muted-foreground whitespace-nowrap">
        {status || (result ? `${result.hits.length}件${index >= 0 ? `・${index + 1}件目` : ''}` : '')}
      </span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="本文検索を閉じる" title="閉じる" onClick={() => { clear(); setOpen(false); }}>
        <X />
      </Button>
    </div>;
  return <>
    <Button ref={trigger} type="button" variant={open ? 'secondary' : 'ghost'} size="sm" aria-label="本文検索" title="PDF本文検索（Ctrl+F）" className="shrink-0 text-foreground/75 group-data-writing/bar:@min-[30rem]/ink:@max-[34rem]/ink:hidden" aria-expanded={open}
      onClick={() => { clear(); if (open) setOpen(false); else show(); }}>
      <Search /><span className="hidden @min-[56rem]/ink:inline group-data-writing/bar:@max-[64rem]/ink:hidden">本文検索</span>
    </Button>
    {open && (host ? createPortal(panel, host) : panel)}
  </>;
}
