import type { DocumentSnapshot, LibraryItem } from '../../../runtime/edits/contracts.ts';
import type { ContentRepository } from '../../../runtime/edits/ports.ts';
import { openDocumentHeads, type DocumentHeads } from '../../../runtime/edits/documentHeads.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import type { AnnotationBrowserSource } from './canonicalAnnotationBrowser.ts';

export type AnnotationCorpusEntry = {
  documentId: string; heads: readonly string[]; sources: readonly AnnotationBrowserSource[];
  status: 'complete' | 'partial' | 'missing'; conflicted: boolean; error: string;
};
export interface AnnotationCorpusPort {
  read(items: readonly LibraryItem[], signal: AbortSignal): Promise<readonly AnnotationCorpusEntry[]>;
}
export type ExistingConfirmedAnnotationModel = (documentId: string) => DocumentSnapshot | null | undefined;

/** Durable heads only: no editor acquisition, resource bytes, PDF extraction or network requests. */
export function createCanonicalAnnotationCorpus(repository: Pick<ContentRepository, 'scope' | 'read' | 'contentStamps'>,
  readExistingConfirmed?: ExistingConfirmedAnnotationModel): AnnotationCorpusPort {
  // The entry made from a document is given again, the same object, for as long as the document and its title stay the same.
  const made = new WeakMap<DocumentHeads, { title: string; entry: AnnotationCorpusEntry }>();
  return { async read(items, signal) {
    const result: AnnotationCorpusEntry[] = [], open = await openDocumentHeads(repository);
    for (const item of items) {
      signal.throwIfAborted();
      if (item.kind !== 'pdf' && item.kind !== 'notebook') continue;
      const entry: AnnotationCorpusEntry = { documentId: item.id, heads: [], sources: [], status: 'missing', conflicted: false, error: '' };
      try {
        const read = await open(item.id); signal.throwIfAborted();
        const same = made.get(read); if (same?.title === item.title) { result.push(same.entry); continue; }
        if (read.libraryId !== repository.scope.libraryId || read.root.id !== item.id
          || read.root.kind !== 'document') throw new Error('annotation-corpus-scope');
        entry.heads = [...read.heads].sort(); entry.conflicted = read.heads.length > 1;
        const sources: AnnotationBrowserSource[] = [];
        const confirmed = readExistingConfirmed?.(item.id);
        for (const head of entry.heads) {
          signal.throwIfAborted();
          const snapshot = read.snapshots[read.heads.indexOf(head)];
          if (snapshot?.kind !== 'document' || snapshot.id !== item.id) continue;
          // A retained session may hold a historical checkout or a pending preview. Neither may replace a durable head.
          const document = confirmed?.version === head && canonicalJson(confirmed) === canonicalJson(snapshot) ? confirmed : snapshot;
          sources.push({ libraryId: repository.scope.libraryId, title: item.title, document: structuredClone(document) });
        }
        entry.sources = sources;
        entry.status = sources.length === 0 ? 'missing' : sources.length !== entry.heads.length || read.waiting.length ? 'partial' : 'complete';
        made.set(read, { title: item.title, entry });
      } catch (cause) { signal.throwIfAborted(); entry.error = String(cause); }
      result.push(entry);
    }
    return result;
  } };
}
