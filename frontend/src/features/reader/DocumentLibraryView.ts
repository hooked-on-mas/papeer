import type { DocumentPdfImportController } from './pdf/import/useDocumentPdfImport';
import type { DocumentConflictPort } from './edit/DocumentConflictPanel';
import type { RefObject } from 'react';
import type { DocumentOutputController } from './output/useDocumentOutput';
import type { TranslationPdfImportController } from './translation/useTranslationPdfImport';
import type { TerminalSwipeProof } from './input/usePdfPointerInput';
import type { DocumentReferenceView } from './reference/DocumentReferenceSurface';
import type { Page, PageExpectation, PaperSpec } from '../../runtime/edits/contracts';
import type { InkEditor } from './inkEditor';
import type { DocumentEditState, DocumentCommandResult } from './edit/DocumentEditSession';
import type { ReaderViewport } from './ReaderSession';
import type { CaptureBounds } from './pdf/canonicalPdfCapturePlan';
import type { NoteAppendState } from '../notes/append/NoteAppendSession';
import type { CanonicalAnnotationFacade } from './annotations/CanonicalAnnotationEditor';
import type { OpenPdf, OpenPdfAsset } from './pdf/openPdfs';
import type { CanonicalPdfTextBinding } from './pdf/canonicalPdfHighlight';
import type { ReaderSelectionKeyPort } from './input/readerSelectionKeys';
import type { PdfInkGestureReadPort } from './pdf/pdfTextGesture';
import type { SurfaceActivationOrigin } from './input/surfaceGestureGate';
import type { CanonicalManagedInputBundle } from './input/canonicalManagedInput';
import type { ContentRepository } from '../../runtime/edits/ports';
import type { PdfSearchHit } from './pdf/pdfTextSearch';
import type { PageStackPort } from './stack/PageStack';

/** Ephemeral read-only controller registration, never an editing or position authority. */
export type DocumentPdfSelectionController = {
  readSelection(): { binding: CanonicalPdfTextBinding; range: Range } | null;
  copySelection(): Promise<boolean>;
  clearSelection(): void;
  selectionKeyPort: ReaderSelectionKeyPort;
  readKeyEvidence(): ReadonlyArray<{ key: string; trusted: boolean; ctrl: boolean; meta: boolean; alt: boolean; shift: boolean; intent: string; result: string; anchor: number | null; focus: number | null; collapsed: boolean | null; quote: string | null; keyCurrent: boolean | null }>;
};
export type DocumentPdfSelectionSurface = {
  managedTextSelection: boolean;
  lifetimeKey: unknown;
  readerRootRef: RefObject<HTMLDivElement | null>;
  paneRef: RefObject<HTMLDivElement | null>;
  available(): boolean;
  register(instance: object, controller: DocumentPdfSelectionController): () => void;
};

export type DocumentSurfaceView = Pick<DocumentLibraryView,
  'inputBundle' | 'page' | 'asset' | 'assetError' | 'assetWaiting' | 'retryAsset' | 'zoom' | 'editor' | 'annotation' | 'pdfSelection' | 'inkGesture' | 'inkGestureRef' | 'pointerLifetimeKey' | 'stack' | 'neighbours' | 'otherSide' | 'paneRef' | 'reportViewport' | 'changeZoom' | 'swipe' | 'editable' | 'allowTouch' | 'capture'> & {
  surface: 'original' | 'translated'; active: boolean; status: 'ready' | 'missing' | 'ambiguous';
};

/** One shared presentation contract. Resource identity travels with its verified URL. */
export type DocumentLibraryView = {
  conflict: DocumentConflictPort;
  inputBundle: CanonicalManagedInputBundle;
  reference: { status: 'ready'; view: DocumentReferenceView } | { status: 'unavailable'; reason: string };
  referenceControls: { pinned: boolean; label: string; pin(): boolean; clear(): boolean };
  surfaces: { original: DocumentSurfaceView; translated: DocumentSurfaceView };
  display: 'original' | 'translated' | 'split'; activeSurface: 'original' | 'translated'; translatedOnly: boolean;
  filterPending: boolean; filterCandidateCount: number; retryFilter(): boolean;
  changeDisplay(mode: 'original' | 'translated' | 'split'): boolean;
  activateSurface(surface: 'original' | 'translated', origin?: SurfaceActivationOrigin): boolean; changeTranslatedOnly(value: boolean): boolean;
  documentId: string; title: string; /** Renames this document; absent while the library cannot change. */ rename?: (title: string) => Promise<boolean>; loading: boolean; error: string; status: string;
  /** The error is a refused command: there is nothing to retry. */
  errorDismissOnly?: boolean;
  kind: 'pdf' | 'notebook'; placement: 'center' | 'right'; moveEditor(placement: 'center' | 'right'): Promise<boolean>;
  notebookPdfImport: DocumentPdfImportController | null;
  notebook: null | {
    insert(): Promise<DocumentCommandResult>; duplicate(): Promise<DocumentCommandResult>; remove(): Promise<DocumentCommandResult>;
    reorder(amount: -1 | 1): Promise<DocumentCommandResult>;
    applyPaper(request: { pageId: string; expected: PageExpectation; widthPt: number; heightPt: number; spec: PaperSpec; fit?: boolean }): Promise<DocumentCommandResult>;
  };
  page: Page | null; asset: OpenPdfAsset | null; assetError: string; assetWaiting?: string; retryAsset(): void; pageIndex: number; pageCount: number;
  canPrevious: boolean; canNext: boolean;
  /** Where Back would return to (page number as in the page box) and how deep the history is. */
  /** `top` is the newest history entry itself: a new object after every jump, so a jump at the full history cap is noticed too. */
  back: { pageNumber: number; depth: number; top: object } | null; goBack(): void;
  zoom: number; editor: InkEditor; state: DocumentEditState; editable: boolean;
  /** The document's pages one under another; null while they are shown one at a time. */
  stack: PageStackPort | null;
  /** The pages before and after this one on the same surface, the next one first. */
  neighbours?: readonly Page[];
  /** The same page on the side not shown, once its PDF is open. */
  otherSide?: { pdf: OpenPdf; page: Page } | null;
  /** 縦に続けて表示: this device's choice. Absent where it cannot be kept; `possible` is false for a document that has to be shown a page at a time. */
  continuous?: { on: boolean; possible: boolean; change(on: boolean): void };
  annotation: CanonicalAnnotationFacade;
  pdfSelection: DocumentPdfSelectionSurface;
  inkGesture: PdfInkGestureReadPort;
  inkGestureRef: RefObject<PdfInkGestureReadPort | null>;
  pointerLifetimeKey: unknown;
  pdfTextCommands: { canBegin: boolean; copy(): void; highlight(): void };
  pdfSearch: { asset?: import('./pdf/canonicalPdfResource').CanonicalPdfAsset | null; pages: readonly Page[]; currentPageId: string; resources: Pick<ContentRepository, 'scope' | 'readResource'>; navigate(hit: PdfSearchHit, arriving?: boolean): boolean; clear(): void;
    /** Words the document was opened for: they are looked up and marked on that page. */ request?: { text: string; pageId: string } | null; accept?(): void };
  pdfSearchHit: PdfSearchHit | null;
  resumeReading?: { mark: import('./navigation/readingShelf').ReadingMark; dismiss(): void; open(): void };
  /** A paper's reading state, offered to be changed at its end; absent for notes. */
  finished?: { read: boolean; setRead(read: boolean): Promise<boolean>; atEnd: boolean };
  pdfLinks: { admit(page: Page): boolean; navigate(page: Page, physicalPage: number, y?: number): boolean };
  annotationCandidate: null | { edit(): void; cancel(): void };
  annotationRenderGeneration: number;
  reportAnnotationReady(pageId: string, backgroundRevision: string, ready: boolean, generation: number): void;
  rootRef: RefObject<HTMLDivElement | null>; paneRef: RefObject<HTMLDivElement | null>; referencePaneRef: RefObject<HTMLDivElement | null>;
  landing: { id: number; toEnd: boolean };
  reportViewport(metrics: ReaderViewport): void;
  swipe(amount: -1 | 1, proof: TerminalSwipeProof): void;
  move(amount: -1 | 1): void; jump(page: number): void; changeZoom(zoom: number, keepPlace?: boolean): void;
  undo(): void; redo(): void; retry(): void; syncDisabled: boolean; sync(): void;
  checkout(version: string): void;
  allowTouch(): boolean;
  capture(bounds: CaptureBounds): void;
  output: DocumentOutputController;
  translationImport?: TranslationPdfImportController;
  noteAppend: null | {
    state: NoteAppendState; canCancel: boolean; canBegin: boolean; includeInk: boolean;
    changeIncludeInk(value: boolean): void;
    quoteSelection(): void; startCapture(): void; submit(noteId: string): void; retry(): void;
    cancel(): void; dismiss(): void; openTarget(): void;
    createAndSubmit(input: { title: string }): void; defaultNoteTitle: string; suggestedNoteId: string | null; sourceId: string;
    changeDestination(): void; quiet: boolean;
  };
};
