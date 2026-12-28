import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Places in the top bar that the open document fills: its title and its save/sync state. */
export type WorkspaceHeaderSlots = Readonly<{ title: HTMLElement | null; status: HTMLElement | null }>;

/** null: no top bar around this content (a side panel, a fixture), so it shows its own title row. */
export const WorkspaceHeaderSlotContext = createContext<WorkspaceHeaderSlots | null>(null);

/** One bar instead of two: the document's title and state are drawn into the workspace's top bar. */
export function DocumentHeader({ title, status }: { title: ReactNode; status?: ReactNode }) {
  const slots = useContext(WorkspaceHeaderSlotContext);
  if (!slots) return <div className="flex min-h-11 shrink-0 items-center gap-2 border-b bg-background px-3">{title}{status}</div>;
  return <>
    {slots.title && createPortal(title, slots.title)}
    {slots.status && status && createPortal(status, slots.status)}
  </>;
}

const ToolbarSlotContext = createContext<Readonly<{ element: HTMLElement | null; attach(element: HTMLElement | null): void }> | null>(null);

/** Lets a document's body put its own controls into the toolbar above it, so the two share one row. */
export function ToolbarSlotProvider({ children }: { children: ReactNode }) {
  const [element, attach] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ element, attach }), [element]);
  return <ToolbarSlotContext.Provider value={value}>{children}</ToolbarSlotContext.Provider>;
}
/** Where the toolbar shows them. */
export function ToolbarSlot({ className }: { className?: string }) {
  const slot = useContext(ToolbarSlotContext);
  return slot && <div ref={slot.attach} className={className} />;
}
/** The controls themselves; without a toolbar above, they stay in place. */
export function ToolbarItems({ children }: { children: ReactNode }) {
  const slot = useContext(ToolbarSlotContext);
  if (!slot) return <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1">{children}</div>;
  return slot.element && createPortal(children, slot.element);
}
