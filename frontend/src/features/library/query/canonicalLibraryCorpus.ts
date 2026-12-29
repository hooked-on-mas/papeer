import type { LibraryItem, Page } from '../../../runtime/edits/contracts.ts';
import type { ContentRepository, StoredResource } from '../../../runtime/edits/ports.ts';
import { openDocumentHeads, type DocumentHeads } from '../../../runtime/edits/documentHeads.ts';
import { resourceHash } from '../../../runtime/edits/contentPublication.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import type { LibraryCorpusEntry, LibraryCorpusPlace, LibraryCorpusPort, LibraryCorpusSegment } from './LibraryQuerySession.ts';

export interface PdfTextStore {
  read(sha: string): Promise<ReadonlyMap<number, string> | undefined>;
  write(sha: string, pages: ReadonlyMap<number, string>): Promise<void>;
}
export type LibraryPdfTextExtractor = (resource: StoredResource, pages: readonly number[], signal: AbortSignal) => Promise<ReadonlyMap<number, string>>;
const annotationText = (page: Page) => page.annotations.map(annotation => annotation.kind === 'ink'
  ? annotation.geometry.kind === 'text' ? annotation.geometry.text : ''
  : `${annotation.text}\n${annotation.quote ?? ''}`).join('\n');

/** The text of PDFs, by file and content. Taking it out of a library of papers again for every word typed took many seconds. */
// Keep a bounded working set across successive words. A long sequential pass
// must not evict the first (recent) papers before the next search reaches them.
type TextCache = { entries: Map<string, ReadonlyMap<number, string>>; chars: number };
const pdfTexts = new WeakMap<object, TextCache>();
const MAX_CACHED_CHARS = 6_000_000;
function rememberText(texts: TextCache, key: string, pages: ReadonlyMap<number, string>) {
  if (texts.entries.size >= 256 || texts.entries.has(key)) return;
  let total = texts.chars;
  for (const text of pages.values()) {
    total += text.length;
    if (total > MAX_CACHED_CHARS) return;
  }
  texts.entries.set(key, pages); texts.chars = total;
}
const pdfFiles = (read: DocumentHeads): [string, string][] => {
  const resources = new Map<string, string>();
  for (const snapshot of read.snapshots) if (snapshot?.kind === 'document') for (const page of [...snapshot.pages, ...(snapshot.translation?.pages ?? [])])
    if (page.background.kind === 'pdf') resources.set(page.background.resourceId, page.background.sourceRevision);
  return [...resources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
};

/** Saved, locally available content only. No Drive, network index, editor acquisition or invented OCR. */
export function createCanonicalLibraryCorpus(repository: Pick<ContentRepository, 'scope' | 'read'> & Partial<Pick<ContentRepository, 'readResource' | 'resourceMetadata' | 'arrivals' | 'contentStamps'>>,
  extractPdf?: LibraryPdfTextExtractor, store?: PdfTextStore, recent?: () => readonly string[]): LibraryCorpusPort {
  // The description of a stored file never changes. One that was not there is asked for again.
  const described = new Map<string, unknown>(), files = new WeakMap<DocumentHeads, [string, string][]>();
  const collectRevision = (signal: AbortSignal) => {
    // Files still arriving would otherwise start a search over with each of them. It takes them in once they are all here.
    const arrivals = repository.arrivals?.getSnapshot(), settled = arrivals?.missing.size && !arrivals.active.size ? arrivals.missing : undefined;
    const revisions: Record<string, unknown> = { files: arrivals?.active.size ? 'arriving' : '' };
    const add = async (item: LibraryItem, open: Awaited<ReturnType<typeof openDocumentHeads>>) => {
      try {
        const read = await open(item.id); signal.throwIfAborted();
        if (read.libraryId !== repository.scope.libraryId || read.root.id !== item.id) throw new Error('library-corpus-scope');
        const resources = files.get(read) ?? pdfFiles(read), available: unknown[] = []; files.set(read, resources);
        for (const [id, expectedHash] of resources) {
          const metadata = described.get(id) ?? await repository.resourceMetadata?.(id); signal.throwIfAborted();
          if (metadata) described.set(id, metadata);
          available.push([id, expectedHash, metadata ?? null, ...(settled?.has(id) ? ['not-here'] : [])]);
        }
        revisions[item.id] = [read.root.version, [...read.heads].sort(), [...read.waiting].sort(), available];
        return read;
      } catch { signal.throwIfAborted(); revisions[item.id] = 'missing'; }
    };
    return { add, finish: () => canonicalJson(revisions) };
  };
  const readItems = async (items: readonly LibraryItem[], signal: AbortSignal, report?: (entry: LibraryCorpusEntry) => void,
    revision?: ReturnType<typeof collectRevision>) => {
    const result: LibraryCorpusEntry[] = [];
    const emit = (entry: LibraryCorpusEntry) => { if (report) report(entry); else result.push(entry); };
    // Resources are shared only within this generation, never across scope or source revision changes.
    const pdfText = new Map<string, Promise<ReadonlyMap<number, string>>>(), open = await openDocumentHeads(repository);
    let taken = pdfTexts.get(repository); if (!taken) pdfTexts.set(repository, taken = { entries: new Map(), chars: 0 });
    const texts = taken;
    for (const item of items) {
      signal.throwIfAborted();
      if (item.kind === 'attachment') { emit({ itemId: item.id, text: '', status: 'unsupported' }); continue; }
      const text: string[] = [], segments: LibraryCorpusSegment[] = []; let complete = true, available = false;
      // The text keeps the match semantics; the segments only remember where each piece came from, for excerpts.
      const add = (value: string, kind: LibraryCorpusSegment['kind'], place?: LibraryCorpusPlace) => {
        text.push(value); if (value) segments.push({ text: value, kind, ...(place ? { place } : {}) });
      };
      try {
        const read = revision ? await revision.add(item, open) : await open(item.id); signal.throwIfAborted();
        if (!read || read.libraryId !== repository.scope.libraryId || read.root.id !== item.id) throw new Error('library-corpus-scope');
        if (!read.heads.length || read.waiting.length) complete = false;
        for (const snapshot of read.snapshots) {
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
                const before = texts.entries.get(key); if (before) return before;
                if (store && !repository.arrivals?.getSnapshot().missing.has(background.resourceId)) {
                  const metadata = described.get(background.resourceId) ?? await repository.resourceMetadata?.(background.resourceId);
                  if (metadata && typeof metadata === 'object' && 'sha256' in metadata && metadata.sha256 === background.sourceRevision) {
                    const saved = await store.read(background.sourceRevision).catch(() => undefined);
                    signal.throwIfAborted();
                    if (saved) { rememberText(texts, key, saved); return saved; }
                  }
                }
                const resource = await repository.readResource?.(background.resourceId, { wait: false }); signal.throwIfAborted();
                if (!resource || resource.metadata.id !== background.resourceId || resource.metadata.sha256 !== background.sourceRevision
                  || resource.metadata.mediaType !== 'application/pdf' || resource.metadata.byteLength !== resource.bytes.length
                  || await resourceHash(resource.bytes) !== background.sourceRevision) throw new Error('library-corpus-resource');
                // Extract each physical page once so another logical page/head can safely reuse this resource.
                if (!extractPdf) throw new Error('library-corpus-pdf-extractor-unavailable');
                const text = await extractPdf(resource, (resource.metadata.pdfPages ?? []).map((_, index) => index + 1), signal);
                signal.throwIfAborted();
                if (store) await store.write(background.sourceRevision, text).catch(() => undefined);
                rememberText(texts, key, text);
                return text;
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
      if (store) pdfText.clear(); // Do not retain a second copy of an entire library in a streaming search.
      emit({ itemId: item.id, text: text.join('\n'), segments, status: !available ? 'missing' : complete ? 'complete' : 'partial' });
    }
    return result;
  };
  return {
    read: readItems,
    async scan(items, signal, report) {
      const revision = collectRevision(signal);
      const priority = new Map(recent?.().map((id, index) => [id, index]));
      const order = priority.size ? [...items].sort((a, b) => (priority.get(a.id) ?? priority.size) - (priority.get(b.id) ?? priority.size)) : items;
      await readItems(order, signal, report, revision);
      return revision.finish();
    },
    async revision(items, signal) {
      const revision = collectRevision(signal), open = await openDocumentHeads(repository);
      for (const item of items) {
        signal.throwIfAborted();
        if (item.kind !== 'attachment') await revision.add(item, open);
      }
      return revision.finish();
    },
  };
}
