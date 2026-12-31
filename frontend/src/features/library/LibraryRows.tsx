import type { ComponentPropsWithRef, ReactNode } from "react";
import { ChevronDown, ChevronRight, CloudDownload, FileText, Folder, FolderOpen, Globe, Link2, NotebookPen, NotepadText, Paperclip } from "lucide-react";
import { cn } from "@/lib/utils";

export const LIBRARY_FOCUS_RING = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:rounded-md";
type RowProps = ComponentPropsWithRef<"div"> & { level: number; selected?: boolean };

const INDENT = 14;
const indent = (level: number, base: number) => `${(level - 1) * INDENT + base}px`;

/** Presentation only: the host owns selection, keyboard navigation, menus and drag/drop. */
export function LibraryFolderRowView({ level, selected = false, expanded, name, count, trailing, onToggle,
  className, style, ...props }: RowProps & {
  expanded: boolean; name: ReactNode; count: number; trailing?: ReactNode; onToggle(): void;
}) {
  return <div {...props} data-library-row="folder"
    className={cn("group flex min-h-7.5 cursor-pointer items-center rounded-md pr-1 touch:min-h-10", LIBRARY_FOCUS_RING,
      selected ? "bg-foreground/9" : "hover:bg-foreground/5", className)}
    style={{ paddingLeft: indent(level, 2), ...style }}>
    <button type="button" data-slot="library-disclosure" tabIndex={-1}
      className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground touch:size-9"
      onClick={e => { e.stopPropagation(); onToggle(); }} aria-label={expanded ? "閉じる" : "開く"}>
      {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
    </button>
    {expanded ? <FolderOpen className="mr-2 size-4 shrink-0 text-primary/80" />
      : <Folder className="mr-2 size-4 shrink-0 text-primary/80" />}
    <span className="min-w-0 flex-1 truncate">{name}</span>
    <span className="ml-1.5 shrink-0 text-xs text-muted-foreground tabular-nums">{count}</span>
    {trailing}
  </div>;
}

/**
 * One paper or note. The kind's icon doubles as the checkbox: it turns into one under the pointer and while
 * anything is selected, so an unselected list spends no width on empty boxes. What belongs to the title shares one
 * line below it, so that as many papers as possible are in sight.
 */
export function LibraryPaperRowView({ level, selected = false, active = false, unread = false, started = false, expanded = false, expandable = false,
  kind, away = false, checkbox, selecting = false, label, detail, tags, snippet, trailing, onToggle, className, style, ...props }: RowProps & {
  active?: boolean; unread?: boolean; /** An unread paper that was opened before. */ started?: boolean; expanded?: boolean; expandable?: boolean; kind: "pdf" | "notebook" | "markdown" | "attachment";
  /** Its file has not reached this device yet. */ away?: boolean;
  checkbox?: ReactNode; /** Something in the list is selected, so every row offers its box. */ selecting?: boolean;
  label: ReactNode; detail?: ReactNode; tags?: ReactNode; /** Where a search found its words. */ snippet?: ReactNode; trailing?: ReactNode; onToggle?(): void;
}) {
  const Icon = kind === "notebook" ? NotebookPen : kind === "markdown" ? NotepadText : kind === "attachment" ? Paperclip : FileText;
  return <div {...props} data-library-row="paper"
    className={cn("flex cursor-pointer items-start gap-2 rounded-md py-1 pr-1 touch:py-1.5", LIBRARY_FOCUS_RING,
      active ? "bg-accent" : selected ? "bg-accent/60" : "hover:bg-foreground/5", className)}
    style={{ paddingLeft: indent(level, 8), ...style }}>
    <span className="relative mt-px flex size-[1.125rem] shrink-0 items-center justify-center">
      <Icon className={cn("size-4", active ? "text-primary" : "text-muted-foreground", checkbox && (selecting ? "invisible" : "[@media(hover:hover)]:group-hover/row:invisible"))} />
      {unread && <span role="img" className={cn("absolute -top-0.5 -left-1 size-[0.4375rem] rounded-full ring-2 ring-sidebar", started ? "bg-primary" : "bg-mark")}
        title={started ? "読みかけ" : "未読"} aria-label={started ? "読みかけ" : "未読"} />}
      {away && <span className="absolute -right-1 -bottom-1 rounded-full bg-sidebar p-px text-muted-foreground" title="この端末にまだ受け取っていません" role="img" aria-label="未受信"><CloudDownload className="size-2.5" /></span>}
      {checkbox && <span className={cn("absolute inset-0 flex items-center justify-center",
        selecting ? "" : "opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:hover)]:group-hover/row:opacity-100 focus-within:opacity-100")}>{checkbox}</span>}
    </span>
    <div className="min-w-0 flex-1">
      <div className="leading-[1.3]">{label}</div>
      {(detail || expandable || tags) && <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-4 text-muted-foreground">
        {detail && <span className="min-w-0 grow basis-28 truncate">{detail}</span>}
        {expandable && <button type="button" data-slot="library-disclosure" tabIndex={-1}
          aria-label={expanded ? "この資料の付属を閉じる" : "この資料の付属を開く"} aria-expanded={expanded}
          className="-my-0.5 -ml-1 inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-foreground/8 hover:text-foreground touch:-my-2 touch:py-2" onPointerDown={e => e.stopPropagation()}
          onClick={e => { e.stopPropagation(); onToggle?.(); }}>
          付属{expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button>}
        {tags}
      </div>}
      {snippet}
    </div>
    {trailing && <div className="-my-1 shrink-0 [@media(hover:hover)]:absolute [@media(hover:hover)]:top-1 [@media(hover:hover)]:right-1 [@media(hover:hover)]:my-0 [@media(hover:hover)]:has-[[data-popup-open]]:bg-sidebar [@media(hover:hover)]:rounded-md [@media(hover:hover)]:group-hover/row:bg-sidebar">{trailing}</div>}
  </div>;
}

export function LibraryChildRowView({ level, selected = false, kind, label, trailing, className, style, ...props }: RowProps & {
  kind: "owned" | "attachment" | "html" | "link" | "more"; label: ReactNode; trailing?: ReactNode;
}) {
  const Icon = kind === "link" ? Link2 : kind === "owned" ? NotebookPen : kind === "html" ? Globe : FileText;
  return <div {...props} data-library-row="child"
    className={cn("flex min-h-7 cursor-pointer items-center gap-2 rounded-md pr-1 text-xs text-muted-foreground touch:min-h-10", LIBRARY_FOCUS_RING,
      selected ? "bg-accent" : "hover:bg-foreground/5 hover:text-foreground", className)}
    style={{ paddingLeft: indent(level, 10), ...style }}>
    {kind !== "more" && <Icon className="size-3.5 shrink-0" />}
    <div className="min-w-0 flex-1 truncate">{label}</div>
    {trailing}
  </div>;
}
