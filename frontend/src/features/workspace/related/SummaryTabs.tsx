import { useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../../../components/ui/button';
import type { LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import { useWorkspaceCommands } from '../WorkspaceCommandContext';
import { projectRelatedContent } from './relatedContent';

/** 「本文 | 要約」above a PDF that has a generated summary, and above that summary. */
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
    return <Button type="button" size="xs" variant="ghost" aria-current={current ? 'page' : undefined}
      className={current ? 'bg-primary/10 font-semibold text-primary hover:bg-primary/10 hover:text-primary' : 'text-muted-foreground'}
      disabled={!commands || selected.busy} onClick={() => { void open(target); }}>{label}</Button>;
  };
  return <nav aria-label="本文と要約の切り替え" className="flex shrink-0 items-center gap-1 border-b bg-background px-3 py-1">
    {tab('本文', { id: owner.id, kind: 'pdf' })}
    {tab('要約', { id: summaryId, kind: 'markdown' })}
    {failed === selected.documentId && <p role="alert" className="text-xs text-destructive">開けません。入力と保存状態を確認してください。</p>}
  </nav>;
}
