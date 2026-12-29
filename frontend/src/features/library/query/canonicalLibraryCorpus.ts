import type { LibraryItem, Page } from '../../../runtime/edits/contracts.ts';
import type { ContentRepository, StoredResource } from '../../../runtime/edits/ports.ts';
import { openDocumentHeads, type DocumentHeads } from '../../../runtime/edits/documentHeads.ts';
import { resourceHash } from '../../../runtime/edits/contentPublication.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import type { LibraryCorpusEntry, LibraryCorpusPlace, LibraryCorpusPort, LibraryCorpusSegment, ReuseResult } from './LibraryQuerySession.ts';
import { PdfTextCache, type PdfTextStore } from './pdfTextCache.ts';
export type { PdfTextStore } from './pdfTextCache.ts';

export type IdleExtraction = { pause(): Promise<void>; pages: Map<number, string> };
export type LibraryPdfTextExtractor = (resource: StoredResource, pages: readonly number[], signal: AbortSignal,
  idle?: IdleExtraction) => Promise<ReadonlyMap<number, string>>;
const annotationText = (page: Page) => page.annotations.map(annotation => annotation.kind === 'ink'
  ? annotation.geometry.kind === 'text' ? annotation.geometry.text : ''
  : `${annotation.text}\n${annotation.quote ?? ''}`).join('\n');

const pdfTexts = new WeakMap<object, PdfTextCache>();
type Preparation = {
  prepare(items: readonly LibraryItem[], signal: AbortSignal, pause: () => Promise<void>, touch: boolean): Promise<number>;
};
const pdfFiles = (read: DocumentHeads): [string, string][] => {
  const resources = new Map<string, string>();
  for (const snapshot of read.snapshots) if (snapshot?.kind === 'document') for (const page of [...snapshot.pages, ...(snapshot.translation?.pages ?? [])])
    if (page.background.kind === 'pdf') resources.set(page.background.resourceId, page.background.sourceRevision);
  return [...resources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
};

/** Saved, locally available content only. No Drive, network index, editor acquisition or invented OCR. */
export function createCanonicalLibraryCorpus(repository: Pick<ContentRepository, 'scope' | 'read'> & Partial<Pick<ContentRepository, 'readResource' | 'resourceMetadata' | 'arrivals' | 'contentStamps'>>,
  extractPdf?: LibraryPdfTextExtractor, store?: PdfTextStore, recent?: () => readonly string[]): LibraryCorpusPort & Preparation {
  // The description of a stored file never changes. One that was not there is asked for again.
  const described = new Map<string, unknown>(), files = new WeakMap<DocumentHeads, [string, string][]>();
  // LibrarySession first installs a metadata-only reader, then the scoped adapter supplies the real store.
  const existing = pdfTexts.get(repository);
  const cache = existing && existing.store === store ? existing : new PdfTextCache(store);
  pdfTexts.set(repository, cache);
  let partial: { sha: string; pages: Map<number, string> } | undefined;
  const resourcesOf = (read: DocumentHeads) => {
    let found = files.get(read);
    if (!found) files.set(read, found = pdfFiles(read));
    return found;
  };
  const extract = async (id: string, sha: string, signal: AbortSignal, pause?: () => Promise<void>) => {
    if (!extractPdf) throw new Error('library-corpus-pdf-extractor-unavailable');
    const resource = await repository.readResource?.(id, { wait: false });
    signal.throwIfAborted();
    if (!resource || resource.metadata.id !== id || resource.metadata.sha256 !== sha
      || resource.metadata.mediaType !== 'application/pdf' || resource.metadata.byteLength !== resource.bytes.length
      || await resourceHash(resource.bytes) !== sha) throw new Error('library-corpus-resource');
    signal.throwIfAborted();
    if (pause && partial?.sha !== sha) partial = { sha, pages: new Map() };
    const idle = pause && partial ? { pause, pages: partial.pages } : undefined;
    const text = await extractPdf(resource, (resource.metadata.pdfPages ?? []).map((_, index) => index + 1), signal, idle);
    signal.throwIfAborted();
    if (partial?.sha === sha) partial = undefined;
    await cache.save(id + ':' + sha, sha, text);
    return text;
  };
  // Inspect only file identities first. A new annotation or a reordered page cannot change PDF text.
  const prepare: Preparation['prepare'] = async (items, signal, pause, touch) => {
    if (!store || !extractPdf || cache.retryIn) return cache.retryIn;
    const saved = await cache.keys();
    if (!saved) return cache.retryIn;
    signal.throwIfAborted();
    const open = await openDocumentHeads(repository, signal);
    const live = new Set<string>(), hot = new Set<string>(), recentIds = new Set(recent?.());
    const todo = new Map<string, string>();
    let checked = 0;
    for (const item of items) {
      if (item.kind !== 'pdf' && item.kind !== 'notebook') continue;
      signal.throwIfAborted();
      const read = await open(item.id).catch(() => undefined);
      signal.throwIfAborted();
      if (!read || read.libraryId !== repository.scope.libraryId || read.root.id !== item.id) continue;
      // Yield frequently for new heads, but skip most waits for previously inspected identities.
      checked += files.has(read) ? 1 : 16;
      if (checked >= 100) { checked = 0; await pause(); }
      for (const [id, sha] of resourcesOf(read)) {
        live.add(sha);
        if (recentIds.has(item.id)) hot.add(sha);
        if (!saved.has(sha) && !repository.arrivals?.getSnapshot().missing.has(id)) todo.set(sha, id);
      }
    }
    signal.throwIfAborted();
    if (partial && (!live.has(partial.sha) || saved.has(partial.sha))) partial = undefined;
    await cache.maintain(saved, live, hot, signal);
    if (cache.paused) return cache.retryIn;
    // Most recently opened first, then newly added files (at the end of the catalog).
    const queue = [...todo].reverse().sort(([a], [b]) => Number(hot.has(b)) - Number(hot.has(a)));
    for (const [sha, id] of queue) {
      if (saved.has(sha) || cache.wasTrimmed(sha)) continue;
      await pause();
      try {
        const metadata = await repository.resourceMetadata?.(id);
        signal.throwIfAborted();
        // Avoid a large read and byte copy while someone is reading. Larger files are searched on demand.
        if (!metadata || metadata.sha256 !== sha || metadata.byteLength > (touch ? 16 : 48) * 1024 * 1024) continue;
        await extract(id, sha, signal, pause);
        if (cache.paused) return cache.retryIn || 5000;
      } catch { signal.throwIfAborted(); partial = undefined; }
    }
    return 0;
  };
  const collectRevision = (signal: AbortSignal) => {
    // Files still arriving would otherwise start a search over with each of them. It takes them in once they are all here.
    const arrivals = repository.arrivals?.getSnapshot(), settled = arrivals?.missing.size && !arrivals.active.size ? arrivals.missing : undefined;
    const revisions: Record<string, unknown> = { files: arrivals?.active.size ? 'arriving' : '' };
    const add = async (item: LibraryItem, open: Awaited<ReturnType<typeof openDocumentHeads>>) => {
      try {
        const read = await open(item.id); signal.throwIfAborted();
        if (read.libraryId !== repository.scope.libraryId || read.root.id !== item.id) throw new Error('library-corpus-scope');
        const resources = resourcesOf(read), available: unknown[] = [];
        for (const [id, expectedHash] of resources) {
          const metadata = described.get(id) ?? await repository.resourceMetadata?.(id); signal.throwIfAborted();
          if (metadata) described.set(id, metadata);
          available.push([id, expectedHash, metadata ?? null, ...(settled?.has(id) ? ['not-here'] : [])]);
        }
        revisions[item.id] = [read.root.version, [...read.heads].sort(), [...read.waiting].sort(), available];
        return read;
      } catch { signal.throwIfAborted(); revisions[item.id] = 'missing'; }
    };
    return { add, signature: (id: string) => canonicalJson(revisions[id]), finish: () => canonicalJson(revisions) };
  };
  const readItems = async (items: readonly LibraryItem[], signal: AbortSignal, report?: (entry: LibraryCorpusEntry) => void,
    revision?: ReturnType<typeof collectRevision>, reuse?: ReuseResult) => {
    const result: LibraryCorpusEntry[] = [];
    const emit = (entry: LibraryCorpusEntry) => { if (report) report(entry); else result.push(entry); };
    // Resources are shared only within this generation, never across scope or source revision changes.
    const pdfText = new Map<string, Promise<ReadonlyMap<number, string>>>(), open = await openDocumentHeads(repository, signal);
    // A long, uncached PDF must not block ready papers and notes behind it.
    const saved = revision && store ? await cache.keys() : undefined;
    const deferred = new Map<string, DocumentHeads>(), order = [...items];
    for (const item of order) {
      signal.throwIfAborted();
      if (item.kind === 'attachment') { emit({ itemId: item.id, text: '', status: 'unsupported' }); continue; }
      const text: string[] = [], segments: LibraryCorpusSegment[] = []; let complete = true, available = false;
      // The text keeps the match semantics; the segments only remember where each piece came from, for excerpts.
      const add = (value: string, kind: LibraryCorpusSegment['kind'], place?: LibraryCorpusPlace) => {
        text.push(value); if (value) segments.push({ text: value, kind, ...(place ? { place } : {}) });
      };
      try {
        const cold = deferred.get(item.id);
        const read = cold ?? (revision ? await revision.add(item, open) : await open(item.id));
        signal.throwIfAborted();
        if (!read || read.libraryId !== repository.scope.libraryId || read.root.id !== item.id) throw new Error('library-corpus-scope');
        if (revision && !cold) {
          if (reuse?.(item.id, revision.signature(item.id))) continue;
          if (resourcesOf(read).some(([id, sha]) => !saved?.has(sha) && !cache.get(id + ':' + sha))) {
            deferred.set(item.id, read); order.push(item); continue;
          }
        }
        deferred.delete(item.id);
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
                const before = cache.get(key); if (before) return before;
                if (store && !repository.arrivals?.getSnapshot().missing.has(background.resourceId)) {
                  const metadata = described.get(background.resourceId) ?? await repository.resourceMetadata?.(background.resourceId);
                  if (metadata && typeof metadata === 'object' && 'sha256' in metadata && metadata.sha256 === background.sourceRevision) {
                    const saved = await cache.read(key, background.sourceRevision);
                    signal.throwIfAborted();
                    if (saved) return saved;
                  }
                }
                return extract(background.resourceId, background.sourceRevision, signal);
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
    prepare, read: readItems,
    async scan(items, signal, report, reuse) {
      const revision = collectRevision(signal);
      const priority = new Map(recent?.().map((id, index) => [id, index]));
      const order = priority.size ? [...items].sort((a, b) => (priority.get(a.id) ?? priority.size) - (priority.get(b.id) ?? priority.size)) : items;
      await readItems(order, signal, report, revision, reuse);
      return revision.finish();
    },
    async revision(items, signal) {
      const revision = collectRevision(signal), open = await openDocumentHeads(repository, signal);
      for (const item of items) {
        signal.throwIfAborted();
        if (item.kind !== 'attachment') await revision.add(item, open);
      }
      return revision.finish();
    },
  };
}
