import { useLayoutEffect, useRef } from 'react';
import type { AnnotationDraftPatch, AnnotationHighlightSeed, DocumentAnnotationDraft } from '../edit/DocumentEditSession';
import type { Point, StickyNote, TextHighlight } from '../../../runtime/edits/contracts';
import { AnnotationForm } from '../AnnotationForm';
import { Button } from '../../../components/ui/button';

export type EditableCanonicalAnnotation = StickyNote | TextHighlight;

export type CanonicalAnnotationMode = 'ink' | 'sticky-place' | 'annotation-select' | 'annotation-move';
/** Page-owned operations; the private editing token never crosses this facade. */
export type CanonicalAnnotationFacade = {
  mode: CanonicalAnnotationMode; draft: DocumentAnnotationDraft | null; available: boolean; cancelAllowed: boolean; busy: boolean;
  setMode(mode: CanonicalAnnotationMode): boolean;
  edit(annotation: EditableCanonicalAnnotation): boolean;
  canSelectText(): boolean;
  canCreateHighlight(): boolean;
  createHighlight(seed: AnnotationHighlightSeed): boolean;
  change(draftId: string, patch: AnnotationDraftPatch): boolean;
  commit(draftId: string): void; cancel(draftId: string): boolean;
  beginGesture(): string | null; endGesture(id: string, point: Point | null): boolean;
  canReposition(): boolean;
};

const COLOR_NAMES: Record<string, string> = {
  '#facc15': '黄', '#f59e0b': '橙', '#f87171': '赤', '#60a5fa': '青', '#a78bfa': '紫', '#34d399': '緑',
  // Colours carried over from migrated annotations.
  '#4ade80': '黄緑', '#f472b6': '桃', '#c084fc': '薄紫',
};

export function CanonicalAnnotationEditor({ annotation, description }: { annotation: CanonicalAnnotationFacade; description: string }) {
  const draft = annotation.draft;
  const panel = useRef<HTMLElement>(null);
  const note = draft?.annotation, noteId = note?.id;
  // The panel always sits over the top edge of the document. When it would cover the note being edited,
  // the page's scroll container moves just far enough to show the note right under the panel.
  useLayoutEffect(() => {
    const element = panel.current, parent = element?.offsetParent;
    if (!element || !parent || !noteId) return;
    const id = CSS.escape(noteId), target = parent.querySelector(`[data-sticky-id="${id}"],[data-highlight-id="${id}"]`);
    const box = target?.getBoundingClientRect();
    if (!target || !box || !box.height && !box.width) return;
    let scroller: Element | null = target.parentElement;
    while (scroller && scroller !== parent && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
    if (!scroller || scroller === parent) return;
    const wanted = element.getBoundingClientRect().bottom + 8;
    if (box.top < wanted) scroller.scrollTop -= wanted - box.top;
  }, [noteId, annotation.mode]);
  if (!draft) return null;
  const value = draft.annotation, id = draft.draftId;
  const colors = [...new Set(['#facc15', '#f59e0b', '#f87171', '#60a5fa', '#a78bfa', '#34d399', ...(value.color ? [value.color] : [])])];
  const locked = !annotation.available || annotation.busy;
  const swatch = (color: string | null, name: string) => <button key={name} type="button" role="radio" aria-checked={(value.color ?? null) === color}
    aria-label={name} title={name} disabled={locked} onClick={() => annotation.change(id, { color })}
    className={`size-7 shrink-0 rounded-full border border-foreground/15 text-xs touch:size-9 ${(value.color ?? null) === color ? 'ring-2 ring-foreground/70 ring-offset-2 ring-offset-popover' : ''}`}
    style={color ? { backgroundColor: color } : undefined}>{color ? null : '無'}</button>;
  return <section ref={panel} role="region" aria-label="注釈を編集" data-annotation-editor=""
    className="absolute inset-x-2 top-2 z-30 mx-auto max-h-[60%] max-w-3xl space-y-2 overflow-y-auto rounded-xl bg-popover px-4 py-3 shadow-float">
    {/* Floats over the top of the document (the frame supplies the positioned parent), so the page never shifts.
        Delete and move stay in the first row: this area scrolls, and anything below the memo can be out of sight. */}
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <h3 className="text-sm font-semibold">{value.kind === 'highlight' ? draft.original ? '本文ハイライトを編集' : '本文ハイライトを作成' : draft.original ? '付箋を編集' : '付箋を貼る'}</h3>
      <p className="mr-auto text-xs text-muted-foreground">{description}</p>
      <Button type="button" variant="ghost" size="xs" aria-pressed={annotation.mode === 'annotation-move'} disabled={locked || draft.deleted}
        onClick={() => annotation.setMode(annotation.mode === 'annotation-move' ? 'annotation-select' : 'annotation-move')}>{value.kind === 'highlight' ? 'コメント位置を変更' : '注釈の位置を変更'}</Button>
      {draft.original && <Button type="button" variant="ghost" size="xs" className="text-destructive" disabled={locked || draft.deleted}
        onClick={() => annotation.change(id, { deleted: true })}>この注釈を削除</Button>}
    </div>
    {draft.deleted && <p role="status" className="text-xs text-destructive">この注釈を削除します。「確定」で保存し、「キャンセル」で元の内容を残します。</p>}
    {annotation.mode === 'annotation-move' && <p role="status" className="text-xs">ページ上で{value.kind === 'highlight' ? 'コメント' : '付箋'}の新しい位置を選んでください。</p>}
    <AnnotationForm quote={value.quote ?? ''} label={value.kind === 'highlight' ? '本文ハイライトのコメント' : '付箋のメモ'} value={value.text} busy={annotation.busy} disabled={!annotation.available}
      cancelEnabled={annotation.cancelAllowed}
      onChange={text => annotation.change(id, { text })} onSave={() => annotation.commit(id)} onCancel={() => { annotation.cancel(id); }}
      controls={<>
        <div role="radiogroup" aria-label="注釈の色" className="flex flex-wrap items-center gap-2">
          {value.kind === 'sticky' && swatch(null, '色なし')}{colors.map(color => swatch(color, COLOR_NAMES[color] ?? 'その他の色'))}
        </div>
        <label className="ml-auto inline-flex items-center gap-1">分類 <input aria-label="注釈の分類" maxLength={40} value={value.metadata.label} disabled={locked}
          placeholder="任意" className="h-8 w-32 rounded-md border border-input bg-card px-2"
          onChange={event => annotation.change(id, { label: event.target.value })} /></label>
      </>} />
  </section>;
}
