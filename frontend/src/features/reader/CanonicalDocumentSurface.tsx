import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Page } from '../../runtime/edits/contracts';
import type { DocumentLibraryView } from './DocumentLibraryView';
import type { CanonicalPdfTextBinding } from './pdf/canonicalPdfHighlight';
import { PdfSurface, type PdfDocumentObservation } from './pdf/PdfSurface';
import { DocumentPaperPane } from './DocumentPaperPane';
import { InkOverlay } from './InkOverlay';
import { CanonicalPageAnnotations } from './annotations/CanonicalPageAnnotations';
import { CanonicalAnnotationLayer } from './annotations/CanonicalAnnotationLayer';
import { useCanonicalAnnotationReadiness } from './annotations/useCanonicalAnnotationReadiness';
import { useCanonicalPdfTextSelection } from './pdf/useCanonicalPdfTextSelection';
import { PdfSelectionMenu } from './pdf/PdfSelectionMenu';
import { PdfClipDialog } from './pdf/PdfClipDialog.tsx';
import type { CaptureBounds } from './pdf/canonicalPdfCapturePlan';
import { hasPdfPointerContact } from './input/usePdfPointerInput';
import { PdfSearchHitMarks, StackedPageAnnotations } from './stack/StackedPageAnnotations';
import { canonicalJson } from '../../runtime/edits/editModel';

const NONE: readonly Page[] = [];
/** Shared by both canonical hosts; the Frame is the only host presentation. */
export function CanonicalDocumentSurface({ view, onPdfTextSurface, onDocumentObserved }: {
  view: DocumentLibraryView; onPdfTextSurface?: (binding: CanonicalPdfTextBinding | null) => void;
  onDocumentObserved?: (event: PdfDocumentObservation) => void;
}) {
  const instance = useRef<object>({}), current = useRef(view); current.current = view;
  const observation = useRef(onPdfTextSurface); observation.current = onPdfTextSurface;
  const [textBinding, setTextBinding] = useState<CanonicalPdfTextBinding | null>(null);
  // Stable callback identity is required: the text binding publisher has an effect on this prop.
  const receiveTextBinding = useCallback((binding: CanonicalPdfTextBinding | null) => {
    setTextBinding(previous => previous === binding ? previous : binding); observation.current?.(binding);
  }, []);
  const sameSurface = view.pdfSelection.paneRef === view.paneRef;
  const binding = sameSurface && textBinding && view.asset && textBinding.asset.url === view.asset.url
    && textBinding.asset.binding.pageId === view.page?.id
    && textBinding.asset.binding.backgroundRevision === view.page?.backgroundRevision
    && canonicalJson(textBinding.asset.binding) === canonicalJson(view.asset.binding) ? textBinding : null;
  const selection = useCanonicalPdfTextSelection({ binding, lifetimeKey: view.pdfSelection.lifetimeKey,
    texFormat: view.output.texFormat,
    readerRootRef: view.pdfSelection.readerRootRef, pageLabel: `${view.activeSurface === 'translated' ? '訳文' : '原文'} ${view.pageIndex + 1}ページの本文`,
    available: () => current.current.pdfSelection.paneRef === current.current.paneRef && current.current.pdfSelection.available(),
    hasContact: () => hasPdfPointerContact(current.current.rootRef.current),
    isToolbarTarget: element => !!current.current.rootRef.current?.contains(element) && !!element.closest('[data-pdf-selection-command]'),
    menu: (placement, hide, canCopyTex) => <PdfSelectionMenu placement={placement} hide={hide} commands={{
      copy: () => view.pdfTextCommands.copy('plain'),
      copyTex: canCopyTex ? () => view.pdfTextCommands.copy('tex') : null,
      highlight: view.editable && view.annotation.available ? view.pdfTextCommands.highlight : null,
      quote: view.noteAppend?.canBegin ? view.noteAppend.quoteSelection : null,
    }} /> });
  const registered = useMemo(() => ({ readSelection: selection.readSelection, copySelection: selection.copySelection,
    clearSelection: selection.clearSelection, selectionKeyPort: selection.selectionKeyPort, readKeyEvidence: selection.readKeyEvidence }),
  [selection.readSelection, selection.copySelection, selection.clearSelection, selection.selectionKeyPort, selection.readKeyEvidence]);
  useLayoutEffect(() => {
    if (!sameSurface || view.page?.background.kind !== 'pdf') return;
    return view.pdfSelection.register(instance.current, registered);
  }, [sameSurface, view.page?.background.kind, view.pdfSelection, registered]);
  if (view.page?.background.kind === 'paper') return <DocumentPaperPane view={view} onMetrics={view.reportViewport} />;
  const { page, asset } = view;
  const matches = !!page && page.background.kind === 'pdf' && !!asset
    && asset.binding.pageId === page.id && asset.binding.backgroundRevision === page.backgroundRevision
    && asset.binding.resourceId === page.background.resourceId && asset.binding.sourceRevision === page.background.sourceRevision
    && asset.binding.pdfPage === page.background.pdfPage && asset.binding.widthPt === page.widthPt && asset.binding.heightPt === page.heightPt;
  return <div className="h-full min-h-0 min-w-0" aria-label={view.activeSurface === 'translated' ? '訳文' : '原文'}
    data-canonical-page={page?.id} data-background-revision={page?.backgroundRevision}>
    <PdfSurface translated={view.activeSurface === 'translated'} waiting={view.assetWaiting} inputBundle={view.inputBundle} asset={matches ? asset : null} assetError={view.assetError || (asset && !matches ? 'pdf-page-mismatch' : '')}
      retryAsset={view.retryAsset} zoom={view.zoom} paneRef={view.paneRef} scopeRef={view.editor.scopeRef}
      pointer={{ zoom: { get: () => view.zoom, set: view.changeZoom }, allowTouch: view.allowTouch,
        inkGesture: view.inkGesture, lifetimeKey: view.pointerLifetimeKey,
        onPageSwipe: !view.stack && view.editor.tool === 'select' ? view.swipe : undefined, activate: view.editor.activate }}
      textSelection={sameSurface && view.pdfSelection.managedTextSelection ? selection.pointerPort : undefined}
      textSelectionOverlay={sameSurface && view.pdfSelection.managedTextSelection ? selection.overlay : undefined}
      links={page && sameSurface ? { enabled: view.editor.tool === 'select' && view.annotation.mode === 'ink',
        admit: () => current.current.pdfLinks.admit(page), navigate: (physicalPage, y) => current.current.pdfLinks.navigate(page, physicalPage, y) } : undefined}
      onMetrics={view.reportViewport} onPdfTextSurface={receiveTextBinding} onDocumentObserved={onDocumentObserved}
      neighbours={view.neighbours ?? NONE} otherSide={view.otherSide} stack={view.stack} renderStacked={other => view.stack && <StackedPageAnnotations page={view.stack.displayed(other)} visible={view.editor.visible}
        hit={view.pdfSearchHit?.pageId === other.id ? view.pdfSearchHit : null} />}
      renderOverlay={({ ratio, rasterReady, writable }) => <CanonicalPdfAnnotations view={view} ratio={ratio} drawn={rasterReady} ready={writable} binding={binding} />} />
  </div>;
}

function CanonicalPdfAnnotations({ view, ratio, drawn, ready, binding }: {
  view: DocumentLibraryView; ratio: number; drawn: boolean; ready: boolean; binding: CanonicalPdfTextBinding | null;
}) {
  const page = view.page;
  useCanonicalAnnotationReadiness({ page, ready: drawn, available: view.annotation.available,
    generation: view.annotationRenderGeneration, report: view.reportAnnotationReady });
  if (!page) return null;
  return <>
    <PdfSearchHitMarks page={page} hit={view.pdfSearchHit} />
    {view.editor.visible && <CanonicalPageAnnotations page={page} includeInk={!ready || !view.editable} omitAnnotationId={view.annotation.draft?.annotation.id} />}
    {ready && view.editable && <PdfPageTools key={JSON.stringify([page.id, page.backgroundRevision])} view={view} ratio={ratio} binding={binding} />}
    {view.editor.visible && <CanonicalAnnotationLayer page={page} annotation={view.annotation} ready={ready} reading={view.editor.tool === 'select'} />}
  </>;
}

function PdfPageTools({ view, ratio, binding }: {
  view: DocumentLibraryView; ratio: number; binding: CanonicalPdfTextBinding | null;
}) {
  const [bounds, setBounds] = useState<CaptureBounds | null>(null);
  return <>
    <InkOverlay editor={view.editor} aspectRatio={ratio} onCapture={setBounds} gestureReadRef={view.inkGestureRef} />
    {bounds && view.editor.tool === 'capture' && view.noteAppend &&
      <PdfClipDialog bounds={bounds} binding={binding} view={view} append={view.noteAppend} dismiss={() => setBounds(null)} />}
  </>;
}
