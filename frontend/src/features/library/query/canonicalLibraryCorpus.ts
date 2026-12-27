import type { Page } from '../../../runtime/edits/contracts.ts';
import type { ContentRepository, StoredResource } from '../../../runtime/edits/ports.ts';
import { EditGraph } from '../../../runtime/edits/editGraph.ts';
import { resourceHash } from '../../../runtime/edits/contentPublication.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import type { LibraryCorpusEntry, LibraryCorpusPlace, LibraryCorpusPort, LibraryCorpusSegment } from './LibraryQuerySession.ts';

export type LibraryPdfTextExtractor = (resource: StoredResource, pages: readonly number[], signal: AbortSignal) => Promise<ReadonlyMap<number, string>>;
const annotationText = (page: Page) => page.annotations.map(annotation => annotation.kind === 'ink'
  ? annotation.geometry.kind === 'text' ? annotation.geometry.text : ''
  : `${annotation.text}\n${annotation.quote ?? ''}`).join('\n');

/** Saved, locally available content only. No Drive, network index, editor acquisition or invented OCR. */
export function createCanonicalLibraryCorpus(repository: Pick<ContentRepository, 'scope' | 'read'> & Partial<Pick<ContentRepository, 'readResource' | 'resourceMetadata' | 'arrivals'>>,
  extractPdf?: LibraryPdfTextExtractor): LibraryCorpusPort {
  return { async revision(items, signal) {
    // Files still arriving would otherwise start a search over with each of them. It takes them in once they are all here.
    const arrivals = repository.arrivals?.getSnapshot(), settled = arrivals?.missing.size && !arrivals.active.size ? arrivals.missing : undefined;
    const revisions: unknown[] = [arrivals?.active.size ? 'arriving' : ''];
    for (const item of items) {
      signal.throwIfAborted(); if (item.kind === 'attachment') continue;
      try {
        const read = await repository.read(item.id); signal.throwIfAborted();
        if (read.checkpoint.libraryId !== repository.scope.libraryId || read.checkpoint.root.id !== item.id) throw new Error('library-corpus-scope');
        const graph = new EditGraph(read.checkpoint), resources = new Map<string, string>();
        for (const head of read.heads) {
          const snapshot = graph.snapshot(head); if (snapshot?.kind !== 'document') continue;
          for (const page of [...snapshot.pages, ...(snapshot.translation?.pages ?? [])]) {
            if (page.background.kind === 'pdf') resources.set(page.background.resourceId, page.background.sourceRevision);
          }
        }
        const available: unknown[] = [];
        for (const [id, expectedHash] of [...resources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
          const metadata = await repository.resourceMetadata?.(id); signal.throwIfAborted();
          available.push([id, expectedHash, metadata ?? null, ...(settled?.has(id) ? ['not-here'] : [])]);
        }
        revisions.push([item.id, read.checkpoint.root.version, [...read.heads].sort(), [...read.waiting].sort(), available]);
      } catch { signal.throwIfAborted(); revisions.push([item.id, 'missing']); }
    }
    return canonicalJson(revisions);
  }, async read(items, signal) {
    const result: LibraryCorpusEntry[] = [];
    // Resources are shared only within this generation, never across scope or source revision changes.
    const pdfText = new Map<string, Promise<ReadonlyMap<number, string>>>();
    for (const item of items) {
      signal.throwIfAborted();
      if (item.kind === 'attachment') { result.push({ itemId: item.id, text: '', status: 'unsupported' }); continue; }
      const text: string[] = [], segments: LibraryCorpusSegment[] = []; let complete = true, available = false;
      // The text keeps the match semantics; the segments only remember where each piece came from, for excerpts.
      const add = (value: string, kind: LibraryCorpusSegment['kind'], place?: LibraryCorpusPlace) => {
        text.push(value); if (value) segments.push({ text: value, kind, ...(place ? { place } : {}) });
      };
      try {
        const read = await repository.read(item.id); signal.throwIfAborted();
        if (read.checkpoint.libraryId !== repository.scope.libraryId || read.checkpoint.root.id !== item.id) throw new Error('library-corpus-scope');
        const graph = new EditGraph(read.checkpoint);
        if (!read.heads.length || read.waiting.length) complete = false;
        for (const head of read.heads) {
          const snapshot = graph.snapshot(head);
          if (snapshot?.kind === 'markdown' && item.kind === 'markdown') { add(snapshot.content, 'note'); available = true; continue; }
          if (snapshot?.kind !== 'document' || !['pdf', 'notebook'].includes(item.kind)) { complete = false; continue; }
          available = true;
          const pages = [...snapshot.pages, ...(snapshot.translation?.pages ?? [])];
          for (const [pageIndex, page] of pages.entries()) {
            const original = pageIndex < snapshot.pages.length;
            const place: LibraryCorpusPlace = { pageId: page.id, backgroundRevision: page.backgroundRevision,
              surface: original ? 'original' : 'translated', number: original ? pageIndex + 1 : pageIndex - snapshot.pages.length + 1 };
            signal.throwIfAborted(); add(annotationText(page), 'annotation', place);
            const background = page.background; if (background.kind !== 'pdf') continue;
            const key = `${background.resourceId}:${background.sourceRevision}`;
            let pending = pdfText.get(key);
            if (!pending) {
              pending = (async () => {
                const resource = await repository.readResource?.(background.resourceId, { wait: false }); signal.throwIfAborted();
                if (!resource || resource.metadata.id !== background.resourceId || resource.metadata.sha256 !== background.sourceRevision
                  || resource.metadata.mediaType !== 'application/pdf' || resource.metadata.byteLength !== resource.bytes.length
                  || await resourceHash(resource.bytes) !== background.sourceRevision) throw new Error('library-corpus-resource');
                // Extract each physical page once so another logical page/head can safely reuse this resource.
                if (!extractPdf) throw new Error('library-corpus-pdf-extractor-unavailable');
                return extractPdf(resource, (resource.metadata.pdfPages ?? []).map((_, index) => index + 1), signal);
              })();
              pdfText.set(key, pending);
            }
            try {
              const body = (await pending).get(background.pdfPage); signal.throwIfAborted();
              if (body === undefined) complete = false; else add(body, 'body', place);
            } catch { signal.throwIfAborted(); complete = false; }
          }
        }
      } catch { signal.throwIfAborted(); complete = false; }
      result.push({ itemId: item.id, text: text.join('\n'), segments, status: !available ? 'missing' : complete ? 'complete' : 'partial' });
    }
    return result;
  } };
}
