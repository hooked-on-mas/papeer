import { Suspense, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowLeft, Columns2, FileText, Maximize2, NotebookPen, Paperclip, Plus, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { DocumentLibraryBinding, LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import { useWorkspaceCommands, useWorkspaceFocusBlocker } from '../WorkspaceCommandContext';
import { WorkspaceHeaderSlotContext } from '../WorkspaceHeaderSlot';
import { projectRelatedContent } from './relatedContent';

const noSubscribe = () => () => {};
const noSnapshot = () => 0;

export function RelatedContentPanel({ binding, navigation, renderNote, openInPanel, onNoteShown }: {
  binding: LibraryScopeBinding; navigation: ContentNavigationSession;
  /** Edits an attached Markdown note inside this panel, so the current document stays in view. */
  renderNote(note: DocumentLibraryBinding): ReactNode;
  /** On small phones a note replaces the document. Tablets can keep both visible. */
  openInPanel: boolean; onNoteShown(shown: boolean): void;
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
  // Never edit one note in two places: while it is the main document the panel shows the list.
  const note = projection.status === 'ready' && noteId !== selected.documentId
    ? projection.items.find(item => item.id === noteId && item.kind === 'markdown') : undefined;
  const noteVersion = catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined;
  const noteBinding = useMemo<DocumentLibraryBinding | null>(() => note?.id
    ? { ...binding, get replication() { return binding.replication; }, documentId: note.id, catalogVersion: noteVersion } : null,
  [binding, note?.id, noteVersion]);
  useLayoutEffect(() => { onNoteShown(!!noteBinding); }, [noteBinding, onNoteShown]);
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
    setNoteId(id); return true;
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
  return <section aria-label="付属ノート・添付" className="flex h-full min-h-0 min-w-0 flex-col border-l bg-background">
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
    <div className="flex min-h-11 shrink-0 items-center justify-between pr-1.5 pl-4">
      <h2 className="truncate text-sm font-semibold text-foreground">付属ノート・添付</h2>
      {closeButton}
    </div>
    <div className="min-h-0 flex-1 overflow-auto px-3 pt-1 pb-4 text-[0.8125rem]">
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
            const kindLabel = item.summary ? '要約' : item.kind === 'attachment' ? '添付' : item.kind === 'notebook' ? '手書きノート' : 'Markdown';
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
    </div>
    </>}
  </section>;
}
