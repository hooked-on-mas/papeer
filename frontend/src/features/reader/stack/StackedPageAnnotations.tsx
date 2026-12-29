import { memo } from 'react';
import type { Page } from '../../../runtime/edits/contracts';
import type { PdfSearchHit } from '../pdf/pdfTextSearch';
import { CanonicalPageAnnotations } from '../annotations/CanonicalPageAnnotations';

/** Where a search has found the words on a page. */
export function PdfSearchHitMarks({ page, hit }: { page: Page; hit: PdfSearchHit | null }) {
  if (hit?.pageId !== page.id || hit.backgroundRevision !== page.backgroundRevision) return null;
  return <>{hit.rects?.map((rect, index) =>
    <div key={index} data-pdf-search-hit="" className="pointer-events-none absolute bg-yellow-400/40" style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }} />)}</>;
}

/** What is written on a page that is only being looked at. Drawn again only when it has changed. */
export const StackedPageAnnotations = memo(function StackedPageAnnotations({ page, visible, hit }: { page: Page; visible: boolean; hit: PdfSearchHit | null }) {
  return <>
    <PdfSearchHitMarks page={page} hit={hit} />
    {visible && <CanonicalPageAnnotations page={page} includeInk />}
  </>;
}, (before, after) => before.visible === after.visible && before.hit === after.hit && before.page.id === after.page.id
  && before.page.backgroundRevision === after.page.backgroundRevision && before.page.annotations === after.page.annotations);
