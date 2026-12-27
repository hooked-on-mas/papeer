import { useRef, useState, useSyncExternalStore } from 'react';
import { cn } from '@/lib/utils';
import type { LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import { useWorkspaceCommands } from '../WorkspaceCommandContext';
import { projectRelatedContent } from './relatedContent';

/** 「本文 | 要約」beside the title of a PDF that has a generated summary, and of that summary. */
export function SummaryTabs({ binding, navigation }: { binding: LibraryScopeBinding; navigation: ContentNavigationSession }) {
  const commands = useWorkspaceCommands(), library = binding.sessions.getLibrary();
  const catalog = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const selected = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
  const [failed, setFailed] = useState<string | null>(null);
  const pending = useRef(false);
  const projection = projectRelatedContent(catalog.ready && catalog.selectedVersion ? library.getSelectedSnapshot() : undefined, selected.documentId);
  if (projection.status !== 'ready' || projection.owner.kind !== 'pdf' || !projection.summaryId) return null;
  const { owner, summaryId } = projection;
  if (selected.documentId !== owner.id && selected.documentId !== summaryId) return null;
  const open = async (target: { id: string; kind: 'pdf' | 'markdown' }) => {
    if (!commands || pending.current || target.id === selected.documentId) return;
    pending.current = true; setFailed(null);
    try {
      const result = await commands.openContent(target, catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined);
      if (result.status === 'blocked') setFailed(selected.documentId);
    } catch { setFailed(selected.documentId); }
    finally { pending.current = false; }
  };
  const tab = (label: string, target: { id: string; kind: 'pdf' | 'markdown' }) => {
    const current = selected.documentId === target.id;
    return <button type="button" aria-current={current ? 'page' : undefined}
      className={cn('h-7 rounded-md px-3 text-xs transition-colors disabled:opacity-45 touch:h-9',
        current ? 'bg-card font-semibold text-primary shadow-[0_1px_2px_oklch(0.2_0.03_168/0.16)]' : 'text-muted-foreground hover:text-foreground')}
      disabled={!commands || selected.busy} onClick={() => { void open(target); }}>{label}</button>;
  };
  return <nav aria-label="本文と要約の切り替え" className="flex shrink-0 items-center gap-2">
    <div className="inline-flex items-center rounded-lg bg-muted p-0.5">
      {tab('本文', { id: owner.id, kind: 'pdf' })}
      {tab('要約', { id: summaryId, kind: 'markdown' })}
    </div>
    {failed === selected.documentId && <p role="alert" className="text-xs text-destructive">開けません。入力と保存状態を確認してください。</p>}
  </nav>;
}
