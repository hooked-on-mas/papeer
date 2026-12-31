import type { EditScope } from '../../../runtime/edits/ports.ts';
import type { ProviderReplication } from '../../bootstrap/bootstrapPorts.ts';

export type ReadingMark = {
  documentId: string; pageId: string; revision: string; surface: 'original' | 'translated';
  number: number; total: number; toEnd?: boolean; place: { x: number; y: number } | null; time: number;
  device: 'iPad' | 'PC' | 'Web';
};
const id = (v: unknown) => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
const valid = (v: ReadingMark) => v && id(v.documentId) && id(v.pageId) && id(v.revision)
  && ['original', 'translated'].includes(v.surface) && ['iPad', 'PC', 'Web'].includes(v.device)
  && Number.isSafeInteger(v.number) && Number.isSafeInteger(v.total) && v.number > 0 && v.number <= v.total
  && (v.toEnd === undefined || typeof v.toEnd === 'boolean')
  && Number.isSafeInteger(v.time) && v.time > 0 && (v.place === null || Number.isFinite(v.place?.x) && Number.isFinite(v.place?.y));
const recent = (items: ReadingMark[]) => items.filter(valid).sort((a, b) => b.time - a.time).slice(0, 100);

// Page numbers are derived from the current order. A measured place takes precedence over an edge.
const sameLocation = (a: ReadingMark | undefined, b: ReadingMark) => a?.pageId === b.pageId
  && a.revision === b.revision && a.surface === b.surface && a.place?.x === b.place?.x && a.place?.y === b.place?.y
  && (b.place !== null || !!a.toEnd === !!b.toEnd);

/** A small optional companion to local reading preferences. Only this device writes its own list. */
export class ReadingShelf {
  private key: string;
  private device = crypto.randomUUID() as string;
  private local: ReadingMark[] = [];
  private remote: ReadingMark[] = [];
  private dirty = false;
  private force?: (sendOnly: boolean) => Promise<void>;
  async flush(sendOnly = false) { await this.force?.(sendOnly); }
  async beforeLeave() {
    // A failed upload stays dirty in local storage. Don't hold up closing on a slow connection.
    if (!this.dirty || !this.force) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([this.flush(true), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]); }
    finally { clearTimeout(timer); }
  }
  private listeners = new Set<() => void>();
  private saved?: Pick<Storage, 'getItem' | 'setItem'>;
  private version = 0;
  getSnapshot = () => this.version;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  constructor(scope: EditScope, storage?: Pick<Storage, 'getItem' | 'setItem'>) {
    this.key = 'papeer.reading.v1:' + JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]);
    try {
      this.saved = storage ?? globalThis.localStorage;
      const raw = this.saved?.getItem(this.key);
      if (raw) {
        const previous = JSON.parse(raw);
        if (id(previous.device)) {
          this.device = previous.device; this.local = recent(previous.local); this.dirty = !!previous.dirty;
          this.remote = recent(previous.remote ?? []);
        }
      }
    } catch { /* The original local reader preference remains authoritative. */ }
  }
  private publish() {
    try { this.saved?.setItem(this.key, JSON.stringify({ device: this.device, local: this.local, remote: this.remote, dirty: this.dirty })); }
    catch { /* The desk still works for the lifetime of the library. */ }
    this.version++; this.listeners.forEach(listener => listener());
  }
  here = (documentId: string) => this.local.find(mark => mark.documentId === documentId);
  elsewhere = (documentId: string) => {
    const mark = this.remote.find(value => value.documentId === documentId);
    const here = this.here(documentId);
    return mark && mark.time > (here?.time ?? 0) && !sameLocation(here, mark) ? mark : undefined;
  };
  /** Opened here or on another device, as far back as the lists go. */
  started = (documentId: string) => [this.local, this.remote].some(marks => marks.some(mark => mark.documentId === documentId));
  /** Renumber a book without claiming that someone read it again. Keep each device's timestamp. */
  reconcilePages(documentId: string, total: number, numberOf: (mark: ReadingMark) => number | null) {
    if (!total) return;
    let changed = false;
    for (const marks of [this.local, this.remote]) {
      const index = marks.findIndex(mark => mark.documentId === documentId);
      if (index < 0) continue;
      const old = marks[index], number = numberOf(old);
      // Only a confirmed deletion (null) removes a mark. A peer may be ahead of the local document.
      if (number !== null && (number < 1 || number > total || (old.number === number && old.total === total))) continue;
      const next = marks.slice();
      if (number === null) next.splice(index, 1);
      else next[index] = { ...old, number, total };
      if (marks === this.local) { this.local = next; this.dirty = true; }
      else this.remote = next;
      changed = true;
    }
    if (changed) this.publish();
  }
  remember(mark: ReadingMark) {
    if (!valid(mark)) return;
    const old = this.here(mark.documentId);
    if (old && sameLocation(old, mark) && old.total === mark.total && old.number === mark.number) return;
    this.local = recent([mark, ...this.local.filter(v => v.documentId !== mark.documentId)]);
    this.dirty = true; this.publish();
  }
  /** Exchanges are optional and independent of edit receipts, content versions and the Undo stack. */
  connect(replication: ProviderReplication) {
    if (!replication.exchangeReading) return () => {};
    let stopped = false, flight: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, checked = 0;
    const run = async () => {
      const state = replication.getSnapshot();
      if (stopped || state.suspended || state.error) return;
      const local = this.local;
      try {
        const result = await replication.exchangeReading!(this.device, this.dirty ? JSON.stringify(local) : null);
        if (stopped || replication.getSnapshot().suspended) return;
        const seen = new Set<string>();
        const remote = result.flatMap(raw => {
          try { const value = JSON.parse(raw); return Array.isArray(value) ? recent(value) : []; } catch { return []; }
        }).sort((a, b) => b.time - a.time);
        this.remote = remote.filter(mark => !seen.has(mark.documentId) && !!seen.add(mark.documentId)).slice(0, 100);
        if (this.local === local) this.dirty = false;
        checked = Date.now(); this.publish();
      } catch { /* An offline copy is sent on the next successful pass. */ }
    };
    const exchange = () => flight ??= run().finally(() => { flight = undefined; });
    this.force = async sendOnly => {
      clearTimeout(timer);
      if (sendOnly && !this.dirty) return;
      if (flight) { await flight; if (!this.dirty) return; }
      if (!sendOnly || this.dirty) await exchange();
    };
    const changed = () => {
      if (!this.dirty) return;
      clearTimeout(timer); timer = setTimeout(() => { void exchange(); }, 2500);
    };
    const sync = () => {
      if (!replication.getSnapshot().running && (this.dirty || Date.now() - checked > 60000)) void exchange();
    };
    const release = replication.subscribe(sync), unsubscribe = this.subscribe(changed);
    const wake = () => { checked = 0; sync(); };
    const visibility = () => {
      if (!document.hidden) wake();
      else queueMicrotask(() => { if (!stopped) void this.flush(true); });
    };
    globalThis.document?.addEventListener('visibilitychange', visibility);
    globalThis.window?.addEventListener('focus', wake);
    globalThis.window?.addEventListener('online', wake);
    sync();
    return () => {
      stopped = true; this.force = undefined; clearTimeout(timer); release(); unsubscribe();
      globalThis.document?.removeEventListener('visibilitychange', visibility);
      globalThis.window?.removeEventListener('focus', wake);
      globalThis.window?.removeEventListener('online', wake);
    };
  }
}
