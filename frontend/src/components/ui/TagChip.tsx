import { X } from "lucide-react";
import { cn } from "@/lib/utils";

// Told apart by the dot; the chip itself stays quiet so that a list with many tags is still a list of papers.
const tones = ["bg-[oklch(0.62_0.12_240)]", "bg-[oklch(0.62_0.13_300)]", "bg-[oklch(0.62_0.1_190)]", "bg-[oklch(0.64_0.15_10)]", "bg-[oklch(0.7_0.13_85)]", "bg-[oklch(0.62_0.13_145)]"];

/** `tabIndex` -1 keeps its buttons out of the Tab order, as in the library tree, whose rows take the keys. */
export function TagChip({ name, count, selected, onClick, onRemove, disabled, tabIndex, compact }: {
  name: string; count?: number; selected?: boolean; onClick?: () => void; onRemove?: () => void; disabled?: boolean; tabIndex?: number;
  /** As low as a line of the list. */ compact?: boolean;
}) {
  const hash = Array.from(name).reduce((value, char) => (value * 31 + char.codePointAt(0)!) >>> 0, 0);
  const content = <><span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tones[hash % tones.length])} /><span className="truncate">{name}</span>
    {count !== undefined && <span className="ml-0.5 tabular-nums opacity-65">{count}</span>}</>;
  return <span className={cn("inline-flex max-w-full items-center rounded-full border border-border bg-card/70 text-[0.75rem] leading-5 text-muted-foreground", compact && "leading-4 touch:leading-5",
    selected && "border-primary bg-accent text-foreground", disabled && "opacity-50")}
    onPointerDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
    {onClick ? <button type="button" tabIndex={tabIndex} disabled={disabled} aria-pressed={selected} title={`${name}で絞り込み`}
      className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2 hover:bg-accent hover:text-foreground"
      onClick={e => { e.stopPropagation(); onClick(); }}>{content}</button>
      : <span className="inline-flex min-w-0 items-center gap-1.5 px-2" title={name}>{content}</span>}
    {onRemove && <button type="button" tabIndex={tabIndex} disabled={disabled} aria-label={`「${name}」をこの論文から外す`} title="この論文からタグを外す"
      className="mr-0.5 rounded-full p-0.5 hover:bg-black/10 dark:hover:bg-white/15 focus-visible:outline-2"
      onClick={e => { e.stopPropagation(); onRemove(); }}><X className="size-3" /></button>}
  </span>;
}
