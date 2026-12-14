import { useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { isImeKey } from '../../lib/imeKeys';

/** The part of a name that is worth replacing: everything before a trailing ".pdf". */
function selectionEnd(title: string): number {
  const end = /\.pdf$/i.test(title) ? title.length - 4 : title.length;
  return end > 0 ? end : title.length;
}

/** The title of the open document. Clicking it (mouse or pen) or its pencil button renames it in place; a touch tap on the text does not. */
export function EditableDocumentTitle({ title, onRename }: { title: string; onRename(title: string): Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const pointerType = useRef('');
  const pencil = useRef<HTMLButtonElement>(null);
  if (editing) return <TitleEditor title={title} onRename={onRename} onDone={restoreFocus => {
    setEditing(false);
    if (restoreFocus) queueMicrotask(() => pencil.current?.focus());
  }} />;
  return <div className="group/title flex min-w-0 flex-1 items-center gap-1">
    <h1 className="min-w-0 cursor-text truncate text-sm font-medium text-foreground" title={title}
      onPointerDown={event => { pointerType.current = event.pointerType; }}
      onClick={() => { if (pointerType.current !== 'touch') setEditing(true); pointerType.current = ''; }}>{title}</h1>
    <Button ref={pencil} type="button" variant="ghost" size="icon-xs" aria-label="名前を変更" title="名前を変更"
      className="text-muted-foreground opacity-60 hover:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/title:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100"
      onClick={() => setEditing(true)}>
      <Pencil className="size-3.5" />
    </Button>
  </div>;
}

function TitleEditor({ title, onRename, onDone }: { title: string; onRename(title: string): Promise<boolean>; onDone(restoreFocus: boolean): void }) {
  const [draft, setDraft] = useState(title);
  const [pending, setPending] = useState(false), [failed, setFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Set once the edit has ended or a save is running; later blur/Enter events must not act again.
  const closed = useRef(false), saving = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus(); field.setSelectionRange(0, selectionEnd(title));
  // Selection applies to the name as it was when editing began.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { if (!pending && failed) input.current?.focus(); }, [pending, failed]);
  const finish = (restoreFocus: boolean) => { closed.current = true; onDone(restoreFocus); };
  const save = async (restoreFocus: boolean) => {
    if (closed.current || saving.current) return;
    const next = draft.trim();
    if (!next || next === title) { finish(restoreFocus); return; }
    saving.current = true; setPending(true); setFailed(false);
    let ok = false;
    try { ok = await onRename(next); } catch { ok = false; }
    saving.current = false;
    if (!mounted.current || closed.current) return;
    if (ok) { finish(restoreFocus); return; }
    setPending(false); setFailed(true);
  };
  return <div className="flex min-w-0 flex-1 items-center gap-2">
    <input ref={input} type="text" aria-label="資料の名前" value={draft} disabled={pending} maxLength={300}
      className="h-6 min-w-0 flex-1 rounded border border-input bg-background px-1.5 text-sm font-medium text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
      onChange={event => { setDraft(event.target.value); }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !isImeKey(event.nativeEvent)) { event.preventDefault(); event.stopPropagation(); if (!saving.current) finish(true); return; }
        if (event.key === 'Enter' && !isImeKey(event.nativeEvent)) { event.preventDefault(); void save(true); }
      }}
      onBlur={() => { if (!failed) void save(false); }} />
    {failed && <span role="alert" className="shrink-0 text-xs text-destructive">名前を変更できませんでした。</span>}
  </div>;
}
