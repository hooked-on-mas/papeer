import type { ReactNode, RefObject } from 'react';
import { RefreshCw } from 'lucide-react';
import { CanonicalReaderControls } from '../../components/CanonicalReaderControls';
import { Button } from '../../components/ui/button';
import { useLocalOnlyLibrary } from './LocalOnlyLibrary';
import { EditableDocumentTitle } from './EditableDocumentTitle';

/** One host-independent viewport and input scope for canonical content. `overlay` floats over the top of the document area without taking part in its layout. */
export function CanonicalReaderFrame({ title, onRename, rootRef, toolbar, status, overlay, children }: {
  title: string; /** Present when the open document can be renamed from its title. */ onRename?: (title: string) => Promise<boolean>;
  rootRef: RefObject<HTMLDivElement | null>; toolbar: ReactNode; status?: ReactNode; overlay?: ReactNode; children: ReactNode;
}) {
  return <div ref={rootRef} data-reader-root data-layout="single" className="canonical-reader-frame flex h-full min-h-0 min-w-0 w-full flex-col overflow-hidden bg-reader-bg">
    {/* In 集中表示 the button that leaves it floats over the right end of this row. */}
    <div className="flex shrink-0 items-center gap-2 border-b bg-background px-3 py-1 in-data-[workspace-focus=true]:pr-40">
      {onRename ? <EditableDocumentTitle title={title} onRename={onRename} />
        : <h1 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={title}>{title}</h1>}
      {status}
    </div>
    <CanonicalReaderControls>{toolbar}</CanonicalReaderControls>
    <div id="original" className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}{overlay}</div>
  </div>;
}

/** Save/sync state beside the title, so it never pushes the editing controls onto another row. */
export function ReaderSyncStatus({ status, syncDisabled, onSync }: { status: string; syncDisabled: boolean; onSync(): void }) {
  const localOnly = useLocalOnlyLibrary();
  return <div className="flex shrink-0 items-center gap-1">
    {status && <span role="status" className="whitespace-nowrap text-xs text-muted-foreground">{status}</span>}
    {!localOnly && <Button type="button" variant="ghost" size="xs" aria-label="同期" title="同期" disabled={syncDisabled} onClick={onSync}>
      <RefreshCw className="size-3.5" /><span className="hidden lg:inline">同期</span>
    </Button>}
  </div>;
}
