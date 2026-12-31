import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDown, Circle, ClipboardPaste, Copy, CopyPlus, Eraser, EyeOff, GalleryVertical, Highlighter, Lasso, Lock, Minus, MoreHorizontal, MoveUpRight, PenLine,
  Pointer, RotateCw, Scan, Scissors, Settings2, Square, SquareDashed, StickyNote, Trash2, Type, ZoomIn, ZoomOut, type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { NativeSelect } from '../../components/ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { DocumentPdfImportControls } from './pdf/import/DocumentPdfImportControls';
import type { DocumentLibraryView } from './DocumentLibraryConnection';
import { PageNavigatorView } from './PageNavigatorView';
import { WritingHistoryButtons } from './WritingToolbar';
import { SHAPE_KINDS, type InkTool } from '../ink/inkGeometry';
import { CanonicalNotebookControls } from '../notebooks/CanonicalNotebookControls';
import { NoteAppendDialog } from '../notes/append/NoteAppendDialog';
import { CanonicalPdfSearch } from './pdf/CanonicalPdfSearch';
import { CaptureDestinationSelect, DocumentOutputControls } from './output/DocumentOutputControls';
import { TranslationPdfImportControls } from './translation/TranslationPdfImportControls';
import { DocumentConflictPanel } from './edit/DocumentConflictPanel';

const INK_COLORS = [['#dc2626', '赤'], ['#2563eb', '青'], ['#16a34a', '緑'], ['#18181b', '黒'], ['#facc15', '黄']] as const;

const WIDTH_LABELS: Record<number, string> = {
  0.0015: '極細',
  0.003: '細',
  0.006: '中',
  0.015: '太',
  0.025: '極太',
  0.04: '特太',
};

const SHAPES: readonly (readonly [InkTool, string, LucideIcon])[] = [
  ['line', '直線', Minus], ['arrow', '矢印', MoveUpRight], ['rectangle', '四角', Square], ['ellipse', '丸', Circle],
];
const RANGES: readonly (readonly [InkTool, string, LucideIcon])[] = [['region', '範囲選択', SquareDashed], ['lasso', 'なげなわ', Lasso]];

const TOOL = 'inline-flex size-9 min-w-9 w-auto shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs whitespace-nowrap text-foreground/75 transition-colors hover:bg-foreground/8 hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-expanded:bg-foreground/8 touch:h-10 touch:min-w-10 [&_svg]:size-[1.125rem] [&_svg]:shrink-0';
/** The tool in hand: a white key on the tinted bar, its icon in the ink of corrections. */
const TOOL_ON = 'bg-card font-semibold text-mark shadow-[inset_0_0_0_1px_var(--mark)] hover:bg-card hover:text-mark';
const DIVIDER = 'mx-1.5 h-5 w-px shrink-0 bg-foreground/15';
/**
 * The writing bar is one row at any width: the settings stand in it where they fit beside the tools, and
 * wait behind one button where they do not. Each pair of widths is with a mouse, then with fingers.
 */
const FITS = {
  settings: { bar: 'hidden @min-[42rem]/ink:inline-flex touch:@max-[48rem]/ink:hidden', button: 'inline-flex @min-[42rem]/ink:hidden touch:@max-[48rem]/ink:inline-flex' },
  beside: { bar: 'hidden @min-[58rem]/ink:inline-flex touch:@max-[66rem]/ink:hidden', button: 'inline-flex @min-[58rem]/ink:hidden touch:@max-[66rem]/ink:inline-flex' },
  eraser: { bar: 'hidden @min-[53rem]/ink:inline-flex touch:@max-[56rem]/ink:hidden', button: 'inline-flex @min-[53rem]/ink:hidden touch:@max-[56rem]/ink:inline-flex' },
} as const;

/** `aiControls`: the host's translation and summary entry (PC only), placed beside the display switch. */
export function DocumentWritingToolbar({ view, aiControls }: { view: DocumentLibraryView; aiControls?: ReactNode }) {
  const lifecycleBusy = view.loading || view.state.inputActive || !view.editable;
  const busy = lifecycleBusy || view.editor.locked || !view.editor.visible;
  const selected = view.editor.selected.length > 0;
  const run = (command: () => void) => { view.editor.beforeCommand.current?.(); command(); };
  // Selecting text and clipping an image are both reading actions.
  const capturing = view.editor.tool === 'capture';
  // Editing a note tapped while reading borrows the annotation mode too, but must not open the bar (that would push the page down).
  const lastWritingTool = useRef<InkTool>(view.editor.lastPen);
  if (view.editor.tool !== 'select' && !capturing) lastWritingTool.current = view.editor.tool;
  // Sticky notes and note selection borrow the select tool; finishing them goes back to the pen in use, not to reading.
  // Only modes started from this toolbar return; a tap on a note while reading stays reading.
  const returnToPen = useRef(false), entering = useRef(false);
  const writingBarOpen = !capturing && (view.editor.tool !== 'select' || view.annotation.mode !== 'ink' && returnToPen.current);
  const beginAnnotationMode = (mode: 'sticky-place' | 'annotation-select' | 'ink') => {
    returnToPen.current = mode !== 'ink' || returnToPen.current;
    entering.current = view.annotation.setMode(mode) && mode !== 'ink';
  };
  useEffect(() => {
    if (view.annotation.mode !== 'ink') { entering.current = false; return; }
    // Still the render before a mode chosen just now: the pen must not take its place.
    if (!returnToPen.current || entering.current || busy) return;
    returnToPen.current = false;
    if (view.editor.tool === 'select') run(() => view.editor.setTool(lastWritingTool.current));
    // Waits for the note to be entered and saved (busy) before the pen comes back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.annotation.mode, busy]);
  const toggleWritingBar = () => {
    if (writingBarOpen) {
      returnToPen.current = false;
      run(() => view.editor.setTool('select'));
      if (view.annotation.mode !== 'ink') view.annotation.setMode('ink');
    } else if (!busy) {
      run(() => view.editor.setTool(lastWritingTool.current));
    }
  };
  const [outputOpen, setOutputOpen] = useState(false);
  const notebookPdfTrigger = useRef<(() => void) | null>(null);
  const translationPdfTrigger = useRef<(() => void) | null>(null);

  const navDisabled = view.loading || view.state.inputActive;
  const currentColor = view.editor.selected[0]?.color ?? view.editor.color;
  const currentWidth = view.editor.selected[0]?.width ?? view.editor.width;
  const isDrawingOrText = ['pen', 'highlighter', 'line', 'arrow', 'rectangle', 'ellipse', 'text'].includes(view.editor.tool);
  const inkTool = (tool: InkTool) => view.annotation.mode === 'ink' && view.editor.tool === tool;
  const shape = SHAPES.find(([kind]) => kind === view.editor.tool) ?? SHAPES.find(([kind]) => kind === view.editor.lastShape) ?? SHAPES[2];
  const range = RANGES.find(([kind]) => kind === view.editor.tool) ?? RANGES.find(([kind]) => kind === view.editor.lastRange) ?? RANGES[0];
  const shapeActive = view.annotation.mode === 'ink' && SHAPE_KINDS.includes(view.editor.tool);
  const annotationSelecting = view.annotation.mode === 'annotation-select' || view.annotation.mode === 'annotation-move';
  const rangeActive = annotationSelecting || view.annotation.mode === 'ink' && RANGES.some(([kind]) => kind === view.editor.tool);
  const showStyleRow = writingBarOpen && (isDrawingOrText || selected);
  const showEraserRow = writingBarOpen && view.editor.tool === 'eraser';
  const showSelectionRow = writingBarOpen && (selected || view.editor.hasClipboard);
  /** Modes without settings of their own say what to do next in their place. */
  const writingHint = view.annotation.mode === 'sticky-place' ? '付箋を置く場所を押してください'
    : annotationSelecting ? '付箋やハイライトを押して選びます'
      : rangeActive && !showSelectionRow ? '選びたい書き込みを囲んでください' : '';
  const placementDisabled = view.loading || !['idle', 'saving'].includes(view.state.phase)
    || Object.values(view.state.surfaces).some(surface => surface.textDraft)
    || (view.state.inputActive && !view.annotation.canReposition());
  // The tools stay first, so they do not move when the settings after them change.
  const toolButton = (tool: InkTool, label: string, Icon: LucideIcon) => (
    <button key={tool} type="button" aria-pressed={inkTool(tool)} aria-label={label} title={tool === 'eraser' && inkTool(tool) ? 'もう一度押すと直前のペンに戻ります' : label} disabled={busy}
      className={cn(TOOL, inkTool(tool) && TOOL_ON)}
      onClick={() => run(() => view.editor.setTool(tool === 'eraser' && inkTool(tool) ? view.editor.lastPen : tool))}>
      <Icon /><span className="hidden @min-[92rem]/ink:inline">{label}</span>
    </button>
  );
  /** One button for a family of tools: it shows the one last used, and its menu picks another. */
  const toolMenu = (name: string, active: boolean, [, label, Icon]: readonly [InkTool, string, LucideIcon],
    choices: readonly (readonly [InkTool, string, LucideIcon])[], extra?: ReactNode) => (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={busy} aria-label={name} title={`${name}（${label}）`} aria-pressed={active}
        className={cn(TOOL, 'gap-0.5 pr-1.5', active && TOOL_ON)}>
        <Icon /><span className="hidden pl-1 @min-[92rem]/ink:inline">{name}</span><ChevronDown className="size-3! opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-max min-w-36">
        {choices.map(([kind, choice, ChoiceIcon]) => (
          <DropdownMenuItem key={kind} className={view.editor.tool === kind ? 'font-semibold' : undefined}
            onClick={() => run(() => view.editor.setTool(kind))}>
            <ChoiceIcon />{choice}
          </DropdownMenuItem>
        ))}
        {extra}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const command = (label: string, Icon: LucideIcon, action: () => void, danger = false) => (
    <button type="button" aria-label={label} title={label} disabled={busy} className={cn(TOOL, danger && 'text-destructive hover:text-destructive')}
      onClick={() => run(action)}><Icon /></button>
  );
  const palette = [...new Set([...(view.editor.preferences.quickColors ?? []), ...INK_COLORS.map(([hex]) => hex)])];
  const swatches = (values: string[]) => values.map(hex => {
      const name = INK_COLORS.find(([code]) => code === hex)?.[1] ?? hex;
      const chosen = currentColor.toLowerCase() === hex;
      return <button key={hex} type="button" disabled={busy} aria-label={`色: ${name}`} title={name} aria-pressed={chosen}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full disabled:opacity-45 touch:h-10 touch:w-9"
        onClick={() => run(() => view.editor.style({ color: hex }))}>
        <span style={{ backgroundColor: hex }} className={cn('size-5 rounded-full ring-offset-background', chosen ? 'ring-2 ring-foreground/70 ring-offset-2' : 'ring-1 ring-foreground/15')} />
      </button>;
    });
  const colors = <>
    {swatches(palette.slice(0, 5))}
    <label className="relative mx-0.5 inline-flex size-8 shrink-0 items-center justify-center touch:h-10 touch:w-9" title="ほかの色">
      <span aria-hidden className="size-5 rounded-full bg-[conic-gradient(#ef4444,#eab308,#22c55e,#06b6d4,#6366f1,#ec4899,#ef4444)] p-1">
        <span className="block size-full rounded-full border border-white" style={{ backgroundColor: currentColor }} />
      </span>
      <input type="color" aria-label="書き込みの色" title="ほかの色" disabled={busy}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
        value={currentColor}
        onChange={event => {
          // WebKit can defer the native change until the first stroke takes focus.
          if (selected || event.nativeEvent.type === 'input')
            run(() => view.editor.style({ color: event.target.value }, selected ? undefined : 'preview'));
        }}
        ref={input => {
          // Record only the final shade. A selected stroke keeps its live edits above.
          if (!input || selected) return;
          const commit = () => run(() => view.editor.style({ color: input.value }));
          input.addEventListener('change', commit);
          return () => input.removeEventListener('change', commit);
        }} />
    </label>
  </>;
  const widths = (
    <NativeSelect aria-label="線の太さ" title="線の太さ" className="h-8 w-auto shrink-0 pr-6 pl-2 text-xs touch:h-10" disabled={busy} value={currentWidth}
      onChange={event => run(() => view.editor.style({ width: Number(event.target.value) }))}>
      {[.0015, .003, .006, .015, .025, .04].map(value => <option key={value} value={value}>{WIDTH_LABELS[value] ?? value * 1000}</option>)}
      {![.0015, .003, .006, .015, .025, .04].includes(currentWidth) && <option value={currentWidth}>現在の太さ</option>}
    </NativeSelect>
  );
  const addFavorite = () => view.editor.preferences.change({ presets: [...view.editor.preferences.presets, { color: currentColor, width: currentWidth }] });
  const favoritesFull = view.editor.preferences.presets.length >= 12;
  const favorite = (preset: { color: string; width: number }, index: number) => <>
    <span className="size-3.5 shrink-0 rounded-full border" style={{ backgroundColor: preset.color }} />
    お気に入り {index + 1}（{WIDTH_LABELS[preset.width] ?? preset.width * 1000}）
  </>;
  const ROW = 'flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm touch:min-h-11';
  const eraserSettings = (className: string) => <>
    <label className={className} title="ひと筆消したら直前のペンに戻ります"><input type="checkbox" className="size-4" disabled={busy}
      checked={!!view.editor.preferences.returnAfterErase} onChange={view.editor.preferences.toggleEraseReturn} />1回で戻る</label>
    <label className={className}>大きさ
      <NativeSelect aria-label="消しゴムの大きさ" className="h-8 w-16 text-xs touch:h-10" disabled={busy} value={view.editor.preferences.eraserRadius}
        onChange={event => view.editor.preferences.change({ eraserRadius: Number(event.target.value) })}>
        <option value={5}>小</option><option value={10}>中</option><option value={20}>大</option>
      </NativeSelect>
    </label>
    <label className={className}><input type="checkbox" className="size-4" disabled={busy} checked={view.editor.preferences.partial}
      onChange={event => view.editor.preferences.change({ partial: event.target.checked })} />部分消しゴム</label>
    <label className={className}><input type="checkbox" className="size-4" disabled={busy} checked={view.editor.preferences.highlightOnly}
      onChange={event => view.editor.preferences.change({ highlightOnly: event.target.checked })} />蛍光ペンの線だけ消す</label>
  </>;
  const zooms: [number, string][] = [[0, 'ページ全体'], [1, '幅に合わせる'], ...[1.25, 1.5, 2, 2.5, 3, 4].map((zoom): [number, string] => [zoom, `${zoom * 100}%`])];
  if (!zooms.some(([zoom]) => zoom === view.zoom)) zooms.push([view.zoom, `${Math.round(view.zoom * 100)}%`]);
  const styleFit = showSelectionRow ? FITS.beside : FITS.settings;
  return <>
    <div className="group/bar @container/ink flex w-full flex-col bg-background" role="toolbar" data-writing={writingBarOpen || undefined}
      aria-label={view.kind === 'notebook' ? 'ノートの操作' : 'PDFの操作'}
      data-ink-toolbar-slot=""
      onPointerDownCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest('[data-reference-command]')) view.editor.activate(event);
      }}
      onFocusCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest('[data-reference-command]')) view.editor.activate(event);
      }}>
      {/* 1段目: 読むための操作 */}
      <div className="flex min-h-11 w-full items-center gap-1 px-2 text-xs touch:min-h-12 in-data-[workspace-focus=true]:pr-[var(--focus-exit-width,11rem)]">
        {/* A paper's few controls take a second row on a phone, so that 原文・訳文・左右 and the search are never out of sight. */}
        <div className={cn('flex min-w-0 flex-1 items-center gap-1 py-1', view.kind === 'pdf' ? 'flex-wrap' : 'tool-strip @min-[30rem]/ink:flex-wrap')}>
          <PageNavigatorView paperId={view.documentId} currentPage={view.pageIndex + 1} count={view.pageCount} compact
            atStart={!view.canPrevious} atEnd={!view.canNext} disabled={navDisabled}
            onMove={amount => { if (amount === -1 || amount === 1) view.move(amount); }} onJump={view.jump} />
          <NativeSelect aria-label="倍率" title="表示の倍率" className={cn('h-8 w-auto shrink-0 border-transparent bg-transparent pl-2 text-xs hover:border-transparent hover:bg-foreground/7 touch:h-10', view.kind === 'pdf' && '@max-[30rem]/ink:order-1',
            // Where it would break the row in two it is left to the menu, the wheel and pinching; undo and redo need room too.
            '@min-[30rem]/ink:@max-[38rem]/ink:hidden', writingBarOpen && '@min-[30rem]/ink:@max-[42rem]/ink:hidden touch:@max-[42rem]/ink:hidden')}
            disabled={view.state.inputActive} value={view.zoom}
            onChange={event => view.changeZoom(Number(event.target.value), true)}>
            {zooms.map(([zoom, label]) => <option key={zoom} value={zoom}>{label}</option>)}
          </NativeSelect>
          {view.continuous && <button type="button" aria-label="縦に続けて表示" aria-pressed={view.continuous.on && view.continuous.possible} disabled={navDisabled || !view.continuous.possible}
            title={!view.continuous.possible ? 'この表示では1ページずつ表示します' : view.continuous.on ? '縦に続けて表示しています（押すと1ページずつ）' : 'ページを縦に続けて表示'}
            className={cn(TOOL, 'hidden', writingBarOpen ? '@min-[50rem]/ink:inline-flex' : '@min-[44rem]/ink:inline-flex', view.continuous.on && view.continuous.possible && 'bg-accent text-primary')}
            onClick={() => view.continuous?.change(!view.continuous.on)}><GalleryVertical /></button>}
          <span className={cn(DIVIDER, 'hidden', writingBarOpen ? '@min-[50rem]/ink:block' : '@min-[44rem]/ink:block')} />

          {view.kind === 'notebook' && <CanonicalNotebookControls view={view} onImportPdf={() => notebookPdfTrigger.current?.()} />}

          {view.kind === 'pdf' && <>
            <div className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5" role="group" aria-label="表示切替">
              {([['original', '原文'], ['translated', '訳文'], ['split', '左右']] as const).map(([mode, label]) => (
                <button key={mode} type="button" aria-pressed={view.display === mode} disabled={navDisabled}
                  title={mode === 'split' ? '原文と訳文を左右に並べる' : `${label}を表示`}
                  className={cn('h-7 rounded-md px-2 text-xs transition-colors disabled:opacity-45 touch:h-9 @min-[30rem]/ink:px-2.5 @min-[44rem]/ink:px-3',
                    view.display === mode ? 'bg-card font-semibold text-primary shadow-[0_1px_2px_oklch(0.2_0.03_168/0.16)]' : 'text-muted-foreground hover:text-foreground')}
                  onClick={() => view.changeDisplay(mode)}>{label}</button>
              ))}
            </div>
            <CanonicalPdfSearch {...view.pdfSearch} />
            {aiControls}
          </>}

          {/* What is switched off or held must be seen: first on a phone, where the end of the bar is out of sight. */}
          <div className="ml-auto flex shrink-0 items-center gap-1 pl-2 empty:hidden @max-[30rem]/ink:order-first @max-[30rem]/ink:ml-0 @max-[30rem]/ink:pl-0">
            {view.editor.locked && (
              <Button type="button" variant="outline" size="xs" disabled={lifecycleBusy}
                onClick={() => { view.editor.setTool('select'); view.editor.setLocked(false); }}>
                <Lock />ロック中（解除）
              </Button>
            )}
            {!view.editor.visible && (
              <Button type="button" variant="outline" size="xs" disabled={lifecycleBusy}
                onClick={() => { view.editor.setTool('select'); view.editor.setVisible(true); }}>
                <EyeOff />書き込み非表示中（表示する）
              </Button>
            )}
            {view.referenceControls.pinned && (
              <span className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-2 text-xs">
                <span>固定表示中：{view.referenceControls.label}</span>
                <button data-reference-command type="button" className="underline underline-offset-2 hover:text-primary" onClick={view.referenceControls.clear}>固定表示を解除</button>
              </span>
            )}
            {view.kind === 'pdf' && view.filterPending && (
              <Button type="button" variant="outline" size="xs" disabled={navDisabled} onClick={() => view.retryFilter()}>
                更新された対象 {view.filterCandidateCount}件へ移動
              </Button>
            )}
          </div>
        </div>

        {view.noteAppend && (
          <button type="button" disabled={!view.noteAppend.canBegin || view.output.busy} aria-pressed={capturing}
            aria-label="範囲を画像にする" title={capturing ? '切り抜きをやめる' : '範囲を画像にする'}
            className={cn(TOOL, capturing && TOOL_ON)}
            onClick={view.noteAppend.startCapture}>
            <Scan /><span className="hidden @min-[64rem]/ink:inline">切り抜き</span>
          </button>
        )}
        {writingBarOpen && <div className="flex shrink-0 items-center text-xs">
          <WritingHistoryButtons canUndo={!view.loading && view.state.canUndo && !view.state.inputActive}
            canRedo={!view.loading && view.state.canRedo && !view.state.inputActive}
            onUndo={view.undo} onRedo={view.redo} className={TOOL} />
        </div>}
        <Button type="button" variant={writingBarOpen ? 'mark' : 'outline'} size="sm"
          aria-pressed={writingBarOpen} aria-label="書き込みツール" disabled={!writingBarOpen && busy}
          title={writingBarOpen ? '書き込みを終えて読む（文章を選べます）' : '書き込む（ペン・図形・付箋など）'}
          onClick={toggleWritingBar}>
          <PenLine className={writingBarOpen ? undefined : 'text-mark'} /><span className={cn('hidden', writingBarOpen ? '@min-[58rem]/ink:inline' : '@min-[44rem]/ink:inline')}>{writingBarOpen ? '書き込みを終える' : '書き込む'}</span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="リーダーのその他" title="表示・配置・書き出し" className={TOOL}>
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-52">
            <DropdownMenuItem disabled={lifecycleBusy} onClick={() => { view.editor.setTool('select'); view.editor.setLocked(!view.editor.locked); }}>
              {view.editor.locked ? '書き込みのロックを解除' : '書き込みをロック（誤操作防止）'}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={lifecycleBusy} onClick={() => { view.editor.setTool('select'); view.editor.setVisible(!view.editor.visible); }}>
              {view.editor.visible ? '書き込みを非表示' : '書き込みを表示'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={view.state.inputActive}>倍率</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={view.zoom} onValueChange={(zoom: number) => view.changeZoom(zoom, true)}>
                  {zooms.map(([zoom, label]) => <DropdownMenuRadioItem key={zoom} value={zoom} closeOnClick>{label}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {view.continuous && <DropdownMenuCheckboxItem checked={view.continuous.on} disabled={navDisabled || !view.continuous.possible}
              onCheckedChange={checked => view.continuous?.change(!!checked)}>縦に続けて表示</DropdownMenuCheckboxItem>}
            <DropdownMenuItem disabled={placementDisabled} onClick={() => { void view.moveEditor(view.placement === 'center' ? 'right' : 'center'); }}>
              {view.placement === 'center' ? '右に並べて表示' : '中央に戻す'}
            </DropdownMenuItem>
            {view.referenceControls.pinned ? <>
              <DropdownMenuItem data-reference-command onClick={view.referenceControls.pin}>固定表示を今のページに替える</DropdownMenuItem>
              <DropdownMenuItem data-reference-command onClick={view.referenceControls.clear}>固定表示を解除</DropdownMenuItem>
            </> : (
              <DropdownMenuItem data-reference-command onClick={view.referenceControls.pin}>このページを横に固定表示</DropdownMenuItem>
            )}
            {view.kind === 'pdf' && <>
              <DropdownMenuCheckboxItem checked={view.translatedOnly} disabled={navDisabled}
                onCheckedChange={checked => view.changeTranslatedOnly(!!checked)}>訳文があるページだけ</DropdownMenuCheckboxItem>
            </>}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={view.loading || view.state.inputActive} onClick={() => setOutputOpen(true)}>書き出し・切り抜き…</DropdownMenuItem>
            {view.kind === 'pdf' && view.notebookPdfImport && (
              <DropdownMenuItem disabled={!view.notebookPdfImport.available || view.notebookPdfImport.state.phase !== 'idle'}
                onClick={() => notebookPdfTrigger.current?.()}>原文のPDFを差し替える…</DropdownMenuItem>
            )}
            {view.kind === 'pdf' && view.translationImport && (
              <DropdownMenuItem disabled={!view.translationImport.available || view.translationImport.state.phase !== 'idle'}
                onClick={() => translationPdfTrigger.current?.()}>訳文PDFを取り込む…</DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {capturing && view.noteAppend && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t bg-muted/60 px-3 py-1 text-xs">
          <span className="text-muted-foreground">範囲をドラッグして選びます</span>
          <div className="shrink-0"><CaptureDestinationSelect output={view.output} /></div>
          {view.output.destination === 'note' ? (
            <label className="inline-flex min-h-8 items-center gap-1.5 touch:min-h-10" title="付箋・本文ハイライトは含まれません。">
              <input type="checkbox" className="size-4" checked={view.noteAppend.includeInk}
                disabled={!view.noteAppend.canBegin} onChange={event => view.noteAppend?.changeIncludeInk(event.target.checked)} />手書き・図形を含める
            </label>
          ) : (
            <label className="inline-flex min-h-8 items-center gap-1.5 touch:min-h-10">
              <input type="checkbox" className="size-4" checked={view.output.includeAnnotations}
                disabled={!view.noteAppend.canBegin} onChange={event => view.output.setIncludeAnnotations(event.target.checked)} />注釈を含める
            </label>
          )}
          <Button type="button" variant="ghost" size="xs" disabled={!view.noteAppend.canBegin}
            className="ml-auto" onClick={view.noteAppend.startCapture}>切り抜きをやめる</Button>
        </div>
      )}

      {/* 2段目: 書き込み。どの幅でも1段。先に道具、残りに色・太さなど */}
      {writingBarOpen && (
        <div className="flex w-full items-center border-t bg-[color-mix(in_oklch,var(--mark)_7%,var(--background))] px-2 py-1 text-xs">
          <div className="tool-strip flex min-w-26 items-center gap-0.5">
            {toolButton('pen', 'ペン', PenLine)}
            {toolButton('highlighter', '蛍光ペン', Highlighter)}
            {toolMenu('図形', shapeActive, shape, SHAPES)}
            {toolButton('text', '文字', Type)}
            {toolButton('eraser', '消しゴム', Eraser)}
            {toolMenu('書き込みを選ぶ', rangeActive, annotationSelecting ? ['region', '付箋・ハイライト', StickyNote] : range, RANGES, <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className={annotationSelecting ? 'font-semibold' : undefined}
                onClick={() => beginAnnotationMode(annotationSelecting ? 'ink' : 'annotation-select')}>
                <StickyNote />{annotationSelecting ? '付箋・ハイライトの選択を終える' : '付箋・ハイライトを選ぶ'}
              </DropdownMenuItem>
            </>)}
            {/* The mode cannot change while the last note is still being saved. */}
            <button type="button" disabled={busy || view.annotation.busy} aria-pressed={view.annotation.mode === 'sticky-place'}
              aria-label="付箋を貼る" title="付箋を貼る"
              className={cn(TOOL, view.annotation.mode === 'sticky-place' && TOOL_ON)}
              onClick={() => beginAnnotationMode(view.annotation.mode === 'sticky-place' ? 'ink' : 'sticky-place')}>
              <StickyNote /><span className="hidden @min-[92rem]/ink:inline">付箋</span>
            </button>
          </div>
          <span className={DIVIDER} />
          <div className={cn('flex min-h-9 max-w-[65%] shrink-0 grow items-center gap-0.5 touch:min-h-10', showSelectionRow && 'tool-strip')}>
            {writingHint && <span className="min-w-0 truncate px-1 text-muted-foreground">{writingHint}</span>}
            {showSelectionRow && (
              <div className="inline-flex shrink-0 items-center gap-0.5" role="group" aria-label="選択中の書き込み操作">
                {selected && <>
                  {command('コピー', Copy, view.editor.copy)}
                  {command('切り取り', Scissors, view.editor.cut)}
                  {command('複製', CopyPlus, view.editor.duplicate)}
                  <DropdownMenu>
                    <DropdownMenuTrigger disabled={busy} aria-label="回転・拡大縮小" title="回転・拡大縮小" className={cn(TOOL, 'gap-0.5 pr-1.5')}>
                      <RotateCw /><ChevronDown className="size-3! opacity-60" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-max">
                      <DropdownMenuItem onClick={() => run(() => view.editor.transformSelected(1, Math.PI / 12))}><RotateCw />15度回転</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => run(() => view.editor.transformSelected(1.1))}><ZoomIn />書き込みを拡大</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => run(() => view.editor.transformSelected(1 / 1.1))}><ZoomOut />書き込みを縮小</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  {command('削除', Trash2, view.editor.remove, true)}
                </>}
                {view.editor.hasClipboard && command('貼り付け', ClipboardPaste, view.editor.paste)}
              </div>
            )}

            {showStyleRow && showSelectionRow && <span className={DIVIDER} />}
            {showStyleRow && (
              <div className={cn('shrink-0 items-center gap-0.5', styleFit.bar)} role="group" aria-label="書き込みの色と太さ">
                {colors}
                {widths}
                {/* On a touch screen this is the first setting needed, so it sits in the bar; with a mouse it waits in the menu. */}
                <button type="button" aria-pressed={view.editor.preferences.fingerDraw ?? false} aria-label="指で描く"
                  title={view.editor.preferences.fingerDraw ? '指でも描けます（押すとペンだけにします）' : 'ペンだけで描きます（押すと指でも描けます）'} disabled={busy}
                  className={cn(TOOL, 'hidden touch:inline-flex', view.editor.preferences.fingerDraw && TOOL_ON)}
                  onClick={() => view.editor.preferences.change({ fingerDraw: !view.editor.preferences.fingerDraw })}>
                  <Pointer /><span className="hidden @min-[72rem]/ink:inline">指で描く</span>
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger aria-label="ペンの設定" title="指で描く・お気に入りのペン" className={TOOL}><Settings2 /></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-max min-w-52">
                    <DropdownMenuCheckboxItem checked={view.editor.preferences.fingerDraw ?? false} disabled={busy} className="touch:hidden"
                      onCheckedChange={checked => view.editor.preferences.change({ fingerDraw: !!checked })}>指で描く</DropdownMenuCheckboxItem>
                    {palette.length > 5 && <div className="flex items-center px-1">{swatches(palette.slice(5))}</div>}
                    <DropdownMenuSeparator className="touch:hidden" />
                    <DropdownMenuItem disabled={busy || favoritesFull} onClick={addFavorite}>現在のペンをお気に入りに追加</DropdownMenuItem>
                    {view.editor.preferences.presets.map((preset, index) => (
                      <DropdownMenuItem key={index} disabled={busy} onClick={() => run(() => view.editor.style(preset))}>{favorite(preset, index)}</DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
            {showStyleRow && (
              <Popover>
                {!showSelectionRow && <div className="hidden @min-[34rem]/ink:@max-[42rem]/ink:flex touch:@min-[36rem]/ink:@max-[48rem]/ink:flex touch:@max-[36rem]/ink:hidden" aria-label="よく使う色">
                  {swatches(palette.slice(0, 3))}
                </div>}
                <PopoverTrigger aria-label="色と太さ" title="色・太さ・ペンの設定" className={cn(TOOL, 'gap-1 pr-1.5', styleFit.button)}>
                  <span aria-hidden className="size-5 rounded-full ring-1 ring-foreground/20" style={{ backgroundColor: currentColor }} />
                  <ChevronDown className="size-3! opacity-60" />
                </PopoverTrigger>
                <PopoverContent aria-label="色と太さ">
                  <div className="flex max-w-64 flex-wrap items-center gap-0.5">{colors}{swatches(palette.slice(5))}</div>
                  <label className={cn(ROW, 'justify-between')}>線の太さ{widths}</label>
                  <label className={ROW}><input type="checkbox" className="size-4" disabled={busy} checked={view.editor.preferences.fingerDraw ?? false}
                    onChange={event => view.editor.preferences.change({ fingerDraw: event.target.checked })} />指で描く</label>
                  <button type="button" disabled={busy || favoritesFull} className={cn(ROW, 'hover:bg-foreground/7 disabled:opacity-45')} onClick={addFavorite}>現在のペンをお気に入りに追加</button>
                  {view.editor.preferences.presets.map((preset, index) => (
                    <button key={index} type="button" disabled={busy} className={cn(ROW, 'hover:bg-foreground/7 disabled:opacity-45')}
                      onClick={() => run(() => view.editor.style(preset))}>{favorite(preset, index)}</button>
                  ))}
                </PopoverContent>
              </Popover>
            )}
            {showEraserRow && <>
              <div className={cn('shrink-0 items-center gap-3 whitespace-nowrap', FITS.eraser.bar)} role="group" aria-label="消しゴムの設定">
                {eraserSettings('inline-flex min-h-8 items-center gap-1.5 touch:min-h-10')}
              </div>
              <Popover>
                <PopoverTrigger aria-label="消しゴムの設定" title="消しゴムの設定" className={cn(TOOL, 'gap-1 pr-1.5', FITS.eraser.button)}>
                  <Settings2 /><ChevronDown className="size-3! opacity-60" />
                </PopoverTrigger>
                <PopoverContent aria-label="消しゴムの設定">{eraserSettings(ROW)}</PopoverContent>
              </Popover>
            </>}
          </div>
        </div>
      )}
    </div>

    {view.notebookPdfImport && (
      <DocumentPdfImportControls controller={view.notebookPdfImport} notebook={view.kind === 'notebook'} openPickerRef={notebookPdfTrigger} showTrigger={false} />
    )}
    {view.kind === 'pdf' && view.translationImport && (
      <TranslationPdfImportControls controller={view.translationImport} openPickerRef={translationPdfTrigger} showTrigger={false} />
    )}
    {(view.output.busy || view.output.canDownloadCapture || view.output.error) && !outputOpen && (
      <div className="flex flex-wrap items-center gap-2 border-t bg-muted/60 px-3 py-1.5 text-xs">
        {view.output.status && <span role="status" className="text-muted-foreground">{view.output.status}</span>}
        {view.output.error && <span role="alert" className="text-destructive">{view.output.error}</span>}
        {view.output.busy && <Button type="button" variant="ghost" size="xs" disabled={!view.output.canCancel} onClick={view.output.cancel}>出力を取り消す</Button>}
        {view.output.canDownloadCapture && <Button type="button" variant="outline" size="xs" disabled={view.output.busy || view.loading || view.state.inputActive} onClick={() => { void view.output.downloadCapture(); }}>生成した画像をダウンロード</Button>}
      </div>
    )}
    {view.annotationCandidate && <div className="flex flex-wrap items-center gap-2 border-t bg-muted/60 px-3 py-1.5 text-xs">
      <span>一覧で選んだ付箋・ハイライトの場所を表示しています。</span>
      <Button type="button" variant="outline" size="xs" onClick={view.annotationCandidate.edit}>編集する</Button>
      <Button type="button" variant="ghost" size="xs" onClick={view.annotationCandidate.cancel}>閉じる</Button>
    </div>}
    {view.editor.preferences.persistenceError && <div role="alert" className="border-t bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
      {view.editor.preferences.persistenceError} <Button type="button" variant="link" size="xs" onClick={view.editor.preferences.retryPersistence}>書き込み設定の保存を再試行</Button>
    </div>}
    {view.noteAppend && <NoteAppendDialog append={view.noteAppend} />}
    {(view.state.heads.length > 1 || view.conflict.canDiscardRejected) && <DocumentConflictPanel port={view.conflict} />}
    {view.state.heads.length > 1 && <div role="status" className="flex flex-wrap items-center gap-2 border-t bg-warning/12 px-3 py-1.5 text-xs">
      <span>複数の端末で変更されています。確認する版を選んでください。各版の内容は保持しています。</span>
      <NativeSelect aria-label="確認する版" className="h-8 w-auto text-xs" value={view.state.selectedVersion ?? ''} disabled={view.state.inputActive || view.state.phase !== 'idle'}
        onChange={event => view.checkout(event.target.value)}>
        <option value="" disabled>版を選択</option>
        {view.state.selectedVersion && !view.state.heads.includes(view.state.selectedVersion) && <option value={view.state.selectedVersion}>現在表示中の版</option>}
        {view.state.heads.map((version, index) => <option key={version} value={version}>版 {index + 1}（{version.slice(0, 8)}）</option>)}
      </NativeSelect>
      <Button type="button" variant="outline" size="xs" disabled={!view.state.selectedVersion || view.state.inputActive || view.state.phase !== 'idle'}
        onClick={() => { if (view.state.selectedVersion) view.checkout(view.state.selectedVersion); }}>表示中の版を開く</Button>
    </div>}
    {view.error && <div role="alert" className="flex items-center gap-2 border-t bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
      <span>{view.error}</span><Button type="button" variant="outline" size="xs" onClick={view.retry}>{view.errorDismissOnly ? '閉じる' : '再試行'}</Button>
    </div>}

    <Dialog open={outputOpen} onOpenChange={setOutputOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>PDFの書き出し・範囲切り抜き</DialogTitle></DialogHeader>
        <DocumentOutputControls output={view.output} blocked={view.loading || view.state.inputActive}
          startCapture={() => { setOutputOpen(false); view.noteAppend?.startCapture(); }}
          captureAvailable={!!view.noteAppend?.canBegin} />
      </DialogContent>
    </Dialog>
  </>;
}
