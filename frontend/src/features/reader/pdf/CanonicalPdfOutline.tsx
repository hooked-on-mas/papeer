import { useEffect, useRef, useState } from 'react';
import { ListTree, PanelLeftClose } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { Page } from '../../../runtime/edits/contracts';
import type { ContentRepository } from '../../../runtime/edits/ports';
import { pdfjs, pdfRenderingOptions } from './pdfRendering';
import { canonicalPdfResourceBinding, readCanonicalPdfResource, assertCanonicalPdfDocument } from './canonicalPdfResource';
import { loadOutline, type OutlineEntry, type PdfDocumentLike } from '../pdfLinks';
import type { PdfSearchHit } from './pdfTextSearch';

const OUTLINE_OPEN_KEY = 'papeer.reader.outlineOpen';
const initiallyOpen = () => {
  try { const saved = window.localStorage.getItem(OUTLINE_OPEN_KEY); if (saved !== null) return saved === '1'; } catch { /* storage unavailable */ }
  return typeof window !== 'undefined' && window.innerWidth >= 1200;
};

/** The PDF's outline in a column left of the pages; it folds to a narrow strip and remembers which. */
export function CanonicalPdfOutline({ pages, currentPageId, resources, navigate }: { pages: readonly Page[]; currentPageId: string;
  resources: Pick<ContentRepository, 'scope' | 'readResource'>; navigate(hit: PdfSearchHit): boolean }) {
  const [open, setOpenState] = useState(initiallyOpen), [attempt, retry] = useState(0);
  const setOpen = (value: boolean) => {
    setOpenState(value);
    try { window.localStorage.setItem(OUTLINE_OPEN_KEY, value ? '1' : '0'); } catch { /* the choice lasts this session */ }
  };
  const [entries, setEntries] = useState<OutlineEntry[] | null>(null), [status, setStatus] = useState('');
  const current = pages.find(page => page.id === currentPageId);
  const key = current?.background.kind === 'pdf' ? `${current.background.resourceId}:${current.background.sourceRevision}` : '';
  useEffect(() => {
    const controller = new AbortController(); setEntries(null);
    if (!open || !current || current.background.kind !== 'pdf') { setStatus(''); return () => controller.abort(); }
    setStatus('目次を読み込み中…');
    const hide = () => { controller.abort(); }; window.addEventListener('pagehide', hide);
    void (async () => {
      const binding = canonicalPdfResourceBinding(resources.scope, current);
      const resource = await readCanonicalPdfResource(binding, resources); controller.signal.throwIfAborted();
      const loading = pdfjs.getDocument({ ...pdfRenderingOptions, data: resource.bytes });
      const abort = () => { void loading.destroy().catch(() => {}); };
      controller.signal.addEventListener('abort', abort, { once: true });
      try {
        const pdf = await loading.promise; controller.signal.throwIfAborted();
        assertCanonicalPdfDocument(binding, resource.metadata, pdf.numPages);
        const outline = await pdf.getOutline(); controller.signal.throwIfAborted();
        const doc: PdfDocumentLike = { numPages: pdf.numPages, getOutline: async () => outline,
          getDestination: id => pdf.getDestination(id), getPageIndex: ref => pdf.getPageIndex(ref), getPage: n => pdf.getPage(n) };
        const found = await loadOutline(doc); controller.signal.throwIfAborted();
        setEntries(found); setStatus(found.length ? '' : '目次はありません');
      } finally { controller.signal.removeEventListener('abort', abort); await loading.destroy(); }
    })().catch(() => { if (!controller.signal.aborted) setStatus('目次を取得できませんでした'); });
    return () => { window.removeEventListener('pagehide', hide); controller.abort(); };
    // The resource key identifies the document; moving within it does not reload the outline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, resources, attempt]);
  const currentPdfPage = current?.background.kind === 'pdf' ? current.background.pdfPage : undefined;
  // The section being read: the last heading that starts at or before this page.
  let reading = -1;
  entries?.forEach((entry, index) => { if (entry.page !== undefined && currentPdfPage !== undefined && entry.page <= currentPdfPage) reading = index; });
  const readingRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { readingRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [reading]);
  // A PDF known to have no outline keeps only the narrow strip (the saved open/closed choice is left alone).
  if (open && entries !== null && entries.length === 0) return <div className="flex h-full w-9 shrink-0 flex-col items-center bg-reader-bg pt-1.5 touch:w-11">
    <Button type="button" variant="ghost" size="icon-sm" disabled aria-label="このPDFには目次がありません" title="このPDFには目次がありません"
      className="opacity-40"><ListTree className="size-4" /></Button>
  </div>;
  if (!open) return <div className="flex h-full w-9 shrink-0 flex-col items-center bg-reader-bg pt-1.5 touch:w-11">
    <Button type="button" variant="ghost" size="icon-sm" aria-label="目次を開く" title="目次を開く" aria-expanded={false}
      onClick={() => setOpen(true)}><ListTree className="size-4" /></Button>
  </div>;
  return <nav aria-label="目次" className="flex h-full w-60 shrink-0 flex-col border-r bg-background text-[0.8125rem]">
    <div className="flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3">
      <span className="flex-1 font-semibold">目次</span>
      <Button type="button" variant="ghost" size="icon-xs" aria-label="目次を閉じる" title="目次を閉じる" aria-expanded
        onClick={() => setOpen(false)}><PanelLeftClose /></Button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
      {status && <div className="flex flex-col items-start gap-2 px-3 py-2 text-muted-foreground">
        <span role="status">{status}</span>
        {status === '目次を取得できませんでした' && <Button type="button" variant="outline" size="xs" onClick={() => retry(value => value + 1)}>再試行</Button>}
      </div>}
      {entries?.map((entry, index) => {
        const target = entry.page === undefined ? undefined : pages.find(page => page.background.kind === 'pdf'
          && current?.background.kind === 'pdf' && page.background.resourceId === current.background.resourceId
          && page.background.sourceRevision === current.background.sourceRevision && page.background.pdfPage === entry.page);
        // Rows sit close together; only where a chapter or section with parts of its own has ended is there a little room.
        const gap = index === 0 || entry.depth >= entries[index - 1].depth ? '' : entry.depth === 0 ? 'mt-2' : 'mt-1';
        return <button key={index} type="button" disabled={!target} ref={index === reading ? readingRef : undefined}
          aria-current={index === reading ? 'location' : undefined}
          style={{ paddingLeft: `${10 + Math.min(entry.depth, 6) * 12}px` }}
          className={`flex w-full items-start gap-2 rounded-md py-0.5 pr-2 text-left leading-tight hover:bg-foreground/6 disabled:opacity-40 touch:py-1.5 ${gap} ${index === reading ? 'bg-accent font-semibold text-foreground' : 'text-muted-foreground'}`}
          onClick={() => { if (target) navigate({ pageId: target.id, backgroundRevision: target.backgroundRevision, start: 0, end: 0, y: entry.anchor_y }); }}>
          <span className="min-w-0 flex-1 break-words">{entry.title}</span>
          {entry.page !== undefined && <span className="shrink-0 text-xs tabular-nums opacity-80">{entry.page}</span>}
        </button>;
      })}
    </div>
  </nav>;
}
