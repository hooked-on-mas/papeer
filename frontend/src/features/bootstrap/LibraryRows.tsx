import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { BookOpen, ChevronRight, Plus } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';

export type LibraryRow = Readonly<{
  key: string | number;
  title: string;
  /** Given, the library cannot be opened now and this says why. */
  note?: string;
  disabled?: boolean;
  onOpen?(): void;
  /** A small action shown after the row, such as withdrawing a permission. */
  extra?: ReactNode;
}>;

/** The libraries one place holds, as one list of rows: a row opens its library. */
export function LibraryRows({ rows, label }: { rows: readonly LibraryRow[]; label: string }) {
  return <ul aria-label={label} className="divide-y overflow-hidden rounded-lg border bg-card">
    {rows.map(row => <li key={row.key} className="flex items-center">
      {row.onOpen && !row.note ? (
        <button type="button" disabled={row.disabled} onClick={row.onOpen}
          className="flex min-w-0 flex-1 items-center gap-2.5 min-h-12 px-3.5 py-2.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50">
          <BookOpen className="size-4 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate font-medium">{row.title}</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-sm text-muted-foreground">
          <BookOpen className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{row.title}</span>
          {row.note && <span className="shrink-0 text-xs">{row.note}</span>}
        </div>
      )}
      {row.extra && <div className="shrink-0 pr-2">{row.extra}</div>}
    </li>)}
  </ul>;
}

/**
 * Creating is rarer than opening, so with libraries already listed it stays one row until asked for.
 * The name field keeps the label 「新しいライブラリの名前」 on both places.
 */
export function NewLibraryForm({ onCreate, disabled = false, open: initiallyOpen = false, busy = false }: {
  onCreate(title: string): void;
  disabled?: boolean;
  open?: boolean;
  busy?: boolean;
}) {
  const [opened, setOpened] = useState(false);
  const [title, setTitle] = useState('');
  const id = useId();
  const submit = (event: FormEvent) => { event.preventDefault(); if (!disabled && !busy && title.trim()) onCreate(title); };
  if (!initiallyOpen && !opened) return <Button type="button" variant="ghost" size="sm" className="-ml-2 text-muted-foreground"
    disabled={disabled} onClick={() => setOpened(true)}>
    <Plus className="size-4" />新しいライブラリを作成
  </Button>;
  return <form onSubmit={submit} className="space-y-1.5">
    <label htmlFor={id} className="block text-xs font-medium text-muted-foreground">新しいライブラリの名前</label>
    <div className="flex gap-2">
      <Input id={id} value={title} onChange={event => setTitle(event.target.value)} placeholder="例: 研究メモ"
        disabled={disabled} autoFocus={opened} required />
      <Button type="submit" disabled={disabled || busy || !title.trim()}>作成</Button>
    </div>
  </form>;
}
