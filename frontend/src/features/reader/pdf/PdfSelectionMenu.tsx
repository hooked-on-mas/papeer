import type { CSSProperties, ReactNode } from 'react';
import { Copy, Highlighter, NotebookPen } from 'lucide-react';
import type { PdfSelectionMenuPlacement } from './useCanonicalPdfTextSelection';

export type PdfSelectionMenuCommands = {
  copy(): void;
  highlight: (() => void) | null;
  quote: (() => void) | null;
};

const MENU_HALF_WIDTH = 150;

/** The commands for selected PDF text, next to the selection (touch and mouse) or at a right-click. */
export function PdfSelectionMenu({ placement, commands, hide }: {
  placement: PdfSelectionMenuPlacement; commands: PdfSelectionMenuCommands; hide(): void;
}) {
  const pointed = placement.kind === 'point';
  let style: CSSProperties;
  // Kept on screen by CSS alone: the viewport width is never read here.
  if (placement.kind === 'point') {
    style = { left: `min(${placement.x}px, calc(100vw - 200px))`, top: placement.y };
  } else {
    const { box } = placement;
    const left = `max(${MENU_HALF_WIDTH + 8}px, min(${box.left + box.width / 2}px, calc(100vw - ${MENU_HALF_WIDTH + 8}px)))`;
    // Above the text when there is room; below it otherwise, clear of the end handle.
    style = box.top > 96 ? { left, top: box.top - 8, transform: 'translate(-50%, -100%)' }
      : { left, top: box.top + box.height + 32, transform: 'translateX(-50%)' };
  }
  const item = (name: string, label: string, Icon: typeof Copy, command: (() => void) | null, kind: string): ReactNode => command && (
    <button key={kind} type="button" aria-label={name} title={name} data-pdf-selection-command={kind}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-[0.8125rem] font-medium hover:bg-accent ${pointed ? 'h-9 w-full justify-start' : 'h-10 justify-center'}`}
      onPointerDown={event => event.preventDefault()}
      onClick={() => { command(); hide(); }}>
      <Icon className="size-4" />{label}
    </button>
  );
  return <div role="toolbar" aria-label="選択した文章の操作" data-pdf-selection-menu=""
    className={`fixed flex rounded-lg bg-popover p-1 text-popover-foreground shadow-float ${pointed ? 'min-w-44 flex-col' : 'items-center gap-0.5'}`}
    style={{ ...style, pointerEvents: 'auto', zIndex: 60 }}>
    {item('選択した文章をコピー', 'コピー', Copy, commands.copy, 'copy')}
    {item('選択した文章をハイライト', 'ハイライト', Highlighter, commands.highlight, 'highlight')}
    {item('選択した文章をノートへ追加', 'ノートへ追加', NotebookPen, commands.quote, 'quote')}
  </div>;
}
