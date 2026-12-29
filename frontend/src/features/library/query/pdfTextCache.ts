type TextPages = ReadonlyMap<number, string>;

export interface PdfTextStore {
  read(sha: string): Promise<TextPages | undefined>;
  write(sha: string, pages: TextPages): Promise<void>;
  keys?(): Promise<readonly string[]>;
  remove?(hashes: readonly string[]): Promise<void>;
  lowSpace?(): Promise<boolean>;
}

const MAX_CACHED_CHARS = 6_000_000;
const RETRY_MS = 5000;
const MAX_RETRY_MS = 300_000;

/** Per library. Only disposable PDF text is eligible for eviction, never the documents or edits. */
export class PdfTextCache {
  private entries = new Map<string, TextPages>();
  private chars = 0;
  private unsaved = new Map<string, TextPages>();
  private failures = 0;
  private retryAt = 0;
  private quota = false;
  private pressure = false;
  private trimmedAt = 0;

  private readonly trimmed = new Set<string>();
  private readRetryAt = 0;
  private checkSpaceAt = 0;
  readonly store?: PdfTextStore;
  constructor(store?: PdfTextStore) { this.store = store; }
  wasTrimmed(sha: string) { return this.trimmed.has(sha); }
  get retryIn() { return Math.max(0, this.retryAt - Date.now()); }
  get paused() { return !!this.retryIn || this.quota || this.pressure; }
  get(key: string) { return this.entries.get(key); }
  // Keep a stable working set. A sequential scan must not evict everything before the next search.
  private remember(key: string, pages: TextPages) {
    if (this.entries.size >= 256 || this.entries.has(key)) return;
    let total = this.chars;
    for (const text of pages.values()) {
      total += text.length;
      if (total > MAX_CACHED_CHARS) return;
    }
    this.entries.set(key, pages); this.chars = total;
  }
  private failed(error: unknown, reading = false) {
    this.quota ||= (error as { name?: string } | null)?.name === 'QuotaExceededError';
    this.retryAt = Date.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** this.failures++);
    if (reading) this.readRetryAt = this.retryAt;
  }
  async keys() {
    if (Date.now() < this.readRetryAt || !this.store?.keys) return;
    try { return new Set(await this.store.keys()); }
    catch (error) { this.failed(error, true); }
  }
  async read(key: string, sha: string) {
    if (!this.store || Date.now() < this.readRetryAt) return;
    try {
      const saved = await this.store.read(sha);
      if (saved) this.remember(key, saved);
      return saved;
    } catch (error) { this.failed(error, true); }
  }
  async save(key: string, sha: string, text: TextPages) {
    this.remember(key, text);
    if (!this.store) return;
    if (!this.paused && this.store.lowSpace && Date.now() >= this.checkSpaceAt) {
      this.checkSpaceAt = Date.now() + 30_000;
      this.pressure = await this.store.lowSpace().catch(() => false);
    }
    if (!this.paused) {
      try { await this.store.write(sha, text); this.failures = 0; this.unsaved.delete(sha); return; }
      catch (error) { this.failed(error); }
    }
    // Retry from the bounded memory cache, without reading/parsing the same file again.
    if (this.entries.get(key) === text) this.unsaved.set(sha, text);
  }

  /** Called only while idle. Reclaim old revisions first and leave recently opened papers alone. */
  async maintain(saved: Set<string>, live: Set<string>, recent: Set<string>, signal: AbortSignal) {
    const store = this.store;
    if (!store || this.retryIn) return;
    const low = await store.lowSpace?.().catch(() => false) ?? false;
    this.checkSpaceAt = Date.now() + 30_000;
    signal.throwIfAborted();
    this.pressure = low;
    if (!low && !this.quota && Date.now() - this.trimmedAt >= MAX_RETRY_MS) this.trimmed.clear();
    if ((this.quota || low) && store.remove && (!this.trimmedAt || Date.now() - this.trimmedAt >= MAX_RETRY_MS)) {
      const candidates = [...saved].filter(hash => !recent.has(hash))
        .sort((a, b) => Number(live.has(a)) - Number(live.has(b)));
      const remove = candidates.slice(0, Math.min(8, Math.ceil(saved.size / 10)));
      if (remove.length) {
        try { await store.remove(remove); }
        catch (error) { this.failed(error); return; }
        this.trimmedAt = Date.now();
        for (const hash of remove) { saved.delete(hash); this.trimmed.add(hash); }
      }
    }
    this.quota = false;
    if (low) { this.retryAt = Date.now() + MAX_RETRY_MS; return; }
    for (const [sha, pages] of this.unsaved) {
      signal.throwIfAborted();
      if (live.has(sha) && !saved.has(sha)) {
        try { await store.write(sha, pages); saved.add(sha); this.failures = 0; }
        catch (error) { this.failed(error); return; }
      }
      this.unsaved.delete(sha);
    }
  }
}
