import type { DocumentLibraryBinding } from '../../features/reader/DocumentLibraryBinding';
import { CanonicalReaderFrame, ReaderSyncStatus } from '../../features/workspace/CanonicalReaderFrame';
import { DocumentWritingToolbar } from '../../features/reader/DocumentWritingToolbar';
import { DocumentLibraryConnection, type DocumentLibraryView } from '../../features/reader/DocumentLibraryConnection';
import { CanonicalAnnotationEditor } from '../../features/reader/annotations/CanonicalAnnotationEditor';
import { DocumentWorkspace } from '../../features/reader/DocumentWorkspace';
import { CanonicalDocumentSurface } from '../../features/reader/CanonicalDocumentSurface';
import { DesktopAiControls } from './ai/DesktopAiControls';

export function DesktopDocumentLibraryView({ view, binding }: { view: DocumentLibraryView; binding?: DocumentLibraryBinding }) {
  return <CanonicalReaderFrame title={view.title} onRename={view.rename} rootRef={view.rootRef}
    overlay={<CanonicalAnnotationEditor annotation={view.annotation} description={`${view.activeSurface === 'original' ? '原文' : '訳文'}・${view.pageIndex + 1}ページ`} />}
    status={<ReaderSyncStatus status={view.status} syncDisabled={view.syncDisabled} onSync={view.sync} />}
    toolbar={<DocumentWritingToolbar view={view} aiControls={binding && <DesktopAiControls view={view} binding={binding} />} />}>
    <DocumentWorkspace view={view} renderSurface={surface => <CanonicalDocumentSurface view={surface} />} />
  </CanonicalReaderFrame>;
}

export function DesktopDocumentLibrary({ binding }: { binding: DocumentLibraryBinding }) {
  return <DocumentLibraryConnection binding={binding} render={view => <DesktopDocumentLibraryView view={view} binding={binding} />} />;
}
