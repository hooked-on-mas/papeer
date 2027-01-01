import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, TextContent } from 'pdfjs-dist/types/src/display/api';
import { PdfPage } from './PdfDocument';
import { assertCanonicalPdfDocument, assertCanonicalPdfPage } from './canonicalPdfResource';
import type { OpenPdf, OpenPdfAsset } from './openPdfs';
import type { CanonicalPdfTextBinding } from './canonicalPdfHighlight';
import { orderTranslatedFormulas } from './translatedFormulaOrder';
import { bindFormulaTex } from './translatedFormulaTex';
import { bindSourceFormulaTex } from './sourceFormulaTex';
import { pdfjs } from './pdfRendering';
import { useCanonicalPdfTextBinding } from './useCanonicalPdfTextBinding';
import { createPdfTextLayoutState, fitCanonicalPdfTextLayer } from './pdfTextLayout';
import { cappedPixelRatio, snapshotSize } from '../canvasBudget';
import { fitWidthFor, pageWidthFor, scrollsSideways, ZOOM_FIT_PAGE } from '../zoomLevels';
import { usePdfPointerInput, usePdfTouchOwner, type TerminalSwipeProof } from '../input/usePdfPointerInput';
import type { PdfInkGestureReadPort, PdfTextPointerPort } from './pdfTextGesture';
import type { CanonicalManagedInputBundle } from '../input/canonicalManagedInput';
import './managedPdfTextSelection.css';
import type { ReferenceMeasurement } from '../reference/referenceMeasurement';
import { referenceDrawSettled } from '../reference/referenceRestoreDecision';
import { completePdfTextLayer, createPdfTextLayerCompletion, invalidatePdfTextLayerCompletion,
  recordPdfTextLayerRendered, refitCompletedPdfTextLayer, type PdfTextLayerCompletion } from './pdfTextLayerCompletion';
import { CanonicalPdfLinks } from './PdfLinksLayer';
import { stackLayout } from '../stack/stackLayout';
import { PageStack, type PageStackPort } from '../stack/PageStack';
import { stackSizes } from '../stack/stackedPages';
import { StackedPdfCanvas } from '../stack/StackedPdfCanvas';
import { PagePicture, usePagePictures } from './usePagePictures';
import type { Page } from '../../../runtime/edits/contracts';

/** Writing needs verified page coordinates. Text selection and links need the finished rendering. */
export type PdfSurfacePresentation = { ratio: number; rasterReady: boolean; writable: boolean };
/** Opaque instance identity exposes no PDF.js methods or mutable application state. */
export type PdfDocumentObservation = Readonly<{ resourceKey: string; instance: object; numPages: number }>;
export type PdfSurfaceProps = {
  asset: OpenPdfAsset | null;
  assetError: string;
  translated?: boolean;
  /** What to say while there is no asset, when its file is still to arrive. */
  waiting?: string;
  retryAsset(): void;
  zoom: number;
  paneRef: RefObject<HTMLDivElement | null>;
  scopeRef: RefObject<HTMLDivElement | null>;
  pointer: { zoom: { get(): number; set(value: number): void }; allowTouch?: () => boolean; allowContinuation?: () => boolean;
    onPageSwipe?: (direction: -1 | 1, proof: TerminalSwipeProof) => void; activate(): void;
    inkGesture?: PdfInkGestureReadPort; lifetimeKey?: unknown };
  inputBundle: CanonicalManagedInputBundle;
  textSelection?: PdfTextPointerPort;
  textSelectionOverlay?: ReactNode;
  onMetrics(metrics: { fitWidth: number; fitPageWidth: number; drawnWidth: number }): void;
  onReferenceMeasurement?(measurement: ReferenceMeasurement): void;
  onPdfTextSurface?: (binding: CanonicalPdfTextBinding | null) => void;
  onDocumentObserved?: (event: PdfDocumentObservation) => void;
  links?: { enabled: boolean; admit(): boolean; navigate(page: number, y?: number): boolean };
  renderOverlay(presentation: PdfSurfacePresentation): ReactNode;
  /** The other pages of the same PDF, shown above and below this one. */
  stack?: PageStackPort | null; renderStacked?(page: Page): ReactNode;
  /** While it is shown a page at a time: the pages a turn would lead to, the likelier first. They are drawn ahead.
   * Absent for a view that is not the one being read. */
  neighbours?: readonly Page[];
  /** The other language of this page, drawn ahead too. */
  otherSide?: { pdf: OpenPdf; page: Page } | null;
};

const PADDING = 16, BORDER = 1;
const NO_PAGES: readonly Page[] = [];
const releaseCanvas = (canvas: HTMLCanvasElement | null) => { if (canvas) { canvas.width = 0; canvas.height = 0; } };

/** Canonical raster/text/input presentation. ReaderSession owns all positions and commands. */
export function PdfSurface({ asset, assetError, translated, waiting, retryAsset, zoom, paneRef, scopeRef, pointer, onMetrics,
  onPdfTextSurface, onDocumentObserved, renderOverlay, inputBundle, textSelection, textSelectionOverlay, onReferenceMeasurement, links, stack, renderStacked, neighbours, otherSide = null }: PdfSurfaceProps) {
  const documentObserver = useRef(onDocumentObserved); documentObserver.current = onDocumentObserved;
  const documentIdentities = useRef(new WeakMap<PDFDocumentProxy, object>());
  const container = useRef<HTMLDivElement>(null), surface = useRef<HTMLDivElement>(null), pageRef = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const attachPreview = useCallback((node: HTMLCanvasElement | null) => {
    if (preview.current !== node) releaseCanvas(preview.current);
    preview.current = node;
  }, []);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const layoutRequest = useRef({ generation: 0, width: 0, height: 0, dpr: 0, zoom });
  if (layoutRequest.current.zoom !== zoom) { layoutRequest.current = { ...layoutRequest.current, zoom, generation: layoutRequest.current.generation + 1 }; }
  const [deviceRatio, setDeviceRatio] = useState(() => window.devicePixelRatio || 1);
  const attachPane = useCallback((node: HTMLDivElement | null) => {
    container.current = node; paneRef.current = node; scopeRef.current = node;
  }, [paneRef, scopeRef]);
  useLayoutEffect(() => {
    const pane = container.current; if (!pane) return;
    const measure = () => {
      const width = pane.clientWidth, height = pane.clientHeight, dpr = window.devicePixelRatio || 1;
      const old = layoutRequest.current;
      if (old.width !== width || old.height !== height || old.dpr !== dpr)
        layoutRequest.current = { ...old, width, height, dpr, generation: old.generation + 1 };
      setRoom(previous => previous.width === width && previous.height === height ? previous : { width, height });
      setDeviceRatio(window.devicePixelRatio || 1);
    };
    const observer = new ResizeObserver(measure); observer.observe(pane); measure();
    window.addEventListener('resize', measure);
    return () => { observer.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  const resourceKey = asset ? JSON.stringify([asset.binding.scope, asset.binding.resourceId, asset.binding.sourceRevision, asset.url]) : '';
  const resource = useMemo(() => ({ key: resourceKey }), [resourceKey]);
  const source = useMemo(() => ({ asset, resource }), [asset, resource]);
  const [linkDocument, setLinkDocument] = useState<{ resource: object; value: PDFDocumentProxy } | null>(null);
  const mathMetadata = useRef<{ resource: object; info: Promise<Map<string, unknown> | null> } | null>(null);
  const [linkPage, setLinkPage] = useState<{ source: object; value: PDFPageProxy } | null>(null);
  const [inspectedDocument, setInspectedDocument] = useState<object | null>(null);
  const [inspectedPage, setInspectedPage] = useState<object | null>(null);
  const ratio = asset ? asset.binding.heightPt / asset.binding.widthPt : Math.SQRT2;
  const fitWidth = fitWidthFor(room.width - PADDING * 2 - 2);
  const fitHeight = room.height - PADDING * 2 - 2, entries = stack?.entries;
  const layout = useMemo(() => entries ? stackLayout(stackSizes(entries),
    { zoom, fitWidth, fitHeight, border: BORDER }) : null, [entries, zoom, fitWidth, fitHeight]);
  const fitPageWidth = layout ? layout.fitPageWidth : pageWidthFor(ZOOM_FIT_PAGE, fitWidth, fitHeight, ratio);
  const pageWidth = pageWidthFor(zoom, fitWidth, fitHeight, ratio);
  const [drawnWidth, setDrawnWidth] = useState(0), [covering, setCovering] = useState(false);
  const stacked = !!stack;
  const [rendered, setRendered] = useState<{ source: object } | null>(null), [failed, setFailed] = useState<object | null>(null);
  const pixelRatio = cappedPixelRatio(deviceRatio, drawnWidth, drawnWidth * ratio);
  const [pictures, setPictures] = useState<ReadonlySet<string>>(() => new Set());
  const drawing = useMemo(() => ({ source, width: drawnWidth, pixelRatio, stacked, textLayout: createPdfTextLayoutState() }), [source, drawnWidth, pixelRatio, stacked]);
  const active = useRef<{ resource: typeof resource; drawing: typeof drawing } | null>(null);
  const pageFacts = useRef<PdfTextLayerCompletion<PDFPageProxy, TextContent> & { drawing: object }>({
    drawing, ...createPdfTextLayerCompletion<PDFPageProxy, TextContent>(),
  });
  const touchZooming = usePdfTouchOwner(state => !!container.current && [...state.owners.keys()].some(scope => scope.contains(container.current)));
  const usable = !!asset && !assetError && failed !== drawing && failed !== source && failed !== resource
    && room.width > 0 && room.height > 0 && !touchZooming;
  const settled = usable && pageWidth === drawnWidth && !covering;
  const refitAfterFonts = useCallback(() => refitCompletedPdfTextLayer(pageFacts.current, pageRef.current,
    () => active.current?.resource === resource && active.current.drawing === drawing && pageFacts.current.drawing === drawing,
    (page, content, layer) => {
      const viewport = page.getViewport({ scale: 1 });
      fitCanonicalPdfTextLayer(drawing.textLayout, layer, content, drawnWidth, viewport);
    }), [resource, drawing, drawnWidth]);
  const text = useCanonicalPdfTextBinding({ asset, drawnWidth, pixelRatio, stacked, pageRef, settled, onPdfTextSurface, refitAfterFonts });
  useLayoutEffect(() => {
    const binding = text.binding;
    if (translated || !binding || binding.textLayer.dataset.pdfMathSource === 'metadata'
      || linkDocument?.resource !== resource || linkPage?.source !== source) return;
    let active = true;
    void bindSourceFormulaTex(binding.textLayer, binding.textContent, linkPage.value, pdfjs.OPS,
      () => active && binding.isCurrent()).catch(() => { /* Some PDFs have no usable font data. */ });
    return () => { active = false; };
  }, [translated, text.binding, linkDocument, linkPage, resource, source]);
  const rasterReady = settled && rendered === drawing && failed !== drawing && failed !== resource;
  // Once the actual PDF page dimensions match, the canvas and ink SVG share the same
  // scaled rectangle. Keep the pen (and its pointer capture) live while the first
  // image renders and while the writing bar resizes an already visible page.
  const writable = usable && inspectedDocument === resource && drawnWidth > 0
    && (inspectedPage === source || !!stack && pictures.has(stack.currentId));
  const readable = useRef(textSelection); readable.current = textSelection;
  const currentDrawProof = useRef({ drawing, ready: rasterReady, binding: text.binding }); currentDrawProof.current = { drawing, ready: rasterReady, binding: text.binding };
  const { suppressClick, ...pointerHandlers } = usePdfPointerInput({ inputBundle, pageKey: asset ? `${resourceKey}:${asset.binding.pageId}:${asset.binding.backgroundRevision}` : '',
    enabled: !!asset && room.width > 0, paneRef: container, surfaceRef: surface, pageWidth, drawnWidth, fitWidth, fitPageWidth,
    zoom: pointer.zoom, allowTouch: pointer.allowTouch, allowContinuation: pointer.allowContinuation, onPageSwipe: pointer.onPageSwipe,
    textSelection, inkGesture: pointer.inkGesture, lifetimeKey: pointer.lifetimeKey, glide: !!stack });

  useLayoutEffect(() => {
    active.current = { resource, drawing };
    pageFacts.current = {
      drawing, ...createPdfTextLayerCompletion<PDFPageProxy, TextContent>(),
    };
    const facts = pageFacts.current;
    return () => {
      invalidatePdfTextLayerCompletion(facts);
      if (active.current?.drawing === drawing) active.current = null;
    };
  }, [resource, drawing]);
  const shownPageId = asset?.binding.pageId, widthPageId = useRef(shownPageId);
  useLayoutEffect(() => {
    const another = widthPageId.current !== shownPageId; widthPageId.current = shownPageId;
    if (!room.width || !room.height || touchZooming || drawnWidth === pageWidth) return;
    // Another page has nothing of its own to keep: it is drawn at its own width at once.
    if (!drawnWidth || another) { setDrawnWidth(pageWidth); return; }
    // Keep the last raster during resize, then replace it once the width settles.
    const timer = setTimeout(() => {
      const canvas = pageRef.current?.querySelector('canvas'), snapshot = preview.current;
      if (canvas?.width && snapshot && rendered === drawing) {
        const size = snapshotSize(canvas.width, canvas.height);
        snapshot.width = size.width; snapshot.height = size.height;
        snapshot.getContext('2d')?.drawImage(canvas, 0, 0, size.width, size.height);
        setCovering(true);
      }
      setDrawnWidth(pageWidth);
    }, 150);
    return () => clearTimeout(timer);
  }, [room, touchZooming, drawnWidth, pageWidth, rendered, drawing, shownPageId]);
  const measurementGeneration = layoutRequest.current.generation;
  const pagePictures = neighbours && asset ? asset.pdf.pictures : null;
  // The page is put in its place together with its picture, not only once the page itself has been read again.
  const pictured = !!asset && !!pagePictures?.knows(asset.binding);
  useLayoutEffect(() => {
    // Metadata alone cannot authorize ReaderSession's persistent zoom
    // normalization: inspect the very Document and Page being presented first.
    // These facts survive width/DPR changes, independently of raster/text work.
    if (asset && !assetError && inspectedDocument === resource && (inspectedPage === source || pictured)
      && failed !== drawing && failed !== source && failed !== resource && surface.current?.isConnected
      && room.width > 0 && room.height > 0) {
      const metrics = { fitWidth, fitPageWidth, drawnWidth: pageWidth }; onMetrics(metrics);
      const pane = container.current;
      const binding = text.binding;
      if (pane && onReferenceMeasurement) onReferenceMeasurement({ pane, width: room.width, height: room.height, dpr: deviceRatio, zoom,
        generation: measurementGeneration, isSettled: () => referenceDrawSettled(binding, currentDrawProof.current.binding, currentDrawProof.current.drawing === drawing, currentDrawProof.current.ready), metrics, isCurrent: () => pane.isConnected && container.current === pane
          && layoutRequest.current.generation === measurementGeneration && pane.clientWidth === room.width && pane.clientHeight === room.height
          && (window.devicePixelRatio || 1) === deviceRatio });
    }
  }, [asset, assetError, inspectedDocument, inspectedPage, pictured, failed, drawing, source, resource, room.width, room.height,
    onMetrics, onReferenceMeasurement, fitWidth, fitPageWidth, pageWidth, rasterReady, text.binding, zoom, deviceRatio, measurementGeneration]);
  useLayoutEffect(() => {
    setCovering(false); releaseCanvas(preview.current);
  }, [asset?.binding.pageId, asset?.binding.backgroundRevision, resource]);
  const { onRenderError, onDocumentLoad, onPageLoad, onTextContent, onCanvasRendered, onTextLayerRendered } = text;
  // react-pdf rebuilds its text layer when its callback changes. Keep callbacks
  // fixed for this draw, including while publishing the completed text binding.
  const events = useMemo(() => {
    const current = () => active.current?.resource === resource && active.current.drawing === drawing
      && pageFacts.current.drawing === drawing && !pageFacts.current.invalid;
    const tryCompleteText = () => {
      completePdfTextLayer(pageFacts.current, pageRef.current, current, (page, content, layer) => {
        const viewport = page.getViewport({ scale: 1 });
        fitCanonicalPdfTextLayer(drawing.textLayout, layer, content, drawnWidth, viewport);
        onTextLayerRendered();
      });
    };
    const failure = () => {
      if (current()) {
        invalidatePdfTextLayerCompletion(pageFacts.current);
        setFailed(drawing); onRenderError(); setCovering(false); releaseCanvas(preview.current);
      }
    };
    return {
      failure,
      documentLoaded(document: Parameters<typeof onDocumentLoad>[0]) {
        // Observe real load completion, including a subsequently rejected PDF.
        // The callback stays outside proof admission and callback memo identity.
        if (documentObserver.current) {
          let instance = documentIdentities.current.get(document);
          if (!instance) { instance = Object.freeze({}); documentIdentities.current.set(document, instance); }
          documentObserver.current(Object.freeze({ resourceKey: resource.key, instance, numPages: document.numPages }));
        }
        if (active.current?.resource !== resource || !asset) return;
        try {
          assertCanonicalPdfDocument(asset.binding, asset.metadata, document.numPages);
          // A generated translation can also be opened as a standalone PDF.
          const info = document.getMetadata().then(({ info }) => {
            const custom = (info as { Custom?: unknown }).Custom;
            return custom instanceof Map ? custom : null;
          }).catch(() => null);
          mathMetadata.current = { resource, info };
          setInspectedDocument(resource); setLinkDocument({ resource, value: document }); onDocumentLoad(document);
        }
        catch {
          invalidatePdfTextLayerCompletion(pageFacts.current);
          setInspectedDocument(null); setFailed(resource);
        }
      },
      documentFailed() {
        if (active.current?.resource === resource) {
          invalidatePdfTextLayerCompletion(pageFacts.current);
          setInspectedDocument(null); setFailed(resource);
        }
      },
      pageLoaded(page: PDFPageProxy) {
        if (!current() || !asset) return;
        try {
          assertCanonicalPdfPage(asset.binding, page); setInspectedPage(source); setLinkPage({ source, value: page }); pageFacts.current.page = page;
          onPageLoad(page); tryCompleteText();
        }
        catch { failure(); setInspectedPage(null); setFailed(source); }
      },
      textLoaded(content: TextContent) {
        if (current()) { pageFacts.current.text = content; onTextContent(content); tryCompleteText(); }
      },
      canvasRendered(page: PDFPageProxy) {
        if (!current() || !asset) return;
        try { assertCanonicalPdfPage(asset.binding, page); setRendered(drawing); setCovering(false); releaseCanvas(preview.current); onCanvasRendered(); }
        catch { failure(); setInspectedPage(null); setFailed(source); }
      },
      async textRendered() {
        if (!current()) return;
        const layer = pageRef.current?.querySelector<HTMLElement>('.textLayer');
        const facts = pageFacts.current;
        if (layer && facts.text && !facts.notified && mathMetadata.current?.resource === resource) {
          const custom = await mathMetadata.current.info;
          if (!current() || facts !== pageFacts.current || facts.notified || !facts.text
            || pageRef.current?.querySelector('.textLayer') !== layer) return;
          const number = asset?.binding.pdfPage;
          const order = custom?.get('PapeerOrderV1Page' + number), math = custom?.get('PapeerMathV1Page' + number);
          if (order || math) {
            const ordered = orderTranslatedFormulas(layer, facts.text, order);
            if (ordered !== facts.text) { facts.text = ordered; onTextContent(ordered); }
            bindFormulaTex(layer, ordered, math);
            layer.dataset.pdfMathSource = 'metadata';
          } else if (translated && !Array.from(custom?.keys() ?? []).some(key => key.startsWith('PapeerMathV1Page'))) {
            layer.dataset.pdfMathSource = 'missing';
          }
        }
        recordPdfTextLayerRendered(facts, pageRef.current);
        tryCompleteText();
      },
    };
  }, [drawing, source, resource, asset, translated, drawnWidth, onRenderError, onDocumentLoad, onPageLoad, onTextContent, onCanvasRendered, onTextLayerRendered]);
  const latestEvents = useRef(events); latestEvents.current = events;
  const pdf = asset?.pdf ?? null;
  // One that is open already is there before anything is painted.
  useLayoutEffect(() => {
    if (!pdf) return;
    let live = true;
    if (pdf.document) latestEvents.current.documentLoaded(pdf.document);
    else void pdf.load().then(document => { if (live) latestEvents.current.documentLoaded(document); }, () => { if (live) latestEvents.current.documentFailed(); });
    return () => { live = false; };
  }, [pdf, resource]);
  const error = !!assetError || failed === drawing || failed === source || failed === resource;
  const pageKey = asset ? JSON.stringify([resourceKey, asset.binding, drawnWidth, pixelRatio]) : '';
  const picture = linkDocument?.resource === resource && inspectedDocument === resource ? linkDocument.value : null;
  const beside = useMemo(() => !neighbours || stacked ? NO_PAGES : neighbours.filter(({ background }) => background.kind === 'pdf'
    && background.resourceId === asset?.binding.resourceId && background.sourceRevision === asset.binding.sourceRevision), [neighbours, stacked, asset]);
  usePagePictures({ pictures: pagePictures, document: picture, page: asset?.binding ?? null, neighbours: beside, other: otherSide, ready: rasterReady,
    pageRef, paneRef: container, widthOf: value => pageWidthFor(zoom, fitWidth, fitHeight, value), deviceRatio });
  const reading = asset && picture && drawnWidth > 0 && <div className={stack ? 'relative border border-transparent' : 'relative border border-black/5 bg-white shadow-paper'}
    style={{ width: drawnWidth + 2, height: drawnWidth * ratio + 2, zoom: pageWidth === drawnWidth ? undefined : pageWidth / drawnWidth }}>
    <div ref={surface} data-pdf-surface className="relative" style={{ width: drawnWidth, height: drawnWidth * ratio }}>
    <PdfPage key={pageKey} pdf={picture} pageNumber={asset.binding.pdfPage} width={drawnWidth} devicePixelRatio={pixelRatio}
      inputRef={pageRef} renderTextLayer renderAnnotationLayer={false}
      className={stack ? '[&_.textLayer]:select-text bg-transparent!' : '[&_.textLayer]:select-text'}
      onLoadSuccess={events.pageLoaded} onGetTextSuccess={events.textLoaded}
      onRenderSuccess={events.canvasRendered} onRenderError={events.failure} onLoadError={events.failure}
      onRenderTextLayerSuccess={events.textRendered} onRenderTextLayerError={events.failure} onGetTextError={events.failure}
      loading={<div style={{ width: drawnWidth, height: drawnWidth * ratio }} />} />
    {pagePictures && rendered?.source !== source && <PagePicture key={`picture:${pageKey}`} pictures={pagePictures} pdfPage={asset.binding.pdfPage} width={drawnWidth} height={drawnWidth * ratio} />}
    <canvas ref={attachPreview} hidden={!covering} className="pointer-events-none absolute inset-0" style={{ width: drawnWidth, height: drawnWidth * ratio }} />
    {links && linkDocument?.resource === resource && linkPage?.source === source && rasterReady && <CanonicalPdfLinks key={`links:${pageKey}`} document={linkDocument.value} page={linkPage.value} {...links} />}
    <div className="pointer-events-none absolute inset-0 [&>div]:inset-0 [&>svg]:inset-0" style={{ width: drawnWidth, height: drawnWidth * ratio }}>
      {renderOverlay({ ratio, rasterReady, writable })}
    </div>
    </div>
  </div>;
  return <div ref={attachPane} data-pdf-scroller data-canonical-input={inputBundle.kind} data-rendered={rasterReady ? 'true' : 'false'}
    data-managed-pdf-text-selection={textSelection ? '' : undefined}
    className={`pdf h-full min-h-0 min-w-0 w-full bg-reader-bg [scrollbar-gutter:stable] [touch-action:none] [overflow-anchor:none] ${scrollsSideways(zoom, layout ? layout.width - BORDER * 2 : pageWidth, room.width - PADDING * 2) ? 'overflow-auto' : 'overflow-y-auto overflow-x-hidden'}`}
    {...pointerHandlers} onPointerDownCapture={pointer.activate} onFocusCapture={pointer.activate}
    onClickCapture={event => { if (event.detail !== 0 && suppressClick()) { event.preventDefault(); event.stopPropagation(); } }}>
    {textSelectionOverlay}
    {error ? <div role="alert" className="flex flex-col items-center gap-3 p-8 text-center">PDFを確認できません。注釈は保持しています。<button type="button" onClick={retryAsset}>PDFを再取得</button></div>
      : !asset ? <p role="status" className="p-8 text-center text-muted-foreground">{waiting || 'PDFを読み込んでいます…'}</p>
      : <div className="w-fit min-w-full" style={{ padding: PADDING }}>
        <div key={resourceKey} className="mx-auto w-fit">
          {!picture ? <p role="status">PDFを読み込んでいます…</p> : !stack || !layout ? reading : drawnWidth > 0 && <PageStack stack={stack} layout={layout} border={BORDER} paneRef={container}
            ready={{ write: writable, read: () => readable.current?.available() === true }}
            renderPage={(page, box, current) => <div className="relative h-full w-full border border-black/5 bg-white shadow-paper">
              {(!current || !rasterReady) && <StackedPdfCanvas document={picture} page={page} width={box.pageWidth} pixelRatio={deviceRatio}
                onDrawn={drawn => setPictures(previous => { if (previous.has(box.id) === drawn) return previous;
                  const next = new Set(previous); if (drawn) next.add(box.id); else next.delete(box.id); return next; })} />}
              {!current && renderStacked?.(page)}
            </div>}>{reading}</PageStack>}
        </div>
      </div>}
  </div>;
}
