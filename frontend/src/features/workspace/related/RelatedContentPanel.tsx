import { Suspense, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, Columns2, FileText, Maximize2, NotebookPen, Paperclip, Plus, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '../../../components/ui/button';
import type { DocumentLibraryBinding, LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import { useWorkspaceCommands, useWorkspaceFocusBlocker } from '../WorkspaceCommandContext';
import { WorkspaceHeaderSlotContext } from '../WorkspaceHeaderSlot';
import { projectRelatedContent } from './relatedContent';

const noSubscribe = () => () => {};
const noSnapshot = () => 0;
const itemBinding = (binding: LibraryScopeBinding, id: string | undefined, catalogVersion: string | undefined): DocumentLibraryBinding | null => id
  ? { ...binding, get replication() { return binding.replication; }, documentId: id, catalogVersion } : null;

export function RelatedContentPanel({ binding, navigation, renderNote, openInPanel, visible, onNoteShown }: {
  binding: LibraryScopeBinding; navigation: ContentNavigationSession;
  /** Shows an attached Markdown note (to edit) or the summary (to read) inside this panel, so the current document stays in view. */
  renderNote(note: DocumentLibraryBinding): ReactNode;
  /** On small phones a note replaces the document. Tablets can keep both visible. */
  openInPanel: boolean;
  /** A closed panel stays mounted; it reads no summary of the papers opened meanwhile. */
  visible: boolean; onNoteShown(shown: boolean): void;
}) {
  const commands = useWorkspaceCommands(), library = binding.sessions.getLibrary();
  const catalog = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const selected = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
  const registry = useSyncExternalStore(binding.sessions.subscribe, binding.sessions.getSnapshot, binding.sessions.getSnapshot);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useSyncExternalStore(commands?.subscribePlacement ?? noSubscribe, commands?.getPlacementSnapshot ?? noSnapshot, commands?.getPlacementSnapshot ?? noSnapshot);
  // What this session moved last, else what the reader saved. Anything unknown counts as the center.
  const placementOf = (id: string) => {
    const known = commands?.placementOf(id);
    if (known) return known;
    try { return (binding.readerState.read(id) as { placement?: unknown } | null | undefined)?.placement === 'right' ? 'right' : 'center'; } catch { return 'center'; }
  };
  const pending = useRef(false), lifetime = useRef(0), identity = useRef<object>({});
  useWorkspaceFocusBlocker(() => !pending.current);
  useLayoutEffect(() => {
    if (!commands) return;
    const current = ++lifetime.current, token = identity.current;
    const release = commands.registerRelatedPanelGuard(token, () => !pending.current);
    const retire = () => { if (lifetime.current === current) lifetime.current++; };
    return () => { retire(); release(); };
  }, [commands]);
  const projection = projectRelatedContent(catalog.ready && catalog.selectedVersion ? library.getSelectedSnapshot() : undefined, selected.documentId);
  const available = registry.ready && registry.active && !selected.busy && !!commands;
  const [noteId, setNoteId] = useState<string | null>(null);
  // The summary has its own side of this panel, unless it is the main document already. The side chosen stays for the next paper.
  const [side, setSide] = useState<'summary' | 'notes'>('notes');
  const summaryId = openInPanel && projection.status === 'ready' && projection.summaryId !== selected.documentId ? projection.summaryId : undefined;
  const summaryShown = side === 'summary' && !!summaryId;
  // Once read, it stays behind the notes: writing a note in between does not lose the place.
  const [readSummaryId, setReadSummaryId] = useState<string | null>(null);
  const nextSummaryId = !visible ? (readSummaryId === summaryId ? readSummaryId : null) : summaryShown ? summaryId : readSummaryId;
  if (nextSummaryId !== readSummaryId) setReadSummaryId(nextSummaryId);
  const keptSummaryId = summaryId && readSummaryId === summaryId ? summaryId : undefined;
  // Never edit one note in two places: while it is the main document the panel shows the list.
  const note = projection.status === 'ready' && !summaryShown && noteId !== selected.documentId
    ? projection.items.find(item => item.id === noteId && item.kind === 'markdown') : undefined;
  const noteVersion = catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined;
  const noteBinding = useMemo(() => itemBinding(binding, note?.id, noteVersion), [binding, note?.id, noteVersion]);
  const summaryBinding = useMemo(() => itemBinding(binding, keptSummaryId, noteVersion), [binding, keptSummaryId, noteVersion]);
  useLayoutEffect(() => { onNoteShown(!!noteBinding || summaryShown); }, [noteBinding, summaryShown, onNoteShown]);
  // The note's save state sits beside its name, in this panel's own header.
  const [noteStatus, setNoteStatus] = useState<HTMLElement | null>(null);
  const noteSlots = useMemo(() => ({ title: null, status: noteStatus }), [noteStatus]);
  const closeButton = commands && (
    <Button type="button" variant="ghost" size="icon-sm" aria-label="付属ノート・添付パネルを閉じる" title="閉じる"
      onClick={() => { commands.setRelatedPanelOpen(false); }}>
      <X />
    </Button>
  );
  const open = async (item: { id: string; kind: 'pdf' | 'notebook' | 'markdown' | 'attachment' }) => {
    if (!commands || !available || pending.current) return;
    const generation = lifetime.current, version = catalog.selectedVersion, sourceId = selected.documentId;
    let invalidated = false;
    const current = () => {
      if (lifetime.current !== generation || !binding.sessions.getSnapshot().active || library.getSnapshot().selectedVersion !== version
        || navigation.getSnapshot().documentId !== sourceId) invalidated = true;
      return !invalidated;
    };
    const releases = [navigation.subscribe(current), library.subscribe(current), binding.sessions.subscribe(current)];
    pending.current = true; setBusy(true); setError('');
    try {
      const result = await commands.openContent(item, catalog.heads.length > 1 ? version ?? undefined : undefined);
      if (result.status === 'blocked' && current())
        setError('資料を開けません。入力と保存状態を確認してください。');
    } catch {
      if (current()) setError('資料を開けません。入力と保存状態を確認してください。');
    } finally { releases.forEach(release => release()); pending.current = false; if (lifetime.current === generation) setBusy(false); }
  };
  // A new Markdown note opens here beside the document when there is room, like one picked from the list; otherwise it opens in the center.
  const showNewNote = useRef<(id: string, kind: 'markdown' | 'notebook', ownerId: string) => boolean>(() => false);
  showNewNote.current = (id, kind, ownerId) => {
    if (!openInPanel || kind !== 'markdown' || navigation.getSnapshot().documentId !== ownerId) return false;
    setSide('notes'); setNoteId(id); return true;
  };
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const addToOwner = (what: 'note' | 'file', ownerId: string) => {
    if (!commands || !available || pending.current) return;
    const started = what === 'note'
      ? commands.requestAttachedNote(ownerId, (id, kind) => mounted.current && showNewNote.current(id, kind, ownerId))
      : commands.requestAttachFile(ownerId);
    setError(started ? '' : '今は追加できません。入力中の内容を確定してからやり直してください。');
  };
  const moveCenter = async (item: { id: string; kind: 'pdf' | 'notebook' | 'markdown' | 'attachment' }) => {
    if (!commands || !available || pending.current) return;
    const generation = lifetime.current;
    let invalidated = false;
    const current = () => {
      if (lifetime.current !== generation || !binding.sessions.getSnapshot().active || navigation.getSnapshot().documentId !== item.id) invalidated = true;
      return !invalidated;
    };
    const releases = [navigation.subscribe(current), binding.sessions.subscribe(current)];
    pending.current = true; setBusy(true); setError('');
    try {
      const ok = await commands.moveEditor(item, 'center');
      if (!ok && current()) setError('表示位置を変更できません。');
    } catch {
      if (current()) setError('表示位置を変更できません。');
    } finally { releases.forEach(release => release()); pending.current = false; if (lifetime.current === generation) setBusy(false); }
  };
  const sideButton = (value: typeof side, label: string) => {
    const current = (value === 'summary') === summaryShown;
    return <button type="button" aria-pressed={current} onClick={() => setSide(value)}
      className={cn('h-7 rounded-md px-3 text-xs whitespace-nowrap transition-colors touch:h-9',
        current ? 'bg-card font-semibold text-primary shadow-[0_1px_2px_oklch(0.2_0.03_168/0.16)]' : 'text-muted-foreground hover:text-foreground')}>{label}</button>;
  };
  return <section aria-label="付属ノート・添付" className="relative flex h-full min-h-0 min-w-0 flex-col border-l bg-background">
    {note && noteBinding ? <>
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b px-1.5">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="付属の一覧に戻る" title="一覧に戻る" onClick={() => setNoteId(null)}>
          <ArrowLeft />
        </Button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground" title={note.title}>{note.title}</h2>
        <div ref={setNoteStatus} className="shrink-0 px-1" />
        <Button type="button" variant="ghost" size="icon-sm" aria-label="ノートを全画面で開く" title="全画面で開く"
          disabled={!available || busy} onClick={() => { void open(note); }}>
          <Maximize2 />
        </Button>
        {closeButton}
      </div>
      {error && <p role="alert" className="shrink-0 px-3 py-1 text-xs text-destructive">{error}</p>}
      <div className="min-h-0 flex-1">
        <Suspense key={note.id} fallback={<p role="status" className="p-3 text-xs text-muted-foreground">ノートを開いています…</p>}>
          <WorkspaceHeaderSlotContext.Provider value={noteSlots}>{renderNote(noteBinding)}</WorkspaceHeaderSlotContext.Provider>
        </Suspense>
      </div>
    </> : <>
    <div className={cn('flex min-h-11 shrink-0 items-center justify-between gap-2 pr-1.5', summaryId ? 'pl-3' : 'pl-4', summaryShown && 'border-b')}>
      {summaryId ? <div role="group" aria-label="右のパネルに表示するもの" className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5">
        {sideButton('summary', '要約')}{sideButton('notes', 'ノート・添付')}
      </div> : <h2 className="truncate text-sm font-semibold text-foreground">付属ノート・添付</h2>}
      {closeButton}
    </div>
    {!summaryShown && <div className="min-h-0 flex-1 overflow-auto px-3 pt-1 pb-4 text-[0.8125rem]">
      {projection.status === 'ready' && projection.ownerId !== selected.documentId && (
        <Button type="button" variant="outline" size="sm" className="mb-3 h-auto w-full justify-start py-2 text-left whitespace-normal"
          disabled={!available || busy} onClick={() => { void open(projection.owner); }}>
          <ArrowLeft className="shrink-0" /><span className="min-w-0 break-words">元の資料: {projection.owner.title}</span>
        </Button>
      )}
      {projection.status === 'ready' && projection.owner.kind !== 'attachment' && (
        <div className="mb-3 grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!available || busy} onClick={() => addToOwner('note', projection.ownerId)}>
            <Plus />付属ノート
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={!available || busy} onClick={() => addToOwner('file', projection.ownerId)}>
            <Paperclip />ファイルを添付
          </Button>
        </div>
      )}
      {projection.status === 'unavailable' ? <p role="status" className="text-muted-foreground">付属ノート・添付を確認できません。</p>
        : projection.items.length === 0 ? <div className="space-y-1 rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground"><p className="font-medium text-foreground">付属ノート・添付はまだありません。</p><p className="text-xs leading-relaxed">この資料を読みながら書くノートや、補足のファイルをここに置けます。</p></div>
        : <ul className="min-w-0 space-y-0.5">
          {projection.items.map(item => {
            const Icon = item.kind === 'attachment' ? Paperclip : item.kind === 'notebook' ? NotebookPen : FileText;
            const kindLabel = item.kind === 'attachment' ? '添付' : item.kind === 'notebook' ? '手書きノート' : 'Markdown';
            const isCurrent = selected.documentId === item.id;
            return <li key={item.id} className={`min-w-0 rounded-lg ${isCurrent ? 'bg-accent' : ''}`}>
              <button type="button"
                className="flex min-h-11 w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-foreground/6 disabled:opacity-50"
                disabled={!available || busy}
                onClick={() => { if (openInPanel && item.kind === 'markdown' && !isCurrent) setNoteId(item.id); else void open(item); }}>
                <Icon className="mt-0.5 size-[1.125rem] shrink-0 text-primary" />
                <span className="min-w-0 flex-1 leading-snug break-words">
                  <span className="block font-medium text-foreground">{item.title}</span>
                  <span className="block text-xs text-muted-foreground">{kindLabel}</span>
                </span>
              </button>
              {isCurrent && item.kind !== 'attachment' && placementOf(item.id) !== 'center' && (
                <Button type="button" variant="outline" size="xs" className="mx-2.5 mb-2" disabled={!available || busy}
                  onClick={() => { void moveCenter(item); }}>
                  <Columns2 />中央に表示
                </Button>
              )}
            </li>;
          })}
        </ul>}
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
    </div>}
    </>}
    {summaryBinding && <div className={summaryShown ? 'min-h-0 flex-1' : 'invisible absolute inset-x-0 top-11 bottom-0'}>
      <Suspense key={summaryBinding.documentId} fallback={<p role="status" className="p-3 text-xs text-muted-foreground">要約を開いています…</p>}>
        {renderNote(summaryBinding)}
      </Suspense>
    </div>}
  </section>;
}
