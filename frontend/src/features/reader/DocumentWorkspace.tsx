import { useEffect, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import type { DocumentLibraryView } from './DocumentLibraryConnection';
import { ReaderWorkspace } from './ReaderWorkspace';
import { SurfaceGestureGate } from './input/surfaceGestureGate';
import { hasOtherPdfPointerContact, hasPdfPointerContact, isPdfPointerDraining } from './input/usePdfPointerInput';
import { DocumentReferenceSurface } from './reference/DocumentReferenceSurface';
import { CanonicalPdfOutline } from './pdf/CanonicalPdfOutline';
import { ReaderBackPill } from './navigation/ReaderBackPill';

/** One editor is placed in either column. A reference borrows only its read model. */
export function DocumentWorkspace({ view, renderSurface }: { view: DocumentLibraryView; renderSurface(view: DocumentLibraryView): ReactNode }) {
  const current = useRef(view); current.current = view;
  const gate = useRef(new SurfaceGestureGate()), suppressClick = useRef(false);
  useEffect(() => {
    const stop = (event: PointerEvent) => { event.preventDefault(); event.stopPropagation(); };
    const down = (event: PointerEvent) => {
      const root = current.current.rootRef.current;
      const target = event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
      if (!root || !target || target.closest('[data-reader-root]') !== root || !root.contains(target)) return;
      if (gate.current.down(event.pointerId)) stop(event);
      else suppressClick.current = false;
    };
    const move = (event: PointerEvent) => { if (gate.current.owns(event.pointerId)) stop(event); };
    const end = (event: PointerEvent) => {
      if (!gate.current.end(event.pointerId)) return;
      stop(event);
      const root = current.current.rootRef.current;
      queueMicrotask(() => {
        // Complete only the already-accepted activation handoff once its whole
        // consumed column and the shared raw inventory have physically ended.
        if (root?.isConnected && current.current.rootRef.current === root && !gate.current.active
          && !hasPdfPointerContact(root) && !isPdfPointerDraining(root)) current.current.editor.activate();
      });
    };
    const clear = () => { gate.current.clear(); suppressClick.current = false; };
    window.addEventListener('pointerdown', down, { capture: true, passive: false });
    window.addEventListener('pointermove', move, { capture: true, passive: false });
    window.addEventListener('pointerup', end, { capture: true, passive: false });
    window.addEventListener('pointercancel', end, { capture: true, passive: false });
    window.addEventListener('pagehide', clear);
    window.addEventListener('blur', clear);
    return () => {
      clear(); window.removeEventListener('pointerdown', down, true); window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true); window.removeEventListener('pointercancel', end, true);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('blur', clear);
    };
  }, []);
  const displayed = view.display === 'split' ? ['original', 'translated'] as const : [view.display];
  const panes = <div className="grid h-full min-h-0 min-w-0 flex-1" data-document-display={view.display}
    style={{ gridTemplateColumns: view.display === 'split' ? 'minmax(0, 1fr) minmax(0, 1fr)' : 'minmax(0, 1fr)' }}
    onClickCapture={event => { if (event.detail !== 0 && suppressClick.current) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false; } }}
    onKeyDownCapture={() => { suppressClick.current = false; }}>
    {displayed.map(surface => <DocumentSurface key={surface} view={view} surface={surface} renderSurface={renderSurface}
      gate={gate} suppressClick={suppressClick} />)}
  </div>;
  const backPill = !view.loading && view.pageCount > 0
    ? <ReaderBackPill key={view.documentId} back={view.back} pageNumber={view.pageIndex + 1} goBack={view.goBack} /> : null;
  // The back button sits over the pages, never over the outline.
  const resume = view.resumeReading;
  const reading = <div className="relative flex h-full min-h-0 min-w-0 flex-1">{panes}{backPill}
    {resume && <div className="absolute inset-x-2 bottom-4 z-20 mx-auto flex w-fit max-w-full items-center gap-2 rounded-lg bg-popover py-1 pr-1 pl-3 text-xs text-popover-foreground shadow-float">
      <span>{resume.mark.device}で{resume.mark.surface === 'translated' ? '訳文の' : ''}{resume.mark.number}ページまで読みました</span>
      <button type="button" className="min-h-8 shrink-0 rounded-md bg-primary px-3 font-medium text-primary-foreground touch:min-h-10" onClick={resume.open}>続きから読む</button>
      <button type="button" aria-label="続きの案内を閉じる" className="size-8 shrink-0 text-lg touch:size-10" onClick={resume.dismiss}>×</button>
    </div>}
  </div>;
  const editor = view.kind === 'pdf' ? <div className="flex h-full min-h-0 min-w-0">
    <CanonicalPdfOutline asset={view.pdfSearch.asset} pages={view.pdfSearch.pages} currentPageId={view.pdfSearch.currentPageId} resources={view.pdfSearch.resources}
      navigate={hit => { view.pdfSearch.clear(); return view.pdfSearch.navigate(hit); }} />
    {reading}
  </div> : reading;
  return <ReaderWorkspace placement={view.placement} editor={editor} reference={<section data-reader-reference tabIndex={0}
    aria-label="参照ページ" className="h-full min-h-0 min-w-0">{view.reference.status === 'ready'
      ? <DocumentReferenceSurface view={view.reference.view} /> : <div role="status">{view.reference.reason}</div>}</section>} />;
}

/** A mouse press on the pane's own scrollbar: it moves the pages and presses nothing. */
function onScrollbar({ target, nativeEvent: { offsetX, offsetY } }: ReactMouseEvent): boolean {
  return target instanceof HTMLElement && target.hasAttribute('data-pdf-scroller') && (offsetX >= target.clientWidth || offsetY >= target.clientHeight);
}

function DocumentSurface({ view, surface, renderSurface, gate, suppressClick }: {
  view: DocumentLibraryView; surface: 'original' | 'translated'; renderSurface(view: DocumentLibraryView): ReactNode;
  gate: RefObject<SurfaceGestureGate>; suppressClick: RefObject<boolean>;
}) {
  const readonlyScope = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const pane = view.surfaces[surface], label = surface === 'original' ? '原文' : '訳文';
  /** The other side of 左右 with 縦に続けて表示 scrolls by itself, and the side being read with it. */
  const scrolls = !pane.active && !!pane.stack;
  const activation = useRef({ active: pane.active, scrolls, activate: view.activateSurface });
  activation.current = { active: pane.active, scrolls, activate: view.activateSurface };
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const wheel = (event: WheelEvent) => {
      if (activation.current.active || activation.current.scrolls) return;
      // A non-passive native capture listener runs before the reader's zoom/page wheel handler.
      event.preventDefault(); event.stopImmediatePropagation();
      activation.current.activate(surface);
    };
    section.addEventListener('wheel', wheel, { capture: true, passive: false });
    return () => { section.removeEventListener('wheel', wheel, true); };
  }, [surface]);
  useLayoutEffect(() => {
    if (pane.active && document.activeElement === sectionRef.current)
      pane.editor.scopeRef.current?.querySelector<HTMLElement>('textarea,[contenteditable="true"],[tabindex="0"]')?.focus({ preventScroll: true });
  }, [pane.active, pane.editor.scopeRef]);
  const resolved: DocumentLibraryView = { ...view, ...pane, activeSurface: surface, editable: pane.active && pane.editable,
    annotation: pane.active ? pane.annotation : { ...pane.annotation, available: false, cancelAllowed: false, draft: null }, editor: pane.active ? pane.editor : {
    ...pane.editor, tool: 'select', scopeRef: readonlyScope, activate: scrolls ? () => {} : pane.editor.deactivate,
  } };
  return <section ref={sectionRef} tabIndex={pane.active ? -1 : 0} className="relative min-h-0 min-w-0 overflow-hidden" aria-label={`${label}の表示`}
    data-reader-surface={surface} data-active-surface={pane.active ? 'true' : 'false'}
    onPointerDownCapture={event => {
      if (pane.active) return;
      // A finger scrolls; PageStack hears of a tap. Its click is not for what happens to be under it.
      if (scrolls && event.pointerType === 'touch' && event.currentTarget.querySelector('[data-page-stack]')) { suppressClick.current = true; return; }
      if (scrolls && onScrollbar(event)) return;
      if (scrolls && event.target instanceof Element && event.target.closest('[data-missing-page]')) { event.preventDefault(); event.stopPropagation(); return; }
      if (isPdfPointerDraining(view.rootRef.current) || hasOtherPdfPointerContact(view.rootRef.current, event.pointerId)) {
        event.preventDefault(); event.stopPropagation(); return;
      }
      gate.current.begin(event.pointerId); suppressClick.current = true;
      event.preventDefault(); event.stopPropagation();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Window listeners cover detached/canceled pointers. */ }
      view.activateSurface(surface, { kind: 'pointer', pointerId: event.pointerId, target: event.target });
    }} onMouseDownCapture={event => { if (scrolls && !onScrollbar(event)) event.preventDefault(); /* A touch that only scrolled or stopped the pages must not focus this side. */ }}
    onFocusCapture={event => {
      if (!pane.active) {
        event.stopPropagation();
        if (!view.activateSurface(surface, { kind: 'keyboard' })) {
          const target = event.target as EventTarget;
          if (target instanceof HTMLElement || target instanceof SVGElement) target.blur();
          view.editor.scopeRef.current?.querySelector<HTMLElement>('textarea,[contenteditable="true"],[tabindex="0"]')?.focus({ preventScroll: true });
        }
      }
    }}>
    {/* In 左右, the side that pens and notes go to is marked; tapping the other side moves them there. */}
    {view.display === 'split' && <span title={pane.active ? `書き込みは${label}に入ります` : `押すと${label}に書き込めます`}
      className={`pointer-events-none absolute top-1.5 right-2 z-20 rounded-full px-2.5 py-0.5 text-xs ${pane.active ? 'bg-primary text-primary-foreground' : 'bg-card/90 text-muted-foreground'}`}>
      {label}
    </span>}
    {pane.status === 'ready' ? renderSurface(resolved) : <UnavailableSurface surface={surface} status={pane.status} />}
  </section>;
}

function UnavailableSurface({ surface, status }: { surface: 'original' | 'translated'; status: 'missing' | 'ambiguous' }) {
  return <div role="status" className="flex h-full flex-col items-center justify-center gap-2 bg-reader-bg p-6 text-center">
    <span>{status === 'ambiguous' ? '対応する訳文が複数あるため、このページは表示できません。'
      : surface === 'translated' ? 'このページの訳文はまだありません。' : '表示するページがありません。'}</span>
    {status === 'missing' && surface === 'translated' && <span className="text-xs text-muted-foreground">
      PC版の「翻訳・要約」で作るか、右上の「…」→「訳文PDFを取り込む」で追加できます。
    </span>}
  </div>;
}
