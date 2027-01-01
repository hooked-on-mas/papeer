import type { LibraryItem } from '../../../runtime/edits/contracts.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import type { EditScope } from '../../../runtime/edits/ports.ts';
import { isSummary } from '../../../runtime/markdown/summaries.ts';
import { countLibraryMatches, findLibrarySnippet, type LibrarySnippet } from './librarySnippet.ts';

export type { LibrarySnippet } from './librarySnippet.ts';

export type LibraryQuery = {
  text: string; scope: 'metadata' | 'content' | 'all'; tag: string;
  /** Only papers are read or unread: either choice leaves notes out. */
  read: 'all' | 'read' | 'unread';
  /** 'matches': the more often the words are found the further up, whatever `descending` says. Without words it is 'position'. */
  sort: 'position' | 'title' | 'year' | 'author' | 'matches'; descending: boolean;
};
export interface LibraryQueryPreferencePort { readonly scope: EditScope; read(): unknown; write(value: LibraryQuery): void }
/** Where a piece of text sits, in the form a citation link needs. number is 1-based within its surface. */
export type LibraryCorpusPlace = { pageId: string; backgroundRevision: string; surface: 'original' | 'translated'; number: number };
/** A piece of the entry's text with its origin. Only used to show where a match was; matching uses text. */
export type LibraryCorpusSegment = { text: string; kind: 'body' | 'annotation' | 'note'; place?: LibraryCorpusPlace };
export type LibraryCorpusEntry = { itemId: string; text: string; segments?: readonly LibraryCorpusSegment[]; status: 'complete' | 'partial' | 'missing' | 'unsupported' };
export type ReuseResult = (itemId: string, revision: string) => boolean;
type Match = { revision: string; metadata: string; found: number; snippet?: LibrarySnippet };
/** Read-only, scoped acquisition. Matching, filtering and ordering never belong to a host adapter. */
export interface LibraryCorpusPort {
  read(items: readonly LibraryItem[], signal: AbortSignal, report?: (entry: LibraryCorpusEntry) => void): Promise<readonly LibraryCorpusEntry[]>;
  /** Content heads and resource availability; cheap enough for a catalog poll, without PDF extraction. */
  revision?(items: readonly LibraryItem[], signal: AbortSignal): Promise<string>;
  /** Stream results and collect the revision of those same reads in one pass. */
  scan?(items: readonly LibraryItem[], signal: AbortSignal, report: (entry: LibraryCorpusEntry) => void, reuse?: ReuseResult): Promise<string>;
}
export type LibraryQueryState = {
  query: Readonly<LibraryQuery>; flat: boolean; loading: boolean; progress?: { done: number; total: number };
  ids: readonly string[]; snippets: Readonly<Record<string, LibrarySnippet>>; missingIds: readonly string[]; partialIds: readonly string[]; unsupportedIds: readonly string[]; error: string;
  preferenceError: string; preferenceBlocked: boolean; preferencePending: boolean;
};
const defaults = (): LibraryQuery => ({ text: '', scope: 'metadata', tag: '', read: 'all', sort: 'position', descending: false });
/** Reject malformed saved state rather than silently broadening a search. */
export function decodeLibraryQuery(raw: unknown): LibraryQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('library-query-invalid');
  const value = raw as Record<string, unknown>;
  const keys = ['text', 'scope', 'tag', 'read', 'sort', 'descending'];
  if (Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))
    || typeof value.text !== 'string' || value.text.length > 1000 || typeof value.tag !== 'string' || Array.from(value.tag).length > 200
    || typeof value.scope !== 'string' || !['metadata', 'content', 'all'].includes(value.scope)
    || typeof value.read !== 'string' || !['all', 'read', 'unread'].includes(value.read)
    || typeof value.sort !== 'string' || !['position', 'title', 'year', 'author', 'matches'].includes(value.sort)
    || typeof value.descending !== 'boolean') throw new Error('library-query-invalid');
  return { text: value.text, scope: value.scope as LibraryQuery['scope'], tag: value.tag, read: value.read as LibraryQuery['read'],
    sort: value.sort as LibraryQuery['sort'], descending: value.descending };
}
/** A paper of its own: what can be marked read. */
export const isLibraryPaper = (item: Pick<LibraryItem, 'kind' | 'ownerId'>) => item.kind === 'pdf' && !item.ownerId;
export const normalizeLibraryText = (text: string) => text.normalize('NFKC').toLowerCase();
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const metadataText = (item: LibraryItem) => [item.title, ...item.tags, ...Object.values(item.metadata)].join('\n');

/** Owned by LibrarySession, separate from its durable catalog writer and Undo history. */
export class LibraryQuerySession {
  private corpus?: LibraryCorpusPort;
  private readonly active: () => boolean;
  private items: readonly LibraryItem[] = [];
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private abort?: AbortController;
  private corpusRevision?: string;
  // One query only. Never retain a second copy of the library's full text.
  private previous?: { key: string; matches: Map<string, Match> };
  private checkAfterScan = false;
  private readonly preferences?: LibraryQueryPreferencePort;
  private readonly expectedScope?: EditScope;
  private state: LibraryQueryState = Object.freeze({ query: Object.freeze(defaults()), flat: false, loading: false,
    ids: Object.freeze([]), snippets: Object.freeze({}), missingIds: Object.freeze([]), partialIds: Object.freeze([]), unsupportedIds: Object.freeze([]), error: '',
    preferenceError: '', preferenceBlocked: false, preferencePending: false });
  constructor(corpus?: LibraryCorpusPort, active: () => boolean = () => true, preferences?: LibraryQueryPreferencePort, expectedScope?: EditScope) {
    this.corpus = corpus; this.active = active; this.preferences = preferences; this.expectedScope = expectedScope && structuredClone(expectedScope);
    if (preferences) {
      try { this.assertPreferenceScope(); const raw = preferences.read(); if (raw !== null && raw !== undefined) this.update({ query: Object.freeze(decodeLibraryQuery(raw)) }); }
      catch (error) { this.update({ preferenceError: String(error), preferenceBlocked: true, flat: true }); }
    }
  }
  private assertPreferenceScope() {
    if (!this.preferences || !this.expectedScope || canonicalJson(this.preferences.scope) !== canonicalJson(this.expectedScope)) throw new Error('library-query-scope');
  }
  private savePreference(query: LibraryQuery) {
    if (!this.preferences) return;
    try { this.assertPreferenceScope(); if (!this.active()) throw new Error('library-query-inactive'); this.preferences.write(structuredClone(query));
      this.update({ preferenceError: '', preferencePending: false }); }
    catch (error) { this.update({ preferenceError: String(error), preferencePending: true }); }
  }
  retryPreference = async () => {
    if (!this.preferences || !this.active()) return;
    if (this.state.preferencePending) { this.savePreference(this.state.query); return; }
    try { this.assertPreferenceScope(); const raw = this.preferences.read(); const query = raw === null || raw === undefined ? defaults() : decodeLibraryQuery(raw);
      this.update({ query: Object.freeze(query), preferenceError: '', preferenceBlocked: false }); await this.run(); }
    catch (error) { this.generation++; this.abort?.abort(); this.update({ preferenceError: String(error), preferenceBlocked: true, flat: true,
      loading: false, ids: Object.freeze([]), snippets: Object.freeze({}), missingIds: Object.freeze([]), partialIds: Object.freeze([]), unsupportedIds: Object.freeze([]) }); }
  };
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(fields: Partial<LibraryQueryState>) {
    this.state = Object.freeze({ ...this.state, ...fields }); this.listeners.forEach(listener => listener());
  }
  setCatalog(items: readonly LibraryItem[]) {
    if (canonicalJson(items) === canonicalJson(this.items)) return this.refreshCorpus();
    this.items = structuredClone(items); return this.run();
  }
  setCorpus(corpus: LibraryCorpusPort) { if (corpus === this.corpus) return; this.previous = undefined; this.corpus = corpus; void this.run(); }
  cancel() { this.generation++; this.abort?.abort(); this.update({ loading: false }); }
  setQuery = (change: Partial<LibraryQuery>, typing = false) => {
    if (!this.active()) return Promise.resolve();
    if (this.preferences) { try { this.assertPreferenceScope(); } catch (error) { this.generation++; this.abort?.abort(); this.update({ preferenceError: String(error), preferenceBlocked: true, flat: true, loading: false, ids: Object.freeze([]), snippets: Object.freeze({}) }); return Promise.resolve(); } }
    const query = Object.freeze(decodeLibraryQuery({ ...this.state.query, ...change }));
    if (!this.state.preferenceBlocked && Object.keys(query).every(key => query[key as keyof LibraryQuery] === this.state.query[key as keyof LibraryQuery])) return Promise.resolve();
    this.update({ query, preferenceBlocked: false }); this.savePreference(query); return this.run(typing);
  };
  clear = () => this.setQuery(defaults());
  retry = () => this.run();
  /** Revealing clears display conditions only; it does not navigate or mutate the catalog. */
  reveal = (id: string) => this.items.some(item => item.id === id) ? this.clear() : Promise.resolve();
  private async refreshCorpus() {
    const query = this.state.query;
    if (this.state.preferenceBlocked || !query.text.trim() || query.scope === 'metadata' || !this.active()) return;
    // A note already scanned may have changed while a later PDF is still loading.
    if (this.state.loading && this.corpus?.scan) { this.checkAfterScan = true; return; }
    if (!this.abort || this.abort.signal.aborted || this.corpusRevision === undefined && !this.state.loading) { await this.run(); return; }
    if (!this.corpus?.revision) { if (!this.state.loading) await this.run(); return; }
    const generation = this.generation, signal = this.abort?.signal ?? new AbortController().signal;
    try {
      const items = this.filteredItems(query), revision = await this.corpus.revision(items, signal);
      if (generation !== this.generation || signal.aborted || !this.active()) return;
      // A poll must not restart the initial revision read or an unchanged, slow PDF extraction.
      if (this.corpusRevision !== undefined && revision !== this.corpusRevision) await this.run();
    } catch { /* The running scan reports acquisition failures; a later poll retries revision acquisition. */ }
  }
  /** A paper's summary is listed only when words are searched for; a list that is just sorted or filtered has none, like the tree. */
  private filteredItems(query: Readonly<LibraryQuery>) {
    const searching = !!query.text.trim();
    return this.items.filter(item => (searching || !item.ownerId || !isSummary(item)) && (!query.tag || item.tags.includes(query.tag))
      && (query.read === 'all' || isLibraryPaper(item) && item.read === (query.read === 'read')));
  }
  private async run(typing = false) {
    const generation = ++this.generation; this.abort?.abort();
    this.checkAfterScan = false;
    if (this.state.preferenceBlocked) {
      this.update({ flat: true, loading: false, ids: Object.freeze([]), snippets: Object.freeze({}), missingIds: Object.freeze([]), partialIds: Object.freeze([]), unsupportedIds: Object.freeze([]) });
      return;
    }
    this.corpusRevision = undefined;
    const controller = new AbortController(); this.abort = controller;
    const query = this.state.query, tokens = normalizeLibraryText(query.text).split(/\s+/u).filter(Boolean);
    const items = this.filteredItems(query);
    const content = tokens.length > 0 && query.scope !== 'metadata';
    const byMatches = query.sort === 'matches';
    const flat = tokens.length > 0 || !!query.tag || query.read !== 'all' || !byMatches && (query.sort !== 'position' || query.descending);
    const alive = () => generation === this.generation && !controller.signal.aborted && (!content || this.active());
    const matched = new Map<string, number>(), snippets: Record<string, LibrarySnippet> = {};
    /** 0 without every word. With the words together as typed it is always more than without. */
    const matches = (item: LibraryItem, entry?: LibraryCorpusEntry) => {
      const name = query.scope === 'content' ? '' : metadataText(item), haystack = normalizeLibraryText([name, entry?.text ?? ''].join('\n'));
      if (!tokens.every(token => haystack.includes(token))) return 0;
      const snippet = findLibrarySnippet(entry?.segments, tokens), side = snippet?.place?.surface;
      if (snippet) snippets[item.id] = Object.freeze(snippet);
      // Counted on the side the excerpt is from, as the row says: a translation says the same again.
      const own = entry?.segments?.filter(segment => !side || !segment.place || segment.place.surface === side);
      const { together, words } = countLibraryMatches(own && own.length < entry!.segments!.length
        ? normalizeLibraryText([name, ...own.map(segment => segment.text)].join('\n')) : haystack, tokens);
      return together ? 1e9 + together : Math.max(1, words);
    };
    const ordered = [...items].sort((a, b) => {
      const order = query.sort === 'title' ? compare(normalizeLibraryText(a.title), normalizeLibraryText(b.title))
        : query.sort === 'year' || query.sort === 'author' ? compare(normalizeLibraryText(a.metadata[query.sort] ?? ''), normalizeLibraryText(b.metadata[query.sort] ?? '')) : a.position - b.position;
      return (query.descending && !byMatches ? -order : order) || compare(a.id, b.id);
    });
    if (query.scope !== 'content' || !content) for (const item of items) { const found = matches(item); if (found) matched.set(item.id, found); }
    const published = new Set<string>();
    const results = (finished = false) => {
      // Preserve row positions while the user can already open a hit. Apply the chosen sort once at completion.
      const ids = ordered.filter(item => matched.has(item.id)).map(item => item.id);
      if (byMatches && (finished || !content)) ids.sort((a, b) => matched.get(b)! - matched.get(a)!);
      if (!finished) for (const id of ids) published.add(id);
      return { ids: Object.freeze(finished ? ids : [...published]), snippets: Object.freeze({ ...snippets }) };
    };
    const byId = new Map<string, LibraryCorpusEntry['status']>();
    const progress = () => ({ done: byId.size, total: items.length });
    this.update({ flat, loading: content, ...results(), progress: content ? progress() : undefined,
      missingIds: Object.freeze([]), partialIds: Object.freeze([]), unsupportedIds: Object.freeze([]), error: '' });
    if (!content) { this.previous = undefined; return; }
    if (!alive()) { this.update({ loading: false }); return; }
    const catalog = new Map(items.map(item => [item.id, item]));
    const key = JSON.stringify([query.scope, tokens]);
    const previous = this.previous?.key === key ? this.previous.matches : undefined;
    const next = new Map<string, Match>(), revisions = new Map<string, string>();
    const metadata = (item: LibraryItem) => query.scope === 'content' ? '' : metadataText(item);
    let error = '', last = 0, pending: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      pending = undefined;
      if (!alive()) return;
      last = Date.now(); this.update({ ...results(), progress: progress() });
    };
    const changed = () => {
      if (pending !== undefined) return;
      const delay = 100 - (Date.now() - last);
      if (delay <= 0) publish();
      else pending = setTimeout(publish, delay);
    };
    const reuse: ReuseResult = (id, revision) => {
      if (!alive()) return false;
      const prior = previous?.get(id), item = catalog.get(id);
      revisions.set(id, revision);
      if (!prior || !item || prior.revision !== revision || prior.metadata !== metadata(item)) return false;
      byId.set(id, 'complete'); next.set(id, prior);
      if (prior.found) matched.set(id, prior.found);
      if (prior.snippet) snippets[id] = prior.snippet;
      changed(); return true;
    };
    const report = (entry: LibraryCorpusEntry) => {
      if (!alive() || byId.has(entry.itemId)) return;
      const item = catalog.get(entry.itemId); if (!item) return;
      byId.set(item.id, entry.status);
      const found = matches(item, entry);
      if (found) matched.set(item.id, found);
      const revision = revisions.get(item.id);
      if (entry.status === 'complete' && revision) next.set(item.id, {
        revision, metadata: metadata(item), found: matched.get(item.id) ?? 0, snippet: snippets[item.id],
      });
      changed();
    };
    try {
      if (typing) {
        await new Promise(resolve => setTimeout(resolve, 180));
        if (!alive()) return;
      }
      if (this.corpus?.scan) {
        const revision = await this.corpus.scan(items, controller.signal, report, reuse);
        if (alive()) { this.corpusRevision = revision; this.previous = { key, matches: next }; }
      } else {
        const revision = this.corpus?.revision ? await this.corpus.revision(items, controller.signal) : undefined;
        if (!alive()) return;
        this.corpusRevision = revision;
        const entries = await this.corpus?.read(structuredClone(items), controller.signal, report) ?? [];
        for (const entry of entries) report(entry);
      }
    } catch (cause) { error = String(cause); }
    finally { clearTimeout(pending); }
    if (!alive()) return;
    const idsWith = (status: LibraryCorpusEntry['status']) => Object.freeze(content ? items.filter(item =>
      (byId.get(item.id) ?? 'missing') === status).map(item => item.id) : []);
    this.update({ loading: false, progress: undefined, ...results(true),
      missingIds: idsWith('missing'), partialIds: idsWith('partial'), unsupportedIds: idsWith('unsupported'), error });
    if (alive() && !error && this.checkAfterScan) {
      this.checkAfterScan = false;
      await this.refreshCorpus();
    }
  }
}
