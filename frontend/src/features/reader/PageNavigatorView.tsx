import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { isImeKey } from "@/lib/imeKeys";
import { withShortcutLabels } from "@/lib/platform";

const button = "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-foreground/75 hover:bg-foreground/8 hover:text-foreground disabled:pointer-events-none disabled:opacity-35 touch:size-10";

/**
 * ‹ [page] › of the reading toolbars: the page field (also what Ctrl+G focuses, by its id) between the
 * buttons to the previous and next page. `compact` writes the page count after the field ("3 / 12"),
 * for a toolbar that has no room for a label of its own; `showGo` adds the 移動 button.
 */
export function PageNavigatorView({ paperId, currentPage, count, atStart, atEnd, showGo = false, compact = false, onJump, onMove, inputId = "page-input", shortcuts = true, disabled = false }: {
  paperId: string;
  onJump: (page: number) => void;
  onMove: (delta: number) => void;
  inputId?: string;
  shortcuts?: boolean;
  disabled?: boolean;
  currentPage: number;
  /** Pages in all; 0 while unknown. */
  count: number;
  atStart: boolean;
  atEnd: boolean;
  showGo?: boolean;
  compact?: boolean;
}) {
  const [pageText, setPageText] = useState(String(currentPage));
  const cancelledPageEdit = useRef(false);
  const edited = useRef(false);
  useEffect(() => { setPageText(String(currentPage)); edited.current = false; }, [currentPage, paperId]);

  const commitPage = (explicit = false) => {
    if (disabled) return;
    const value = parseInt(pageText.normalize("NFKC"), 10);
    if (Number.isFinite(value)) {
      const target = Math.max(1, Math.min(value, count || currentPage));
      setPageText(String(target));
      if (explicit || edited.current || target !== currentPage) onJump(target);
    }
    else setPageText(String(currentPage));
    edited.current = false;
  };

  return <>
    <button onClick={() => onMove(-1)} disabled={disabled || atStart} className={button} aria-label="前のページ" title={shortcuts ? "前のページ（← / PageUp / ページ先頭でホイール上）" : "前のページ"}>
      <ChevronLeft className="size-[1.125rem]" />
    </button>
    <input
      id={inputId}
      type="text"
      inputMode="numeric"
      value={pageText}
      disabled={disabled}
      onChange={(e) => { edited.current = true; setPageText(e.target.value.replace(/[^0-9０-９]/g, "")); }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !isImeKey(e.nativeEvent)) { e.preventDefault(); commitPage(true); }
        if (e.key === "Escape" && !isImeKey(e.nativeEvent)) {
          e.preventDefault();
          cancelledPageEdit.current = true;
          edited.current = false;
          setPageText(String(currentPage));
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        if (cancelledPageEdit.current) cancelledPageEdit.current = false;
        else commitPage();
      }}
      aria-label="ページ番号"
      title={shortcuts ? withShortcutLabels("ページ番号を入力し、Enterで移動（Ctrl+G）") : "ページ番号を入力し、Enterで移動"}
      className={compact
        ? "h-8 w-10 shrink-0 rounded-md border border-input bg-card text-center text-[0.8125rem] tabular-nums hover:border-primary/45 focus:border-ring focus:ring-3 focus:ring-ring/25 focus:outline-none touch:h-10 touch:w-12"
        : "h-8 w-11 shrink-0 rounded-md border border-input bg-card text-center tabular-nums focus:ring-3 focus:ring-ring/25 focus:outline-none"}
    />
    {/* Seen as 「/ 12」 and read as 「全12ページ」, after the field it counts. */}
    {compact && <span className="shrink-0 text-muted-foreground tabular-nums whitespace-nowrap">
      <span aria-hidden="true">/ {count || "—"}</span>
      {count > 0 && <span className="sr-only">全{count}ページ</span>}
    </span>}
    {showGo && (
      <button onClick={() => commitPage(true)} disabled={disabled} className="h-8 shrink-0 rounded-md border border-input px-2 text-xs hover:bg-muted">
        移動
      </button>
    )}
    <button onClick={() => onMove(1)} disabled={disabled || atEnd} className={button} aria-label="次のページ" title={shortcuts ? "次のページ（→ / PageDown / ページ末尾でホイール下）" : "次のページ"}>
      <ChevronRight className="size-[1.125rem]" />
    </button>
  </>;
}
