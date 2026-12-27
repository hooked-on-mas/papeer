import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FilePlus2, Loader2, NotebookPen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import { RECEIVE_INTERRUPTED } from '../../library/firstReceive';
import { useWorkspaceCommands, useWorkspaceFocusGuard } from '../WorkspaceCommandContext';
import { deskItems, deskRunningHead, type DeskItem } from './deskItems';
import { readRecent } from './recentItems';

/** The paper itself: titled the way a first page is, so a paper is recognised by its look and not only by its file name. */
function Sheet({ item, disabled, showUnread, onOpen }: { item: DeskItem; disabled: boolean; showUnread: boolean; onOpen(): void }) {
  const head = deskRunningHead(item), author = item.metadata.author, title = item.title.replace(/\.pdf$/i, '');
  const unread = item.kind === 'pdf' && !item.read;
  return <button type="button" disabled={disabled} onClick={onOpen} title={item.title} aria-label={`${item.title}を開く${unread ? '（未読）' : ''}`}
    className={cn('group/sheet relative flex aspect-[5/6] w-full flex-col overflow-hidden rounded-[2px] bg-white px-4 pt-3.5 pb-3 text-[oklch(0.24_0.012_170)] shadow-paper transition-transform duration-150 ease-out',
      'hover:-translate-y-1 focus-visible:-translate-y-1 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring disabled:opacity-60 motion-reduce:hover:translate-y-0',
      item.kind === 'notebook' && 'bg-[linear-gradient(oklch(0.9_0.02_220)_1px,transparent_1px)] bg-[size:100%_1.375rem] bg-[position:0_2.5rem]')}>
    <span className="flex h-4 w-full items-center gap-2 text-[0.75rem] leading-4 text-[oklch(0.48_0.012_170)]">
      <span className="min-w-0 flex-1 truncate text-left">{head}</span>
      {unread && showUnread && <span className="shrink-0 text-[oklch(0.5_0.16_35)]">未読</span>}
    </span>
    {item.kind === 'pdf'
      ? <span className="flex min-h-0 flex-1 flex-col items-center gap-2 pt-4 text-center font-paper">
        <span className="line-clamp-5 text-[1.0625rem] leading-[1.28] font-semibold text-balance [overflow-wrap:anywhere]">{title}</span>
        {author && <span className="line-clamp-2 text-[0.8125rem] leading-snug text-[oklch(0.4_0.012_170)] italic">{author}</span>}
      </span>
      : <span className="flex min-h-0 flex-1 flex-col pt-3 text-left">
        <span className="line-clamp-6 text-[0.9375rem] leading-[1.375rem] font-semibold [overflow-wrap:anywhere]">{title}</span>
      </span>}
    {item.tags.length > 0 && <span className="w-full truncate border-t border-[oklch(0.9_0.005_170)] pt-2 text-left text-[0.75rem] leading-4 text-[oklch(0.48_0.012_170)]">{item.tags.join('・')}</span>}
  </button>;
}

function Sheets({ label, items, note, showUnread = false, disabled, onOpen }: { label: string; items: readonly DeskItem[]; note?: ReactNode; showUnread?: boolean; disabled: boolean; onOpen(item: DeskItem): void }) {
  return <section aria-label={label} className="space-y-4">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h2 className="text-[0.9375rem] font-semibold">{label}</h2>
      {note}
    </div>
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(10.5rem,calc(50%-0.5rem)),1fr))] gap-x-4 sm:gap-x-5 gap-y-6">
      {items.map(item => <li key={item.id} className="max-w-[13.5rem]"><Sheet item={item} showUnread={showUnread} disabled={disabled} onOpen={() => onOpen(item)} /></li>)}
    </ul>
  </section>;
}

/** Nothing is open, so nothing can hold up a change of the display. */
function NothingOpen() {
  useWorkspaceFocusGuard('reader', () => true);
  return <p role="status" className="text-[0.8125rem] text-muted-foreground">資料を選択してください。</p>;
}

/** The desk with the papers on it: where to go on reading, and what is still waiting to be read. */
export function DeskHome({ binding, navigation, receiving, documentOpen, showActions, onOpened, onShowUnread }: {
  binding: LibraryScopeBinding; navigation: ContentNavigationSession;
  /** What the first receive of a synced library is doing; '' once an empty desk means an empty library. */
  receiving: string;
  /** A document stays open underneath; leaving the desk goes back to it. */
  documentOpen: boolean;
  /** The list, which has the same two buttons, is out of sight. */
  showActions: boolean;
  onOpened(): void; onShowUnread(): void;
}) {
  const commands = useWorkspaceCommands(), library = binding.sessions.getLibrary();
  const catalog = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const selected = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
  const [recentIds] = useState(() => readRecent(binding.recentItems));
  const desk = useMemo(() => deskItems(catalog.items, recentIds), [catalog.items, recentIds]);
  const [refused, setRefused] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { if (documentOpen) root.current?.focus({ preventScroll: true }); }, [documentOpen]);
  const open = async (item: DeskItem) => {
    setRefused(false);
    const version = catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined;
    if (commands) await commands.openContent({ id: item.id, kind: item.kind }, version);
    else await navigation.openDocument(item.id, version);
    if (navigation.getSnapshot().documentId === item.id) onOpened();
  };
  const start = (action: 'importPdf' | 'createNote') => { setRefused(!commands?.requestCatalogAction(action)); };
  const bare = catalog.ready && !!catalog.selectedVersion && catalog.items.length === 0;
  const empty = bare && !receiving;
  return <div ref={root} tabIndex={-1} data-desk="" className="h-full bg-reader-bg text-foreground overflow-y-auto outline-none">
    <div className="relative mx-auto flex min-h-full max-w-[72rem] flex-col gap-9 px-5 py-5 sm:px-8 sm:py-6">
      {(!documentOpen || showActions) && <div className="flex flex-wrap items-center gap-x-3 gap-y-2 in-data-[workspace-focus=true]:pr-[var(--focus-exit-width,11rem)]">
        {!documentOpen && <NothingOpen />}
        {(showActions || empty) && <div className="ml-auto flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => start('importPdf')}><FilePlus2 />PDFを追加</Button>
          <Button type="button" variant="outline" onClick={() => start('createNote')}><NotebookPen />ノートを書く</Button>
        </div>}
        {refused && <p role="alert" className="basis-full text-right text-xs text-destructive">今は追加できません。入力中の内容を確定してから、もう一度押してください。</p>}
      </div>}
      {bare && receiving && <div role="status" className="mx-auto my-auto flex max-w-sm flex-col items-center gap-2 px-4 py-14 text-center">
        <p className="flex items-center gap-2 text-[0.9375rem] font-semibold tabular-nums">{receiving !== RECEIVE_INTERRUPTED && <Loader2 className="size-4 shrink-0 animate-spin" />}{receiving}</p>
        {receiving !== RECEIVE_INTERRUPTED && <p className="text-[0.8125rem] leading-relaxed text-muted-foreground">この端末で初めて開くときだけ、記録をまとめて読みます。PDFは一覧が出たあとに受け取り、開いた論文を先にします。</p>}
      </div>}
      {empty && <div className="mx-auto my-auto flex w-full max-w-sm flex-col items-center gap-3 rounded-[2px] bg-white px-8 py-14 text-center text-[oklch(0.24_0.012_170)] shadow-paper">
        <p className="font-paper text-xl font-semibold">最初の論文を追加</p>
        <p className="text-[0.8125rem] leading-relaxed text-[oklch(0.45_0.012_170)]">PDFファイルをこの画面にドロップするか、「PDFを追加」から選びます。</p>
      </div>}
      {desk.recent.length > 0 && <Sheets label="続きを読む" showUnread items={desk.recent} disabled={selected.busy} onOpen={item => { void open(item); }} />}
      {desk.unread.length > 0 && <Sheets label="まだ読んでいない論文" items={desk.unread} disabled={selected.busy} onOpen={item => { void open(item); }}
        note={<button type="button" onClick={onShowUnread} className="text-xs text-muted-foreground underline decoration-muted-foreground/50 underline-offset-4 hover:text-foreground">未読の{desk.unreadCount}件を一覧で見る</button>} />}
    </div>
  </div>;
}
