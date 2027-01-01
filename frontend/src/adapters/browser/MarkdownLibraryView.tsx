import type { DocumentLibraryBinding } from '../../features/reader/DocumentLibraryBinding';
import { MarkdownLibraryConnection, type MarkdownLibraryView } from '../../features/notes/markdown/MarkdownLibraryConnection';
import { CanonicalMarkdownToolbar, CanonicalMarkdownView, EmbeddedMarkdownView, hasMarkdownToolbar } from '../../features/notes/markdown/CanonicalMarkdownView';
import { CanonicalReaderFrame, ReaderSyncStatus } from '../../features/workspace/CanonicalReaderFrame';

export function BrowserMarkdownLibraryView({ view }: { view: MarkdownLibraryView }) {
  return <CanonicalReaderFrame title={view.title} onRename={view.rename} rootRef={view.rootRef}
    status={<ReaderSyncStatus status={view.status} syncDisabled={view.syncDisabled} onSync={view.sync} />} toolbar={hasMarkdownToolbar(view) && <CanonicalMarkdownToolbar view={view} />}>
    <CanonicalMarkdownView view={view} />
  </CanonicalReaderFrame>;
}

export function BrowserMarkdownLibrary({ binding, embedded = false }: { binding: DocumentLibraryBinding; embedded?: boolean }) {
  return <MarkdownLibraryConnection binding={binding} embedded={embedded}
    render={view => embedded ? <EmbeddedMarkdownView view={view} /> : <BrowserMarkdownLibraryView view={view} />} />;
}
