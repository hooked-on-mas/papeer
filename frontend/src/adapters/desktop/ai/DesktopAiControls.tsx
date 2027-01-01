/** 翻訳・要約（PC版のみ）。実行は sidecar、結果の登録はこの画面が通常の経路で行う。 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Languages } from 'lucide-react';
import type { DocumentLibraryBinding } from '../../../features/reader/DocumentLibraryBinding';
import type { DocumentLibraryView } from '../../../features/reader/DocumentLibraryView';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { Input } from '../../../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs';
import { cn } from '../../../lib/utils';
import { sourceStatus, startSummary, startTranslate, type AiSourceStatus } from './aiApi.ts';
import { ensureUploaded, registerTranslation, saveSummary, sourceResourceId, translationRegistered, type AiSource } from './aiDocument.ts';
import { aiJobs, type AiJobState } from './aiJobs.ts';
import { lostTranslationPages, translationMapping } from './translationMapping.ts';
import { AiSettingsTab } from './AiSettingsTab';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const progressText = (job: AiJobState) => job.total ? `${job.message}（${job.done ?? 0}/${job.total}）` : job.message;

function JobStatus({ job, onCancel }: { job: AiJobState; onCancel(): void }) {
  if (job.running) return <div className="flex items-center gap-2 rounded-lg border bg-muted/30 p-2">
    <p role="status" className="min-w-0 flex-1">{progressText(job)}</p>
    {job.jobId && <Button type="button" variant="outline" size="sm" onClick={onCancel}>中止</Button>}
  </div>;
  if (job.cancelled) return <p role="status">中止しました。</p>;
  return job.error ? <p role="alert" className="whitespace-pre-wrap text-destructive">{job.error}</p> : null;
}

export function DesktopAiControls({ view, binding }: { view: DocumentLibraryView; binding: DocumentLibraryBinding }) {
  // Not unmounted while the document reloads: the dialog and a registration in progress live here.
  if (view.kind !== 'pdf' || !view.translationImport) return null;
  return <AiControls view={view} binding={binding} />;
}

function AiControls({ view, binding }: { view: DocumentLibraryView; binding: DocumentLibraryBinding }) {
  const session = binding.sessions.get(binding.documentId);
  const document = useSyncExternalStore(session.subscribe, session.getSnapshot).document;
  const library = binding.sessions.getLibrary();
  const catalog = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const jobs = useSyncExternalStore(aiJobs.subscribe, aiJobs.getSnapshot);
  const resourceId = sourceResourceId(document);
  const [source, setSource] = useState<AiSource | null>(null);
  const [status, setStatus] = useState<AiSourceStatus | null>(null);
  const [open, setOpen] = useState(false), [tab, setTab] = useState('translate');
  const [pages, setPages] = useState(''), [summaryPages, setSummaryPages] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const latest = useRef(view); latest.current = view;
  const working = useRef(false);
  const job = source ? jobs.get(source.sha256) : undefined;
  const owner = `${binding.repository.scope.libraryId}/${binding.documentId}`;
  const running = !!job?.running;

  useEffect(() => {
    let alive = true;
    if (!resourceId) return;
    void binding.repository.resourceMetadata(resourceId).then(metadata => {
      if (!alive || !metadata) return;
      setSource({ resourceId, sha256: metadata.sha256 });
      void aiJobs.adopt(metadata.sha256).catch(() => {});
    }).catch(() => {});
    return () => { alive = false; };
  }, [binding, resourceId]);

  // What the AI cache already holds: asked when the dialog opens and when a job ends.
  useEffect(() => {
    let alive = true;
    if (!source || running) return;
    void sourceStatus(source.sha256).then(value => { if (alive) setStatus(value); })
      .catch(reason => { if (alive && open) setError(message(reason)); });
    return () => { alive = false; };
  }, [source, running, open]);

  const registered = translationRegistered(document, status);
  const translatedHasNotes = !!document?.translation?.pages.some(page => page.annotations.length);
  const savedSummary = !!status?.summary && catalog.items.some(item => item.ownerId === binding.documentId
    && item.metadata['papeer.summaryArticle'] === status.summary!.article_sha256);
  // A cache holding fewer pages than the current translation (an imported one) must not replace it unasked.
  const lost = document && source && status?.translation && status.page_count
    ? lostTranslationPages(document, translationMapping(document.pages, source.resourceId, status.translation.translated_pages, status.page_count)) : 0;
  const controller = view.translationImport!;
  const available = controller.available && controller.state.phase === 'idle';

  const run = async (action: () => Promise<void>, done: string) => {
    if (working.current) return;
    working.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); setNotice(done); }
    catch (reason) { setError(message(reason)); setOpen(true); }
    finally { working.current = false; setBusy(false); }
  };
  const register = () => run(() => registerTranslation(latest.current.translationImport!, session.getSnapshot().document!, source!), '訳文を表示に反映しました。「訳文」「左右」で見られます。');
  const save = () => run(() => saveSummary(binding, session.getSnapshot().document!, source!), '要約を保存しました。');

  // A finished job registers its result once, as soon as this document can take it.
  useEffect(() => {
    if (!source || !job || job.owner !== owner || job.running || job.handled || job.cancelled || job.error || working.current) return;
    if (job.kind === 'translate') {
      if (!available) return;
      // Decide from the cache as this job left it, not from what was asked before it ran.
      const sha = source.sha256, resourceId = source.resourceId;
      aiJobs.handled(sha);
      void sourceStatus(sha).then(value => {
        setStatus(value);
        const current = session.getSnapshot().document;
        if (!current || !value.translation || !value.page_count) return;
        // Replacing a translation with notes on it, or with fewer pages, is the user's decision: leave the button.
        const loses = lostTranslationPages(current, translationMapping(current.pages, resourceId, value.translation.translated_pages, value.page_count));
        if (loses || current.translation?.pages.some(page => page.annotations.length)) setOpen(true);
        else void register();
      }).catch(reason => setError(message(reason)));
    } else if (job.kind === 'article') {
      if (!catalog.ready || catalog.busy) return;
      aiJobs.handled(source.sha256); void save();
    }
  });

  const start = (kind: 'translate' | 'article', range: string, full = false) => {
    if (!source) return;
    setError(''); setNotice('');
    void aiJobs.start(source.sha256, kind, async () => {
      await ensureUploaded(binding, source);
      return kind === 'translate' ? startTranslate(source.sha256, { pages: range.trim() || undefined })
        : startSummary(source.sha256, { pages: full ? undefined : range.trim() || undefined, full_document: full });
    }, owner);
  };
  const cancel = () => { if (source) void aiJobs.cancel(source.sha256); };
  const skipped = job && !job.running && job.kind === 'translate' ? (job.result as { skipped_pages?: number[] } | null)?.skipped_pages ?? [] : [];
  const long = (status?.page_count ?? document?.pages.length ?? 0) >= 30;
  const translated = status?.translation?.translated_pages ?? [];
  const label = !running ? '翻訳・要約'
    : `${job!.kind === 'article' ? '要約中' : '翻訳中'}${job!.total ? ` ${job!.done ?? 0}/${job!.total}` : '…'}`;

  return <>
    <Button type="button" variant="ghost" size="sm" disabled={!source} title={running ? label : 'AIで翻訳・要約を作る'} aria-label={label}
      className={cn('shrink-0 group-data-writing/bar:@min-[30rem]/ink:@max-[34rem]/ink:hidden', running ? 'bg-accent text-primary' : 'text-foreground/75')}
      onClick={() => setOpen(true)}>
      <Languages className={running ? 'motion-safe:animate-pulse' : undefined} /><span className="hidden whitespace-nowrap @min-[52rem]/ink:inline group-data-writing/bar:@max-[60rem]/ink:hidden">{label}</span>
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>翻訳・要約</DialogTitle></DialogHeader>
        <Tabs className="flex-col" value={tab} onValueChange={value => setTab(String(value))}>
          <TabsList className="w-full">
            <TabsTrigger value="translate">翻訳</TabsTrigger>
            <TabsTrigger value="summary">要約</TabsTrigger>
            <TabsTrigger value="settings">AI接続設定</TabsTrigger>
          </TabsList>
          <TabsContent value="translate" className="space-y-3">
            <label className="block space-y-1">
              <span>翻訳するページ（空欄なら全ページ）</span>
              <Input value={pages} placeholder="例: 1, 3-5" disabled={running} onChange={event => setPages(event.target.value)} />
            </label>
            <Button type="button" disabled={!source || running || busy} onClick={() => start('translate', pages)}>翻訳を開始</Button>
            {job?.kind === 'translate' && <JobStatus job={job} onCancel={cancel} />}
            {job?.kind === 'translate' && (job.cancelled || !!job.error) && <p className="text-muted-foreground">もう一度実行すると、翻訳済みの部分は再利用して続きから進めます。</p>}
            {!!skipped.length && <p role="status">p.{skipped.join(', ')} は翻訳できませんでした。もう一度実行すると再試行します。</p>}
            {!!translated.length && !running && <div className="space-y-2 border-t pt-2">
              <p>翻訳済み {translated.length} / {status!.page_count} ページ{registered ? '（表示に反映済み）' : ''}</p>
              {!registered && <>
                {lost > 0 && <p role="alert">反映すると、今は訳文がある {lost} ページで訳文がなくなります（今の訳文は編集履歴に残ります）。</p>}
                {translatedHasNotes && <p className="text-muted-foreground">反映し直すと、今の訳文に書いた書き込みや付箋は編集履歴へ移ります。</p>}
                <Button type="button" variant="outline" disabled={busy || !available} onClick={() => void register()}>訳文を表示に反映</Button>
              </>}
            </div>}
          </TabsContent>
          <TabsContent value="summary" className="space-y-3">
            <label className="block space-y-1">
              <span>対象ページ（{long ? '30ページ以上は指定するか全文を選びます' : '空欄なら全文'}）</span>
              <Input value={summaryPages} placeholder="例: 1-8, 12" disabled={running} onChange={event => setSummaryPages(event.target.value)} />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={!source || running || busy || long && !summaryPages.trim()} onClick={() => start('article', summaryPages)}>要約を生成</Button>
              {long && <Button type="button" variant="outline" disabled={!source || running || busy} onClick={() => start('article', '', true)}>全文で生成</Button>}
            </div>
            {job?.kind === 'article' && <JobStatus job={job} onCancel={cancel} />}
            {!!status?.summary && !running && !savedSummary && <Button type="button" variant="outline" disabled={busy || !catalog.ready} onClick={() => void save()}>生成済みの要約を保存</Button>}
            {savedSummary && !running && <p className="text-muted-foreground">要約は保存済みです。上の「本文｜要約」で切り替えて読めます。本文と並べて読むには、右の「ノート・添付」を開いて「要約」を選びます。</p>}
          </TabsContent>
          <TabsContent value="settings"><AiSettingsTab active={open && tab === 'settings'} /></TabsContent>
        </Tabs>
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="whitespace-pre-wrap text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  </>;
}
