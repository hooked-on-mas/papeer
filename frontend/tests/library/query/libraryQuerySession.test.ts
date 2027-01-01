import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeLibraryQuery, LibraryQuerySession, type LibraryCorpusEntry, type LibraryQuery } from '../../../src/features/library/query/LibraryQuerySession.ts';
import type { LibraryItem } from '../../../src/runtime/edits/contracts.ts';

const item = (id: string, title: string, fields: Partial<LibraryItem> = {}): LibraryItem => ({ id, title, kind: 'markdown',
  ownerId: null, folderId: null, tags: [], read: false, metadata: {}, position: 0, ...fields });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test('saved query decodes strictly and invalid persisted input never broadens results', async () => {
  const scope = { accountId: 'a', libraryId: crypto.randomUUID(), epoch: 'e' };
  let raw: unknown = { text: 'x', scope: 'bad', tag: '', read: 'all', sort: 'position', descending: false }, writes = 0;
  const port = { scope, read: () => raw, write: (value: LibraryQuery) => { writes++; raw = structuredClone(value); } };
  const query = new LibraryQuerySession(undefined, () => true, port, scope);
  await query.setCatalog([item('a', 'visible')]);
  assert.equal(query.getSnapshot().preferenceBlocked, true); assert.equal(query.getSnapshot().flat, true); assert.deepEqual(query.getSnapshot().ids, []); assert.equal(writes, 0);
  assert.throws(() => decodeLibraryQuery({ ...raw as object, extra: true }), /library-query-invalid/);
  for (const invalid of [{ scope: ['content'] }, { read: ['all'] }, { sort: ['title'] }, { scope: { value: 'content' } }])
    assert.throws(() => decodeLibraryQuery({ text: '', scope: 'metadata', tag: '', read: 'all', sort: 'position', descending: false, ...invalid }), /library-query-invalid/);
  const base = { text: '', scope: 'metadata', tag: '😀'.repeat(200), read: 'all', sort: 'position', descending: false };
  assert.equal(decodeLibraryQuery(base).tag, base.tag);
  assert.throws(() => decodeLibraryQuery({ ...base, tag: '😀'.repeat(201) }), /library-query-invalid/);
  await query.clear(); assert.equal(query.getSnapshot().preferenceBlocked, false); assert.equal(writes, 1); assert.deepEqual(query.getSnapshot().ids, ['a']);
});

test('query preference write failure retains the exact query for retry and rejects stale scope callbacks', async () => {
  const scope = { accountId: 'a', libraryId: crypto.randomUUID(), epoch: 'e' }; let active = true, fail = true;
  let raw: unknown = null; const port = { scope, read: () => raw, write: (value: LibraryQuery) => { if (fail) throw new Error('quota'); raw = structuredClone(value); } };
  const query = new LibraryQuerySession(undefined, () => active, port, scope); await query.setCatalog([item('a', 'Alpha')]);
  await query.setQuery({ text: 'Alpha', sort: 'title', descending: true });
  assert.equal(query.getSnapshot().preferencePending, true); assert.match(query.getSnapshot().preferenceError, /quota/); assert.deepEqual(query.getSnapshot().ids, ['a']);
  const expected = structuredClone(query.getSnapshot().query); active = false; fail = false;
  await query.setQuery({ text: 'stale' }); await query.retryPreference(); assert.equal(raw, null); assert.deepEqual(query.getSnapshot().query, expected);
  active = true; await query.retryPreference(); assert.deepEqual(raw, expected); assert.equal(query.getSnapshot().preferencePending, false);
  const restored = new LibraryQuerySession(undefined, () => true, port, scope); await restored.setCatalog([item('a', 'Alpha')]); assert.deepEqual(restored.getSnapshot().query, expected);
});

test('a sorted or filtered list has no summary rows; searching still finds them', async () => {
  const summary = { kind: 'markdown' as const, tags: ['t'], metadata: { 'papeer.summary': 'v1' } };
  const query = new LibraryQuerySession(); await query.setCatalog([item('pdf', 'Paper', { kind: 'pdf', tags: ['t'] }), item('note', 'メモ', { ownerId: 'pdf' }),
    item('summary', '要約', { ...summary, ownerId: 'pdf' }), item('alone', '要約', summary)]);
  await query.setQuery({ sort: 'title' }); assert.deepEqual([...query.getSnapshot().ids].sort(), ['alone', 'note', 'pdf']);
  await query.setQuery({ tag: 't' }); assert.deepEqual([...query.getSnapshot().ids].sort(), ['alone', 'pdf']);
  await query.setQuery({ tag: '', text: '要約' }); assert.deepEqual([...query.getSnapshot().ids].sort(), ['alone', 'summary']);
});

test('library query combines normalized AND metadata, exact tag/read filters and deterministic ordering without catalog mutation', async () => {
  const values = [item('b', 'Ａlpha', { kind: 'pdf', tags: ['Tag'], metadata: { author: 'SMITH', year: '2023' }, read: true }),
    item('a', 'alpha', { kind: 'pdf', tags: ['Tag'], metadata: { author: 'Smith', year: '2024' }, read: true }), item('c', 'other')];
  const original = structuredClone(values), query = new LibraryQuerySession(); await query.setCatalog(values);
  await query.setQuery({ text: 'ａｌｐｈａ SMITH', tag: 'Tag', read: 'read', sort: 'title' });
  assert.deepEqual(query.getSnapshot().ids, ['a', 'b']);
  await query.setQuery({ sort: 'year', descending: true }); assert.deepEqual(query.getSnapshot().ids, ['a', 'b']);
  await query.setQuery({ tag: 'tag' }); assert.deepEqual(query.getSnapshot().ids, []);
  await query.clear(); assert.equal(query.getSnapshot().flat, false); assert.deepEqual(query.getSnapshot().ids, ['a', 'b', 'c']);
  assert.deepEqual(values, original);
});

test('the reading state picks out papers only, whichever way it is set', async () => {
  const query = new LibraryQuerySession();
  await query.setCatalog([item('new', 'new', { kind: 'pdf' }), item('done', 'done', { kind: 'pdf', read: true }), item('note', 'note'),
    item('marked', 'a note marked read before', { read: true }), item('book', 'book', { kind: 'notebook' }), item('file', 'file', { kind: 'attachment', ownerId: 'new' })]);
  await query.setQuery({ read: 'unread' }); assert.deepEqual(query.getSnapshot().ids, ['new']); assert.equal(query.getSnapshot().flat, true);
  await query.setQuery({ read: 'read' }); assert.deepEqual(query.getSnapshot().ids, ['done']);
  await query.setQuery({ read: 'all' }); assert.equal(query.getSnapshot().ids.length, 6);
});

test('new query, clear and catalog replacement invalidate late corpus replies even when acquisition ignores abort', async () => {
  const calls: { signal: AbortSignal; reply: ReturnType<typeof deferred<readonly LibraryCorpusEntry[]>> }[] = [];
  const query = new LibraryQuerySession({ read: async (_, signal) => { const reply = deferred<readonly LibraryCorpusEntry[]>(); calls.push({ signal, reply }); return reply.promise; } });
  await query.setCatalog([item('a', 'first'), item('b', 'second')]);
  const old = query.setQuery({ scope: 'content', text: 'old' }), latest = query.setQuery({ text: 'new' });
  assert.equal(calls[0].signal.aborted, true); assert.equal(query.getSnapshot().loading, true); assert.deepEqual(query.getSnapshot().ids, []);
  calls[1].reply.resolve([{ itemId: 'b', status: 'complete', text: 'new' }]); await latest;
  calls[0].reply.resolve([{ itemId: 'a', status: 'complete', text: 'old' }]); await old;
  assert.deepEqual(query.getSnapshot().ids, ['b']);
  const late = query.setQuery({ text: 'again' }); await query.clear();
  calls[2].reply.resolve([{ itemId: 'b', status: 'complete', text: 'again' }]); await late;
  assert.equal(query.getSnapshot().flat, false); assert.deepEqual(query.getSnapshot().ids, ['a', 'b']);
  const removed = query.setQuery({ scope: 'content', text: 'removed' }), replacement = query.setCatalog([item('a', 'first')]);
  calls[4].reply.resolve([{ itemId: 'a', status: 'complete', text: 'removed' }]); await replacement;
  calls[3].reply.resolve([{ itemId: 'b', status: 'complete', text: 'removed' }]); await removed;
  assert.deepEqual(query.getSnapshot().ids, ['a']);
});

test('coverage and failed acquisition stay explicit, metadata hits survive missing bodies and a retry replaces the error', async () => {
  let fail = true;
  const query = new LibraryQuerySession({ read: async () => {
    if (fail) throw new Error('offline');
    return [{ itemId: 'a', status: 'complete', text: 'body' }, { itemId: 'b', status: 'partial', text: '' }, { itemId: 'c', status: 'unsupported', text: '' }];
  } });
  const items = [item('a', 'wanted'), item('b', 'other'), item('c', 'wanted')]; await query.setCatalog(items);
  await query.setQuery({ scope: 'all', text: 'wanted' });
  assert.deepEqual(query.getSnapshot().ids, ['a', 'c']); assert.deepEqual(query.getSnapshot().missingIds, ['a', 'b', 'c']); assert.match(query.getSnapshot().error, /offline/);
  fail = false; await query.setCatalog(items);
  assert.equal(query.getSnapshot().error, ''); assert.deepEqual(query.getSnapshot().partialIds, ['b']); assert.deepEqual(query.getSnapshot().unsupportedIds, ['c']);
  await query.reveal('a'); assert.equal(query.getSnapshot().query.text, ''); assert.equal(query.getSnapshot().flat, false);
});

test('suspending the scope cancels a body request and never applies its late result after reactivation', async () => {
  const reply = deferred<readonly LibraryCorpusEntry[]>(); let active = true;
  const query = new LibraryQuerySession({ read: async () => reply.promise }, () => active);
  await query.setCatalog([item('a', 'note')]); const pending = query.setQuery({ scope: 'content', text: 'late' });
  active = false; query.cancel(); active = true;
  reply.resolve([{ itemId: 'a', status: 'complete', text: 'late' }]); await pending;
  assert.equal(query.getSnapshot().loading, false); assert.deepEqual(query.getSnapshot().ids, []);
});

test('unchanged poll preserves a slow search and its results while new content heads invalidate the old acquisition', async () => {
  let revision = 'head-one';
  const requests: { signal: AbortSignal; reply: ReturnType<typeof deferred<readonly LibraryCorpusEntry[]>> }[] = [];
  const query = new LibraryQuerySession({ revision: async () => revision, read: async (_, signal) => {
    const reply = deferred<readonly LibraryCorpusEntry[]>(); requests.push({ signal, reply }); return reply.promise;
  } });
  const values = [item('a', 'one')]; await query.setCatalog(values);
  const first = query.setQuery({ scope: 'content', text: 'body' });
  await new Promise(resolve => setImmediate(resolve));
  for (let poll = 0; poll < 5; poll++) await query.setCatalog(structuredClone(values));
  assert.equal(requests.length, 1); assert.equal(requests[0].signal.aborted, false);
  requests[0].reply.resolve([{ itemId: 'a', text: 'body', status: 'complete' }]); await first;
  const settled = query.getSnapshot(); await query.setCatalog(values);
  assert.equal(query.getSnapshot(), settled); assert.equal(requests.length, 1);
  revision = 'head-two'; const changed = query.setCatalog(values);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(requests.length, 2);
  revision = 'head-three'; const newest = query.setCatalog(values);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(requests[1].signal.aborted, true);
  requests[2].reply.resolve([{ itemId: 'a', text: 'different', status: 'complete' }]); await newest;
  requests[1].reply.resolve([{ itemId: 'a', text: 'body', status: 'complete' }]); await changed;
  assert.deepEqual(query.getSnapshot().ids, []);
});

test('polls while scanning a PDF recheck an earlier note once and only repeat a changed search', async () => {
  for (const changed of [true, false]) {
    const finishPdf = deferred<void>(), items = [item('a', 'note'), item('b', 'paper', { kind: 'pdf' })];
    let content = 'old', scans = 0, checks = 0;
    const query = new LibraryQuerySession({
      read: async () => { throw new Error('use scan'); },
      revision: async () => { checks++; return content; },
      scan: async (_, signal, report) => {
        scans++;
        const seen = content;
        report({ itemId: 'a', text: seen, status: 'complete' });
        await finishPdf.promise;
        signal.throwIfAborted();
        report({ itemId: 'b', text: '', status: 'complete' });
        return seen;
      },
    });
    await query.setCatalog(items);
    const search = query.setQuery({ scope: 'content', text: 'fresh' });
    if (changed) content = 'fresh';
    for (let i = 0; i < 3; i++) await query.setCatalog(items);
    assert.equal(scans, 1); assert.equal(checks, 0);
    finishPdf.resolve(); await search;
    assert.equal(checks, 1); assert.equal(scans, changed ? 2 : 1);
    assert.deepEqual(query.getSnapshot().ids, changed ? ['a'] : []);
    assert.equal(query.getSnapshot().loading, false);
  }
});

test('same catalog restarts after suspension or failed initial revision instead of retaining an aborted or uninitialized scan', async () => {
  let failRevision = true, active = true, reads = 0;
  const query = new LibraryQuerySession({ revision: async (_, signal) => {
    signal.throwIfAborted(); if (failRevision) throw new Error('temporary revision failure'); return 'head';
  }, read: async () => { reads++; return [{ itemId: 'a', status: 'complete', text: 'body' }]; } }, () => active);
  const values = [item('a', 'one')]; await query.setCatalog(values);
  await query.setQuery({ scope: 'content', text: 'body' }); assert.match(query.getSnapshot().error, /revision failure/);
  failRevision = false; await query.setCatalog(values);
  assert.equal(reads, 1); assert.deepEqual(query.getSnapshot().ids, ['a']); assert.equal(query.getSnapshot().error, '');
  active = false; query.cancel(); active = true; await query.setCatalog(values);
  assert.equal(reads, 2); assert.deepEqual(query.getSnapshot().ids, ['a']);
});

test('explicit retry recovers a transient body extraction failure even when the content revision is unchanged', async () => {
  let available = false, reads = 0;
  const query = new LibraryQuerySession({ revision: async () => 'unchanged-head-and-resource', read: async () => {
    reads++; return [{ itemId: 'a', status: available ? 'complete' : 'partial', text: available ? 'body' : '' }];
  } });
  const values = [item('a', 'one')]; await query.setCatalog(values); await query.setQuery({ scope: 'content', text: 'body' });
  assert.deepEqual(query.getSnapshot().partialIds, ['a']); available = true;
  await query.setCatalog(values); assert.equal(reads, 1);
  await query.retry(); assert.equal(reads, 2); assert.deepEqual(query.getSnapshot().ids, ['a']); assert.deepEqual(query.getSnapshot().partialIds, []);
});

test('content matches carry a one-line excerpt with its page; name-only matches carry none', async () => {
  const place = (number: number, surface: 'original' | 'translated' = 'original') =>
    ({ pageId: `page-${surface}-${number}`, backgroundRevision: 'rev', surface, number });
  const long = 'Field notes from the second trial: the wheel loader operator keeps the bucket low while the machine moves across the pile.';
  const entries: LibraryCorpusEntry[] = [
    { itemId: 'a', status: 'complete', text: `intro\n${long}\nwheel loader again`, segments: [
      { text: 'intro', kind: 'body', place: place(1) }, { text: long, kind: 'body', place: place(3) },
      { text: 'wheel loader again', kind: 'annotation', place: place(5) }] },
    { itemId: 'b', status: 'complete', text: 'ＷＨＥＥＬ\nLOADER on a translated page', segments: [
      { text: 'ＷＨＥＥＬ\nLOADER on a translated page', kind: 'body', place: place(2, 'translated') }] },
    { itemId: 'c', status: 'complete', text: 'nothing relevant', segments: [{ text: 'nothing relevant', kind: 'body', place: place(1) }] },
  ];
  const query = new LibraryQuerySession({ read: async () => entries });
  await query.setCatalog([item('a', 'Paper A'), item('b', 'Paper B'), item('c', 'Wheel loader handbook')]);
  await query.setQuery({ scope: 'all', text: 'wheel loader' });
  const state = query.getSnapshot();
  assert.deepEqual(state.ids, ['a', 'b', 'c']);
  const a = state.snippets.a;
  assert.equal(a.hit, 'wheel loader'); assert.deepEqual(a.place, place(3)); assert.equal(a.kind, 'body'); assert.equal(a.more, 1);
  assert.ok(a.before.startsWith('…') && a.after.endsWith('…') && a.before.length <= 21 && a.after.length <= 21, `${a.before}|${a.after}`);
  assert.equal(`${a.before}${a.hit}${a.after}`.includes('\n'), false);
  // Wide characters and line breaks match as the search matched them, and the original text is shown.
  assert.equal(state.snippets.b.hit, 'ＷＨＥＥＬ LOADER'); assert.equal(state.snippets.b.place?.surface, 'translated');
  // Matched by name only: no excerpt, the row stays as it was.
  assert.equal(state.snippets.c, undefined);
  await query.setQuery({ scope: 'metadata' }); assert.deepEqual(query.getSnapshot().snippets, {});
});

test('ordering by matches counts the words, puts them as typed first, and settles once everything has been read', async () => {
  const body = (itemId: string, ...texts: string[]): LibraryCorpusEntry => ({ itemId, status: 'complete', text: texts.join('\n'), segments: texts.map(text => ({ text, kind: 'body' })) });
  const entries = [body('few', 'path planning'), body('apart', 'path path path path, then planning'), body('many', 'a path', 'planning of a path\nplanning, path planning'), body('none', 'path')];
  let finish = () => {};
  const query = new LibraryQuerySession({ read: async (_, __, report) => { for (const entry of entries) report!(entry); await new Promise<void>(resolve => { finish = resolve; }); return []; } });
  await query.setCatalog(entries.map(({ itemId }, position) => item(itemId, itemId, { position })));
  // Descending belongs to the other orders: the most matches are always at the top.
  const work = query.setQuery({ scope: 'content', text: 'Path planning', sort: 'matches', descending: true });
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.deepEqual(query.getSnapshot().ids, ['few', 'apart', 'many'], 'rows do not move while results still come in');
  finish(); await work; assert.deepEqual(query.getSnapshot().ids, ['many', 'few', 'apart']);
  // The excerpt is from where the words stand together, and says how often they do elsewhere.
  const { hit, more } = query.getSnapshot().snippets.many; assert.deepEqual([hit, more], ['path planning', 1]);
  assert.deepEqual([query.getSnapshot().snippets.apart.more, query.getSnapshot().snippets.apart.apart], [4, true]);
  await query.setQuery({ text: '' }); assert.equal(query.getSnapshot().flat, false); assert.deepEqual(query.getSnapshot().ids, ['few', 'apart', 'many', 'none']);
  assert.equal(decodeLibraryQuery({ ...query.getSnapshot().query }).sort, 'matches');
});

test('a word the translation keeps is counted once, on the side the excerpt is from', async () => {
  const part = (text: string, surface: 'original' | 'translated') => ({ text, kind: 'body' as const, place: { pageId: surface, backgroundRevision: 'rev', surface, number: 1 } });
  const entry = (itemId: string, ...segments: ReturnType<typeof part>[]): LibraryCorpusEntry => ({ itemId, status: 'complete', text: segments.map(segment => segment.text).join('\n'), segments });
  const query = new LibraryQuerySession({ read: async () => [entry('translated', part('PPO and PPO', 'original'), part('PPO と PPO を使う', 'translated')), entry('plain', part('PPO, PPO, PPO', 'original'))] });
  await query.setCatalog([item('translated', 'A', { position: 0 }), item('plain', 'B', { position: 1 })]);
  await query.setQuery({ scope: 'content', text: 'PPO', sort: 'matches' });
  const { ids, snippets } = query.getSnapshot();
  assert.deepEqual(ids, ['plain', 'translated']); assert.deepEqual([snippets.translated.more, snippets.plain.more], [1, 2]);
  await query.setQuery({ text: '使う' }); assert.deepEqual([query.getSnapshot().snippets.translated.place?.surface, query.getSnapshot().snippets.translated.more], ['translated', 0]);
  // Found only across the two sides, it is still found.
  await query.setQuery({ text: 'and 使う' }); assert.deepEqual(query.getSnapshot().ids, ['translated']);
});

test('widening keeps titles available while body results come in, and ignores a cancelled scan', async () => {
  const gate = deferred<readonly LibraryCorpusEntry[]>();
  let deliver!: (entry: LibraryCorpusEntry) => void;
  const search = new LibraryQuerySession({ read: async (_, _signal, report) => { deliver = report!; return gate.promise; } });
  await search.setCatalog([item('a', 'Alpha'), item('b', 'Beta')]);
  await search.setQuery({ text: 'Alpha' });
  const scan = search.setQuery({ scope: 'all' });
  assert.deepEqual(search.getSnapshot().ids, ['a']);
  deliver({ itemId: 'b', text: 'Alpha', status: 'complete' });
  assert.deepEqual(search.getSnapshot().ids, ['a', 'b']);
  assert.deepEqual(search.getSnapshot().progress, { done: 1, total: 2 });
  await search.setQuery({ text: 'Beta', scope: 'metadata' });
  deliver({ itemId: 'a', text: 'Alpha', status: 'complete' });
  gate.resolve([]); await scan;
  assert.deepEqual(search.getSnapshot().ids, ['b']);
});

test('streamed results append while searching and only changed bodies are rematched on refresh', async () => {
  const reads: string[] = [], gate = deferred<void>();
  let revision = '1';
  const query = new LibraryQuerySession({
    read: async () => [], revision: async () => revision,
    async scan(_, _signal, report, reuse) {
      for (const id of ['b', 'a']) {
        if (reuse?.(id, id === 'a' ? revision : 'same')) continue;
        reads.push(id);
        report({ itemId: id, status: 'complete', text: id === 'b' || revision === '1' ? 'term' : 'other' });
      }
      await gate.promise; return revision;
    },
  });
  const items = [item('a', 'A'), item('b', 'B')];
  await query.setCatalog(items);
  const scanning = query.setQuery({ text: 'term', scope: 'content', sort: 'title' });
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.deepEqual(query.getSnapshot().ids, ['b', 'a']);
  gate.resolve(); await scanning;
  assert.deepEqual(query.getSnapshot().ids, ['a', 'b']);
  revision = '2'; await query.setCatalog(items);
  assert.deepEqual(reads, ['b', 'a', 'a']); assert.deepEqual(query.getSnapshot().ids, ['b']);
  await query.setQuery({ text: 'other' });
  assert.deepEqual(query.getSnapshot().ids, ['a']);
});
