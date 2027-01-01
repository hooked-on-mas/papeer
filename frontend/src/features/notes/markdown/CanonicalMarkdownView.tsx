import { useEffect, useRef, useState } from 'react';
import { Columns2, ImagePlus, Redo2, Square, Undo2, X } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { NativeSelect } from '../../../components/ui/native-select';
import { ReaderWorkspace } from '../../reader/ReaderWorkspace';
import { MarkdownEditorPanel } from './MarkdownEditorPanel';
import type { MarkdownLibraryView } from './MarkdownLibraryConnection';
import { CanonicalMarkdownPreview } from './CanonicalMarkdownPreview';
import { MarkdownTemplates } from './MarkdownTemplates';
import { MarkdownConflictPanel } from './MarkdownConflictPanel';
import { useFocusFileChooser } from '../../workspace/useFocusFileChooser';
import { DocumentHeader, ToolbarSlot, ToolbarSlotProvider } from '../../workspace/WorkspaceHeaderSlot';


function Preview({ content, view }: { content: string; view: MarkdownLibraryView }) {
  return <CanonicalMarkdownPreview content={content} imageResources={view.state.imageResources} resources={view.resources} />;
}

/** Words beside a toolbar icon, while there is room for them. */
const TOOL_LABEL = 'hidden @min-[44rem]/note:inline';
const SIDE_BY_SIDE_MIN_WIDTH = 700; // index.css hides the preview at or below this workspace width.

/** True while the observed element is too narrow to show preview and editor side by side. */
function useTooNarrowForSideBySide(ref: { current: HTMLElement | null }): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => setNarrow(node.getBoundingClientRect().width <= SIDE_BY_SIDE_MIN_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}

/** A summary is only read, so its toolbar appears just for what needs an answer: versions to choose from, an error. */
export const hasMarkdownToolbar = (view: MarkdownLibraryView) => !view.summary || view.heads.length > 1 || view.conflict.canDiscardRejected || !!view.error;

export function CanonicalMarkdownToolbar({ view }: { view: MarkdownLibraryView }) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const tooNarrow = useTooNarrowForSideBySide(toolbarRef);
  const sideBySideBlocked = view.placement === 'center' && tooNarrow;
  // The button is not `disabled` for width (a disabled Button has no pointer events, so its title never shows, and iPad has no hover);
  // tapping it explains the reason for a few seconds instead.
  const [widthHint, setWidthHint] = useState(false);
  useEffect(() => {
    if (!widthHint) return;
    const timer = setTimeout(() => setWidthHint(false), 4000);
    return () => clearTimeout(timer);
  }, [widthHint]);
  const showWidthHint = widthHint && sideBySideBlocked;
  const imagePicker = useFocusFileChooser();
  const blocked = view.loading || !view.editable || view.state.editingBlocked;
  const selected = view.state.accepted?.version ?? '';
  return <>
    {!view.summary && <div ref={toolbarRef} role="toolbar" aria-label="Markdownノートの操作" className="@container/note flex min-h-11 shrink-0 flex-wrap items-center gap-1 bg-background px-2 py-1 text-xs in-data-[workspace-focus=true]:pr-[var(--focus-exit-width,11rem)]">
      {!view.embedded && <div className="flex items-center">
        <Button type="button" variant="ghost" size="sm" disabled={blocked} aria-disabled={sideBySideBlocked || undefined}
          className={sideBySideBlocked ? 'opacity-50' : undefined} aria-label={view.placement === 'center' ? 'プレビューと並べる' : '並べて表示をやめる'}
          title={view.placement !== 'center' ? undefined : sideBySideBlocked ? '画面が狭いため並べられません（左右のパネルを閉じると並べられます）' : '左にプレビュー、右に編集欄を並べます'}
          onClick={() => {
            if (sideBySideBlocked) { setWidthHint(true); return; }
            void view.moveEditor(view.placement === 'center' ? 'right' : 'center');
          }}>
          {view.placement === 'center' ? <><Columns2 /><span className={TOOL_LABEL}>プレビューと並べる</span></> : <><Square /><span className={TOOL_LABEL}>並べて表示をやめる</span></>}
        </Button>
        <span className="mx-1 h-5 w-px bg-foreground/15" />
      </div>}
      {view.canAppendImage && <>
        <input ref={imagePicker.attach} type="file" accept="image/*" aria-label="追加する画像" className="hidden"
          disabled={blocked || view.state.imagePending || view.state.imageSaving}
          onClick={imagePicker.begin} onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; imagePicker.selected(file ? view.appendImage(file) : undefined); }} />
        <Button type="button" variant="ghost" size="sm" disabled={blocked || view.state.imagePending || view.state.imageSaving}
          aria-label="画像を末尾に追加" title="画像を末尾に追加" onClick={imagePicker.open}>
          <ImagePlus /><span className={TOOL_LABEL}>画像</span>
        </Button>
      </>}
      {view.state.imagePending && <Button type="button" variant="outline" size="sm" disabled={blocked} onClick={view.cancelImage}>
        <X />画像の追加を取り消す
      </Button>}
      <ToolbarSlot className="flex min-w-0 flex-auto flex-wrap items-center gap-1" />
      <div className="ml-auto flex shrink-0 items-center">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="元に戻す" title="元に戻す" disabled={blocked || !(view.state.canUndo || view.state.dirty || view.state.saving)} onClick={view.undo}>
          <Undo2 />
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="やり直す" title="やり直す" disabled={blocked || !view.state.canRedo} onClick={view.redo}>
          <Redo2 />
        </Button>
      </div>
    </div>}
    {showWidthHint && <p role="status" className="shrink-0 border-t bg-muted px-3 py-1.5 text-xs">画面が狭いため並べられません（左右のパネルを閉じると並べられます）</p>}
    {view.heads.length > 1 && <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-warning/12 px-3 py-1.5 text-xs">
      <span>複数の端末で変更されています。確認する版を選んでください。各版の内容は保持しています。</span>
      <NativeSelect aria-label="確認する版" className="h-8 w-auto text-xs" value={selected} disabled={view.state.dirty || view.state.saving}
        onChange={event => view.checkout(event.target.value)}>
        <option value="" disabled>版を選択</option>
        {selected && !view.heads.includes(selected) && <option value={selected}>現在表示中の版</option>}
        {view.heads.map((version, index) => <option key={version} value={version}>版 {index + 1}（{version.slice(0, 8)}）</option>)}
      </NativeSelect>
    </div>}
    {(view.heads.length > 1 || view.conflict.canDiscardRejected) && <MarkdownConflictPanel port={view.conflict} />}
    {view.error && <div role="alert" className="flex shrink-0 items-center gap-2 border-t bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
      <span>{view.error}</span><Button type="button" variant="outline" size="xs" onClick={view.retry}>再試行</Button>
    </div>}
  </>;
}

function SummaryReader({ view }: { view: MarkdownLibraryView }) {
  const { state } = view;
  const notice = view.loading ? (state.content ? '' : '要約を読み込んでいます…') : view.deleted ? 'この要約は削除されています。'
    : !state.ready && view.heads.length > 1 ? '確認する版を選んでください。' : '';
  // In 集中表示 the way out floats over the top right corner, where there is no toolbar to make room for it.
  return <div className="h-full min-h-0 overflow-auto bg-card px-5 pt-3 pb-16 in-data-[workspace-focus=true]:pt-12">
    <div className="mx-auto max-w-[56rem]">
      {notice && <p role="status" className="mb-4 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">{notice}</p>}
      <Preview content={state.content} view={view} />
    </div>
  </div>;
}

/** Exactly one editable surface; the reference always renders the current draft. */
export function CanonicalMarkdownView({ view }: { view: MarkdownLibraryView }) {
  const state = view.state;
  if (view.summary) return <SummaryReader view={view} />;
  const editor = <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      {view.editable ? <MarkdownEditorPanel content={state.content} dirty={state.dirty} saving={state.saving} durable={state.durable}
        error="" showStatus={false} statePort={view.session} externalVersion={state.textGeneration}
        onChange={view.editText} onBlur={() => { void view.flush(); }} onRetry={view.retry}
        renderTemplates={(content, insert) => <MarkdownTemplates binding={view.binding} currentContent={content} onInsert={insert} onOpenChange={view.setTemplateOpen} />}
        renderPreview={content => <Preview content={content} view={view} />} />
        : <div className="min-h-0 flex-1 overflow-auto p-4">
          <p role="status" className="mx-auto mb-4 max-w-[46rem] rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">{view.loading ? 'ノートを読み込んでいます…'
            : view.deleted ? 'この資料は削除されています。新しい編集はできません。'
            : !state.ready && view.heads.length > 1 ? '確認する版を選んでください。'
              : view.scopeWriteHeld ? 'ライブラリの変更を確認しています。編集は一時停止しています。'
              : state.editingBlocked ? '保存データを確認してください。' : 'このノートは別の場所で開いて編集中です。'}</p>
          <Preview content={state.content} view={view} />
        </div>}
    </div>;
  if (view.embedded) return editor;
  return <ReaderWorkspace placement={view.placement} editor={editor}
    reference={<div className="h-full min-h-0 overflow-auto bg-background p-4"><Preview content={state.content} view={view} /></div>} />;
}

/** The same editor fitted into the side panel, beside the paper it belongs to. */
export function EmbeddedMarkdownView({ view }: { view: MarkdownLibraryView }) {
  return <ToolbarSlotProvider><div ref={view.rootRef} className="flex h-full min-h-0 min-w-0 flex-col">
    {!view.summary && <DocumentHeader title={null} status={<p role="status" className="shrink-0 text-xs text-muted-foreground">{view.status}</p>} />}
    {hasMarkdownToolbar(view) && <CanonicalMarkdownToolbar view={view} />}
    <div className="min-h-0 flex-1"><CanonicalMarkdownView view={view} /></div>
  </div></ToolbarSlotProvider>;
}
