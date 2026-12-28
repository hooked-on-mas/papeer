import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { LibraryCreateIdentity } from '../../library/LibrarySession';
import type { DocumentLibraryBinding } from '../../reader/DocumentLibraryBinding';
import { EditGraph } from '../../../runtime/edits/editGraph';
import { validateTemplateInput } from '../../../runtime/markdown/noteTemplates';
import { analyzeMarkdownImages } from '../../../runtime/markdown/markdownImages';
import { assertResourceBindings } from '../../../runtime/edits/contentPublication';
import { LayoutTemplate } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { NativeSelect } from '../../../components/ui/native-select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';

const BUILTIN = ['何を解決する論文？', '新しい点', '主な結果', '前提・限界', '自分に使えそうな点', '疑問・次に調べること'].map(x => `## ${x}`).join('\n\n');
const BUILTIN_NAME = '読書メモ';

export function MarkdownTemplates({ binding, currentContent, onInsert, onOpenChange }: { binding: DocumentLibraryBinding; currentContent: string; onInsert(value: string): void; onOpenChange(open: boolean): void }) {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding]);
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const [open, setOpen] = useState(false), [selected, setSelected] = useState(''), [content, setContent] = useState(BUILTIN);
  const [draft, setDraft] = useState<{ id: string | null; name: string; content: string; baseVersion?: string } | null>(null);
  const [selectedVersion, setSelectedVersion] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [editPending, setEditPending] = useState(false);
  const generation = useRef(0), guard = useRef(false), createIdentity = useRef<LibraryCreateIdentity | null>(null);
  const editAttempt = useRef<{ id: string; baseVersion: string; content: string } | null>(null);
  guard.current = open;
  useEffect(() => binding.sessions.registerScopeViewGuard(() => !guard.current), [binding.sessions]);
  useEffect(() => { if (!library.getSnapshot().ready) void library.refresh(); }, [library]);
  useEffect(() => () => { generation.current++; onOpenChange(false); }, [onOpenChange]);
  const choose = async (id: string) => {
    const token = ++generation.current; setSelected(id); setConfirmDelete(false); setError(''); setBusy(true);
    try {
      if (!id) { setSelectedVersion(''); setContent(BUILTIN); return; }
      const read = await binding.repository.read(id); if (token !== generation.current) return;
      if (read.heads.length !== 1 || read.waiting.length) throw new Error('template-head');
      const item = new EditGraph(read.checkpoint).snapshot(read.heads[0]);
      if (!item || item.kind !== 'markdown') throw new Error('template-body');
      const catalogItem = library.getSnapshot().templates.find(entry => entry.id === id);
      if (!catalogItem) throw new Error('template-missing');
      validateTemplateInput(catalogItem.title, item.content);
      setSelectedVersion(item.version);
      setContent(item.content);
    } catch { if (token === generation.current) setError('テンプレートを読み込めません。再試行してください。'); }
    finally { if (token === generation.current) setBusy(false); }
  };
  const save = async () => {
    if (!draft || busy) return; let value: { name: string; content: string };
    try { value = validateTemplateInput(draft.name, draft.content); } catch { setError('名前と本文を確認してください。'); return; }
    if (state.templates.some(item => item.id !== draft.id && item.title === value.name)) { setError('同じ名前のテンプレートがあります。'); return; }
    setBusy(true); setError('');
    try {
      if (!editAttempt.current && !createIdentity.current) {
        const images = analyzeMarkdownImages(value.content);
        if (images.problems.length) throw new Error('template-image-invalid');
        await assertResourceBindings({ kind: 'markdown', id: binding.documentId, version: binding.documentId,
          content: value.content, appendIds: [], imageResources: images.imageResources }, id => binding.repository.resourceMetadata(id));
      }
      if (!draft.id) {
        createIdentity.current ??= { itemId: crypto.randomUUID(), contentVersion: crypto.randomUUID(), batchId: crypto.randomUUID() };
        const identity = createIdentity.current, id = identity.itemId;
        if (!await library.createTemplate(value.name, value.content, identity)) throw new Error('template-create');
        if (!library.getSnapshot().templates.some(item => item.id === id)) throw new Error('template-create-result');
        createIdentity.current = null; setDraft(null); await choose(id);
      } else {
        const session = binding.sessions.getMarkdown(draft.id), owner = Symbol('template-editor');
        if (!editAttempt.current) await session.refresh();
        if (!session.acquireEditor(owner)) throw new Error('template-busy');
        try {
          if (editAttempt.current) {
            if (editAttempt.current.id !== draft.id || editAttempt.current.baseVersion !== draft.baseVersion
              || editAttempt.current.content !== value.content) throw new Error('template-retry-mismatch');
            await session.retry();
          } else {
            if (!session.getSnapshot().ready || session.getSnapshot().heads.length !== 1
              || session.getSnapshot().accepted?.version !== draft.baseVersion) throw new Error('template-conflict');
            editAttempt.current = { id: draft.id, baseVersion: draft.baseVersion!, content: value.content };
            setEditPending(true); session.editText(value.content, owner); await session.flush();
          }
          if (!session.canLeave() || session.getSnapshot().accepted?.content !== value.content) throw new Error('template-save');
        } finally { session.releaseEditor(owner); }
        editAttempt.current = null; setEditPending(false);
        setDraft(null); await choose(draft.id);
      }
    } catch { setError(editAttempt.current || createIdentity.current
      ? 'テンプレートを保存できません。内容を保持しています。再試行してください。'
      : 'テンプレートを保存できません。名前・本文・画像参照を確認してください。'); }
    finally { setBusy(false); }
  };
  const item = state.templates.find(x => x.id === selected);
  const close = () => { generation.current++; onOpenChange(false); setOpen(false); };
  return <>{!state.ready && state.error && <Button type="button" variant="outline" size="sm" onClick={() => void library.refresh()}>テンプレート一覧の読み込みを再試行</Button>}
    <Button type="button" variant="ghost" size="sm" aria-label="テンプレートを使う" title="テンプレートを使う" disabled={!state.ready || !!state.pendingId}
      onClick={() => { onOpenChange(true); setOpen(true); setError(''); }}><LayoutTemplate /><span className="hidden @min-[44rem]/note:inline">テンプレート</span></Button>
    <Dialog open={open} onOpenChange={next => { if (!next && !busy && !draft && !state.pendingId) close(); }}>
    <DialogContent showCloseButton={!busy && !draft && !state.pendingId} className="sm:max-w-xl">
      <DialogHeader><DialogTitle>このライブラリのテンプレート</DialogTitle></DialogHeader>
      {error && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      {draft ? <div className="space-y-4 text-sm">
        <label className="block space-y-1.5"><span className="text-xs font-medium text-muted-foreground">テンプレート名</span>
          <Input aria-label="テンプレート名" value={draft.name} readOnly={busy || editPending || !!draft.id || !!state.pendingId} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label className="block space-y-1.5"><span className="text-xs font-medium text-muted-foreground">テンプレート本文</span>
          <textarea aria-label="テンプレート本文" className="h-56 w-full rounded-md border border-input bg-card px-3 py-2 leading-relaxed focus:border-ring focus:ring-3 focus:ring-ring/25 focus:outline-none"
            value={draft.content} readOnly={busy || editPending || !!state.pendingId} onChange={event => setDraft({ ...draft, content: event.target.value })} /></label>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy || editPending || !!state.pendingId} onClick={() => { createIdentity.current = null; setDraft(null); }}>編集を取り消す</Button>
          <Button type="button" disabled={busy} onClick={() => void save()}>テンプレートを保存</Button>
        </DialogFooter>
      </div> : <div className="space-y-4 text-sm">
        <label className="block space-y-1.5"><span className="text-xs font-medium text-muted-foreground">テンプレート</span>
          <NativeSelect aria-label="テンプレート" disabled={busy} value={selected} onChange={event => void choose(event.target.value)}>
            <option value="">{BUILTIN_NAME}</option>{state.templates.map(entry => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
          </NativeSelect></label>
        {busy ? <p role="status" className="text-muted-foreground">テンプレートを読み込んでいます…</p>
          : !error && <pre className="max-h-64 overflow-auto rounded-md bg-muted px-4 py-3 font-sans leading-relaxed whitespace-pre-wrap">{content}</pre>}
        <div className="flex flex-wrap items-center gap-1">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft({ id: null, name: '', content: '' })}>新規作成</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft({ id: null, name: '', content: currentContent })}>現在のノートから作成</Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy || !!error} onClick={() => setDraft({ id: null, name: '', content })}>コピーして作成</Button>
          {item && <>
            <Button type="button" variant="ghost" size="sm" disabled={busy || !!error} onClick={() => setDraft({ id: item.id, name: item.title, content, baseVersion: selectedVersion })}>編集</Button>
            {!confirmDelete && <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => setConfirmDelete(true)}>削除</Button>}
          </>}
          {error && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void choose(selected)}>読み込みを再試行</Button>}
        </div>
        {item && confirmDelete && <div className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2">
          <p className="min-w-48 flex-1">このテンプレートを削除します。追加済みのノートは変わりません。</p>
          <Button type="button" variant="outline" size="sm" disabled={busy || !!state.pendingId} onClick={() => setConfirmDelete(false)}>削除をやめる</Button>
          <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => { setBusy(true); void (state.pendingId ? library.retry() : library.deleteItems([item.id])).then(ok => { if (ok) void choose(''); else setError('削除できません。再試行してください。'); }).finally(() => setBusy(false)); }}>削除を確定</Button>
        </div>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy || !!state.pendingId} onClick={close}>閉じる</Button>
          <Button type="button" disabled={busy || !!error} onClick={() => { onInsert(content); onOpenChange(false); setOpen(false); }}>ノートに追加</Button>
        </DialogFooter>
      </div>}
    </DialogContent></Dialog></>;
}
