/** Shared desktop/Web chrome. This module never imports a data store, sidecar or Tauri API. */
import { useState, type ComponentProps, type ReactNode } from "react";
import { cn } from "cn";
import { TabsList } from "./ui/tabs";
import { ResizablePanel } from "./ui/resizable";

export function WorkspaceRoot({ className, contained = false, ...props }: ComponentProps<"div"> & { contained?: boolean }) {
  return <div className={cn("flex w-full flex-col bg-background text-foreground overflow-hidden", contained ? "h-full min-h-0" : "h-dvh", className)} {...props} />;
}

/** The library's own column: which library it is at the top, its list in the middle. */
export function WorkspaceSidebar({ children, name, detail, action, footer, className }: {
  children: ReactNode; /** The open library, when the host knows it. */ name?: string; detail?: string; action?: ReactNode; footer?: ReactNode; className?: string;
}) {
  return <div className={cn("flex h-full min-h-0 flex-col bg-sidebar pb-[env(safe-area-inset-bottom)]", className)} data-workspace-sidebar="">
    <div className="flex min-h-12 shrink-0 items-center gap-2.5 px-3 pt-1">
      <img src={`${import.meta.env.BASE_URL}papeer.png`} alt="" className="size-7 shrink-0 object-contain" />
      <div className="min-w-0 flex-1 leading-tight">
        <div data-library-name={name ? "" : undefined} className="truncate text-[0.875rem] font-semibold" title={name}>{name ?? "Papeer"}</div>
        {detail && <div className="truncate text-xs text-muted-foreground" title={detail}>{detail}</div>}
      </div>
      {action}
    </div>
    <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    {footer}
  </div>;
}

export function WorkspaceHeader({ className, ...props }: ComponentProps<"header">) {
  return <header className={cn("flex shrink-0 items-center border-b bg-background", className)}
    data-workspace-header="" {...props} />;
}

/** Children are the capability-filtered tabs supplied by each host. */
export function WorkspaceTabList({ children, hidden = false }: { children: ReactNode; hidden?: boolean }) {
  return <div hidden={hidden} className="border-b px-4 shrink-0 bg-background/50 overflow-x-auto">
    <TabsList variant="line" className="h-10 bg-transparent border-b-0 space-x-2">{children}</TabsList>
  </div>;
}

/** Preserve the opening width during a drag; the host remembers the resulting width. */
export function WorkspaceLibraryPanel({ width, onWidthChange, children }: { width: number; onWidthChange: (width: number) => void; children: ReactNode }) {
  const [initialWidth] = useState(width);
  return <ResizablePanel id="sidebar" defaultSize={`${initialWidth}px`} minSize="200px" maxSize="80%"
    onResize={size => { if (size.inPixels > 0) onWidthChange(Math.round(size.inPixels)); }} className="bg-sidebar flex flex-col border-r">
    {children}
  </ResizablePanel>;
}
