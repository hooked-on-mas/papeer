import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { formulaPreview } from '../../../components/ui/FormulaPreview';
import { NativeSelect } from '../../../components/ui/native-select';
import { uniqueNoteTitle, type NoteAppendState } from './NoteAppendSession';

/** How long the "added" notice stays before it dismisses itself. */
export const NOTE_APPEND_NOTICE_MS = 8000;

export type NoteAppendActions = {
  state: NoteAppendState; canCancel: boolean;
  submit(noteId: string): void; retry(): void; cancel(): void; dismiss(): void; openTarget(): void;
  createAndSubmit?(input: { title: string }): void;
  setQuoteTex?(enabled: boolean): void;
  defaultNoteTitle?: string; suggestedNoteId?: string | null;
  /** The source paper; its only attached note is preselected. */
  sourceId?: string;
  /** Makes the next append ask for a destination again (the reader's quick append remembers the last one). */
  changeDestination?(): void;
  /** A quick append is on its way to the remembered note, so the chooser stays hidden unless it fails. */
  quiet?: boolean;
};

/** Both hosts use the same destination selection and retained request actions. */
export function NoteAppendDialog({ append }: { append: NoteAppendActions }) {
  const state = append.state;
  const [selected, setSelected] = useState('');
  const [title, setTitle] = useState<string | null>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  // While the pointer rests on the notice or focus is inside it, the countdown is paused.
  const [noticeHover, setNoticeHover] = useState(false);
  const [noticeFocus, setNoticeFocus] = useState(false);
  useEffect(() => { setSelected(''); setTitle(null); setNoticeHover(false); setNoticeFocus(false); }, [state.request?.id]);
  const attached = append.sourceId ? state.candidates.filter(note => note.ownerId === append.sourceId) : [];
  const suggested = state.candidates.some(note => note.id === append.suggestedNoteId) ? append.suggestedNoteId!
    : attached.length === 1 ? attached[0].id : '';
  const destination = state.destinationId ?? (selected || suggested);
  const hasSuggestion = !!suggested;
  // With nowhere suggested to add to (no attached note, no earlier destination), creating a note comes first and picking an existing one is secondary.
  const createFirst = !hasSuggestion && !!append.createAndSubmit && (state.phase === 'choosing' || state.phase === 'saving');
  useEffect(() => {
    if (state.phase === 'choosing' && !state.busy) (createFirst ? createButton : hasSuggestion ? addButton : picker).current?.focus();
  }, [state.request?.id, state.phase, state.busy, hasSuggestion, createFirst, append.quiet]);
  // Esc closes the dialog like "追加を取り消す".
  const chooserOpen = !!state.request && (state.phase === 'loading' || state.phase === 'choosing' || state.phase === 'saving' || state.phase === 'failed')
    && !(append.quiet && !state.error && state.phase !== 'failed');
  const cancel = useRef(append.cancel); cancel.current = append.cancel;
  const escapable = chooserOpen && !state.busy && append.canCancel;
  useEffect(() => {
    if (!escapable) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); cancel.current(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [escapable]);
  // The confirmation is a passing notice, not a step: it leaves by itself unless something needs attention.
  const noticeShown = state.phase === 'accepted' && !state.error;
  const dismiss = useRef(append.dismiss); dismiss.current = append.dismiss;
  const noticeHeld = noticeHover || noticeFocus;
  useEffect(() => {
    if (!noticeShown || noticeHeld) return;
    const timer = setTimeout(() => dismiss.current(), NOTE_APPEND_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [noticeShown, noticeHeld, state.request?.id]);
  if (!state.request) return state.error ? <div role="alert" className="flex flex-wrap items-center gap-2 border-t bg-destructive/10 p-2.5 text-xs text-destructive">
    <span>保存された追記を読み込めません。元のデータを保持しています。</span>
    <Button type="button" variant="outline" size="xs" disabled={state.busy} onClick={append.retry}>追記の復旧を再試行</Button>
  </div> : null;
  if (state.phase === 'idle' || state.phase === 'canceled') return null;
  const newTitle = title ?? uniqueNoteTitle(append.defaultNoteTitle ?? '', state.candidates.map(note => note.title));
  if (state.phase === 'accepted') {
    const name = state.candidates.find(note => note.id === state.destinationId)?.title ?? state.creation?.input.title;
    return <div role="status" onPointerEnter={() => setNoticeHover(true)} onPointerLeave={() => setNoticeHover(false)}
      onFocus={() => setNoticeFocus(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setNoticeFocus(false); }}
      className="fixed bottom-4 left-1/2 z-50 flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg bg-popover p-2.5 pl-4 text-sm shadow-float">
      <span className="min-w-0 flex-1 truncate">{name ? `『${name}』に追加しました` : 'ノートに追加しました'}</span>
      {state.error && <span role="alert" className="basis-full text-xs text-destructive">追記は保存済みですが、復旧情報を整理できませんでした。</span>}
      {state.error && <Button type="button" variant="outline" size="xs" disabled={state.busy} onClick={append.retry}>再試行</Button>}
      <Button type="button" variant="outline" size="xs" onClick={append.openTarget}>開く</Button>
      {append.changeDestination && <Button type="button" variant="outline" size="xs" onClick={append.changeDestination}>追加先を変える</Button>}
      <Button type="button" variant="ghost" size="icon-xs" aria-label="閉じる" onClick={append.dismiss}>×</Button>
    </div>;
  }
  if (append.quiet && !state.error && (state.phase === 'loading' || state.phase === 'choosing' || state.phase === 'saving')) return null;
  const pickerBlock = <label className="block space-y-1">
    {!createFirst && <span className="text-xs text-muted-foreground">追加先のノート</span>}
    <NativeSelect ref={picker} aria-label="追加先のノート" value={destination} disabled={state.busy || !!state.destinationId}
      onChange={event => setSelected(event.target.value)}>
      <option value="">ノートを選択</option>
      {state.candidates.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}
    </NativeSelect>
  </label>;
  const addBlock = <div className="flex flex-wrap gap-2">
    <Button ref={addButton} type="button" variant={createFirst ? 'outline' : 'default'} size="sm" disabled={state.busy || !destination || !!state.destinationId}
      onClick={() => append.submit(destination)}>ノートへ追加</Button>
  </div>;
  const createBlock = <div className="space-y-2">
    <label className="block space-y-1">
      <span className="text-xs text-muted-foreground">新しいノートの名前</span>
      <Input aria-label="新しいノートの名前" value={state.creation?.input.title ?? newTitle}
        disabled={state.busy || !!state.destinationId || !!state.creation} onChange={event => setTitle(event.target.value)} />
    </label>
    <Button ref={createButton} type="button" variant={createFirst ? 'default' : 'outline'} size="sm" disabled={state.busy || !!state.destinationId || !!state.creation || !newTitle.trim()}
      onClick={() => append.createAndSubmit?.({ title: newTitle })}>ノートを作成して追加</Button>
  </div>;
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-[oklch(0.2_0.03_168/0.42)] p-4">
    <div role="dialog" aria-label="引用をノートへ追加" className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-xl bg-popover p-6 text-sm shadow-float">
      <div className="text-base font-semibold">引用をノートへ追加</div>
      <p className="text-muted-foreground">{state.request.input.kind === 'annotations' ? `一覧の注釈 ${state.request.input.result.rows.length}件と出典を追加します。`
        : state.request.input.kind === 'quote' ? '選択した文章を引用として追加します。' : '選択範囲の画像と出典を追加します。'}</p>
      {state.request.input.kind === 'quote' && <>
        {state.request.input.math && append.setQuoteTex && <label className="flex min-h-10 cursor-pointer items-center gap-2">
          <input type="checkbox" className="size-4 accent-primary" checked={state.request.input.useTex !== false}
            disabled={state.busy || state.phase !== 'choosing' || !!state.destinationId || !!state.creation}
            onChange={event => append.setQuoteTex?.(event.target.checked)} />
          数式をTeX形式で追加
        </label>}
        <blockquote className="max-h-36 overflow-auto border-l-2 border-mark/60 py-1 pl-3 font-paper text-sm leading-loose break-words">
          {state.request.input.useTex !== false && state.request.input.math
            ? formulaPreview(state.request.input.math.parts).content : state.request.input.text}
        </blockquote>
      </>}
      {createFirst ? <>
        {createBlock}
        {state.candidates.length > 0 && <div className="space-y-2 border-t pt-3">
          <div className="text-xs text-muted-foreground">既存のノートに追加</div>
          {pickerBlock}
          {addBlock}
        </div>}
      </> : <>
        {pickerBlock}
        {!state.busy && !state.candidates.length && <p className="text-xs text-muted-foreground">追加先のMarkdownノートがありません。{append.createAndSubmit && '下で新しく作れます。'}</p>}
        {addBlock}
        {append.createAndSubmit && <div className="space-y-2 border-t pt-3">{createBlock}</div>}
      </>}
      {state.creation && <p className="text-xs text-muted-foreground">作成の再試行では同じノートを使います。追加を取り消しても、作成済みのノートは残ります。</p>}
      {state.busy && <p role="status" className="text-xs text-muted-foreground">追加しています…</p>}
      {state.phase === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <span>追加できませんでした。内容を保持しています。</span>
        <Button type="button" variant="outline" size="xs" disabled={state.busy} onClick={append.retry}>再試行</Button>
      </div>}
      <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
        <Button type="button" variant="outline" size="sm" disabled={!append.canCancel} onClick={append.cancel}>追加を取り消す</Button>
        {state.destinationId && <Button type="button" variant="outline" size="sm" disabled={state.busy}
          onClick={append.openTarget}>追加先を開く</Button>}
      </div>
    </div>
  </div>;
}
