import type { EditScope } from '../../../runtime/edits/ports.ts';
import type { EditWriteRequest, HistoryRecord, PageEditBatch } from '../../../runtime/edits/contracts.ts';
import { assertEditIntent } from '../../../runtime/edits/editIntent.ts';

/** Device-local recovery for edits behind the one being journaled. No snapshots or PDF data. */
export type PageWrite = { batch: PageEditBatch; history: HistoryRecord };
export interface PageQueuePort {
  readonly scope: EditScope;
  targets(): string[];
  read(documentId: string): unknown;
  write(documentId: string, writes: readonly EditWriteRequest[]): void;
  remove(documentId: string): void;
}

export function decodePageQueue(raw: unknown, libraryId: string, documentId: string): PageWrite[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || !raw.length) throw new Error('invalid-page-queue');
  const seen = new Set<string>(), writes: PageWrite[] = [];
  for (const request of raw) {
    const id = request?.batch?.id;
    assertEditIntent({ id, intent: { request, dispatched: false, undoRequested: false } }, libraryId, documentId);
    if (request.batch.kind !== 'page' || !request.history || seen.has(id)
      || (writes.length && writes[writes.length - 1].batch.id !== request.batch.parents[0])) throw new Error('invalid-page-queue');
    seen.add(id); writes.push(request);
  }
  return writes;
}
