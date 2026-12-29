import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DocumentEditSession } from '../../../src/features/reader/edit/DocumentEditSession.ts';
import { DocumentEditSessions } from '../../../src/features/reader/DocumentEditSessions.ts';
import { createPageQueue } from '../../../src/adapters/browser/pageQueue.ts';
import { DurableEditRepository } from '../../../src/runtime/edits/repository.ts';
import { EditMemoryDatabase } from '../../support/editMemoryDatabase.ts';
import type { CommitResult, EditIntentRepository } from '../../../src/runtime/edits/ports.ts';
import type { AnnotationChange, EditBatch, InkObject, PageEditBatch } from '../../../src/runtime/edits/contracts.ts';
import { pageExpectation } from '../../../src/runtime/edits/documentPages.ts';

const fixture = JSON.parse(readFileSync(new URL('../../../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8'));
const annotation: InkObject = fixture.batches[0].changes[0].annotation;

test('document resolution uses the target journal, survives unknown restart, and keeps late heads', async () => {
  let lose = true; const attempts: string[] = [];
  const repository = new DurableEditRepository({ accountId: 'fixture', libraryId: fixture.libraryId, epoch: 'session' }, new EditMemoryDatabase());
  await repository.initialize(fixture.document);
  const first: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  const second: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  await repository.receive([first, second]);
  const commit = repository.commit.bind(repository);
  repository.commit = async (batch, history) => {
    if (batch.kind === 'resolution') { attempts.push(batch.id); const result = await commit(batch, history); if (lose) { lose = false; return { status: 'unknown', reason: 'lost reply' }; } return result; }
    return commit(batch, history);
  };
  const session = new DocumentEditSession(repository, fixture.document.id); assert.equal(await session.refresh(), true);
  assert.equal(session.checkout(first.id), true); const heads = [...session.getSnapshot().heads];
  assert.equal(session.conflictVersions().length, 2); assert.equal(await session.resolveConflict(first.id, heads), false);
  assert.equal(session.canNavigate(), false);
  const registry = new DocumentEditSessions(repository); await registry.initialize();
  assert.deepEqual(registry.getSnapshot().unhandledTargets, []);
  const recovered = registry.get(fixture.document.id); assert.equal(recovered.getSnapshot().ready, true);
  assert.equal(recovered.canNavigate(), false); await recovered.retry(); assert.equal(recovered.canNavigate(), true);
  assert.equal(attempts.length, 2); assert.equal(attempts[0], attempts[1]); assert.equal(recovered.getSnapshot().canUndo, false);
  const late: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  await repository.receive([late]); await recovered.refresh(); assert.equal(recovered.getSnapshot().heads.length, 2);
});

test('document resolution rejects a newly arrived head and keeps all branches', async () => {
  const repository = new DurableEditRepository({ accountId: 'fixture', libraryId: fixture.libraryId, epoch: 'session' }, new EditMemoryDatabase());
  await repository.initialize(fixture.document);
  const first: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  const second: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  const late: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  await repository.receive([first, second]); const commit = repository.commit.bind(repository); let inject = true;
  repository.commit = async (batch, history) => { if (batch.kind === 'resolution' && inject) { inject = false; await repository.receive([late]); } return commit(batch, history); };
  const session = new DocumentEditSession(repository, fixture.document.id); await session.refresh(); session.checkout(first.id);
  assert.equal(await session.resolveConflict(first.id, session.getSnapshot().heads), false);
  assert.equal(session.canNavigate(), false); assert.equal(session.canDiscardRejectedResolution(), true);
  assert.equal(await session.discardRejectedResolution(), true); assert.equal(session.getSnapshot().heads.length, 3);
  assert.deepEqual((await repository.read(fixture.document.id)).heads.sort(), [first.id, second.id, late.id].sort());
});

test('cold multihead document can compare and explicitly choose without adopting a winner', async () => {
  const repository = new DurableEditRepository({ accountId: 'fixture', libraryId: fixture.libraryId, epoch: 'session' }, new EditMemoryDatabase());
  await repository.initialize(fixture.document);
  const first: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  const second: PageEditBatch = { ...structuredClone(fixture.batches[0]), id: crypto.randomUUID() };
  await repository.receive([first, second]); const session = new DocumentEditSession(repository, fixture.document.id);
  assert.equal(await session.refresh(), true); assert.equal(session.getSnapshot().document, null);
  assert.equal(session.canNavigate(), true); assert.equal(session.conflictVersions().length, 2);
  assert.equal(session.checkout(first.id), true); assert.equal(session.getSnapshot().selectedVersion, first.id);
  assert.deepEqual((await repository.read(fixture.document.id)).heads.sort(), [first.id, second.id].sort());
});
async function setup(wrap: (repository: EditIntentRepository) => EditIntentRepository = value => value) {
  const repository = new DurableEditRepository({ accountId: 'fixture', libraryId: fixture.libraryId, epoch: 'session' }, new EditMemoryDatabase());
  await repository.initialize(fixture.document);
  const session = new DocumentEditSession(wrap(repository), fixture.document.id);
  assert.equal(await session.refresh(), true);
  const token = Symbol('surface'), pageId = fixture.document.pages[0].id;
  assert.equal(session.claimPage(pageId, token), true);
  return { repository, session, token, pageId };
}

test('one session carries ink, page copy, and another page edit through one durable Undo/Redo history', async () => {
  const { repository, session, token, pageId } = await setup();
  assert.equal((await session.editPage(pageId, token, [{ type: 'create', annotation }])).status, 'applied');
  const copy = structuredClone(session.getSnapshot().document!.pages[0]); copy.id = crypto.randomUUID();
  copy.annotations = copy.annotations.map(value => ({ ...value, id: crypto.randomUUID() }));
  assert.equal((await session.editDocument([{ type: 'insert', index: 1, page: copy }])).status, 'applied');
  const second = Symbol('second'); session.claimPage(copy.id, second);
  const extra = { ...structuredClone(annotation), id: crypto.randomUUID() };
  await session.editPage(copy.id, second, [{ type: 'create', annotation: extra }]);
  assert.equal(session.getSnapshot().document!.pages[1].annotations.length, 2);
  await session.undo(); assert.equal(session.getSnapshot().document!.pages[1].annotations.length, 1);
  await session.undo(); assert.equal(session.getSnapshot().document!.pages.length, 2);
  await session.undo(); assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 0);
  const remounted = new DocumentEditSession(repository, fixture.document.id); await remounted.refresh();
  assert.equal(remounted.getSnapshot().canRedo, true); assert.equal(remounted.getSnapshot().canUndo, false);
  await remounted.redo(); await remounted.redo(); await remounted.redo();
  assert.equal(remounted.getSnapshot().document!.pages[1].annotations.length, 2);
  assert.ok(remounted.getSnapshot().affectedPages.includes(copy.id));
});

test('response loss plus Undo preserves the original until same-ID acceptance and a durable inverse', async () => {
  let release!: (result: CommitResult) => void, first = true;
  const sent: EditBatch[] = [];
  const { repository, session, token, pageId } = await setup(value => ({ ...value, commit: async (batch, history) => {
    sent.push(structuredClone(batch));
    const result = await value.commit(batch, history);
    if (first) { first = false; return new Promise(resolve => { release = resolve; }); }
    return result;
  } }));
  const saving = session.editPage(pageId, token, [{ type: 'create', annotation }]);
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(session.canNavigate(), false); assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1);
  const undoing = session.undo(); release({ status: 'unknown', reason: 'response-lost' });
  await saving; await undoing;
  assert.equal(session.getSnapshot().phase, 'unknown');
  assert.equal(await session.refresh(), false);
  await session.retry();
  assert.deepEqual(sent[0], sent[1]); assert.equal(sent.length, 3);
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 0);
  assert.equal(session.canNavigate(), true);
  const restart = new DocumentEditSession(repository, fixture.document.id); await restart.refresh();
  assert.equal(restart.getSnapshot().canRedo, true);
  await restart.redo(); assert.equal(restart.getSnapshot().document!.pages[0].annotations[0].id, annotation.id);
});

test('save failure keeps content and blocks transitions; exact retry repairs durability without a second operation', async () => {
  let fail = true;
  const { session, token, pageId } = await setup(value => ({ ...value,
    commit: (batch, history) => fail ? Promise.resolve({ status: 'aborted', reason: 'disk-full' }) : value.commit(batch, history),
  }));
  const result = await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  assert.equal(result.status, 'applied'); assert.equal(session.getSnapshot().phase, 'aborted');
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1);
  assert.equal(session.canNavigate(), false);
  assert.deepEqual(await session.editDocument([]), { status: 'refused', reason: 'pending-save' });
  fail = false; await session.retry(); assert.equal(session.getSnapshot().phase, 'idle');
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1); assert.equal(session.getSnapshot().canUndo, true);
});

test('owner tokens and input phases prevent stale edits, double ownership and navigation during drawing or text', async () => {
  const { session, token, pageId } = await setup(), other = Symbol('stale');
  assert.throws(() => session.getSnapshot().document!.pages.splice(0, 1), TypeError);
  assert.equal(session.claimPage(pageId, other), false);
  assert.deepEqual(await session.editPage(pageId, other, []), { status: 'refused', reason: 'editor-owner' });
  session.setInput(pageId, token, 'drawing'); session.releasePage(pageId, other);
  assert.equal(session.claimPage(pageId, token), true);
  assert.equal(session.canNavigate(), false);
  assert.deepEqual(await session.editDocument([]), { status: 'refused', reason: 'input-active' });
  session.setInput(pageId, token, 'text'); assert.equal(session.canNavigate(), false);
  session.releasePage(pageId, token); assert.equal(session.canNavigate(), true);
  assert.equal(session.setInput(pageId, token, 'idle'), false);
  assert.deepEqual(await session.editDocument([{ type: 'move', expected: pageExpectation(session.getSnapshot().document!.pages[0]), index: 0 }]), { status: 'unchanged' });
});

test('an external branch never replaces a pending preview or becomes an automatic adoption', async () => {
  const { repository, session, token, pageId } = await setup();
  const remote: PageEditBatch = { ...fixture.batches[0], id: crypto.randomUUID(), expected: { ...fixture.batches[0].expected, pageId: fixture.document.pages[1].id } };
  await repository.receive([remote]);
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  assert.equal(session.getSnapshot().heads.length, 2);
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1);
  assert.equal(session.setInput(pageId, token, 'drawing'), false, 'unresolved branches cannot accept an uncommittable gesture');
  assert.deepEqual(await session.editPage(pageId, token, []), { status: 'refused', reason: 'checkout-required' });
  assert.equal(session.checkout(session.getSnapshot().document!.version), true);
  await session.refresh(session.getSnapshot().document!.version);
  assert.equal((await session.editPage(pageId, token, [{ type: 'delete', id: annotation.id }])).status, 'applied');
  assert.equal(session.getSnapshot().heads.length, 2);
});

for (const phase of ['drawing', 'text'] as const) {
  test(`remote refresh cannot replace the ${phase} input base, including a read already in flight`, async () => {
    let holdRead = false, release!: () => void, entered!: () => void;
    const readStarted = new Promise<void>(resolve => { entered = resolve; });
    const readGate = new Promise<void>(resolve => { release = resolve; });
    const { repository, session, token, pageId } = await setup(value => ({ ...value, read: async id => {
      const result = await value.read(id);
      if (holdRead) { entered(); await readGate; }
      return result;
    } }));
    const initial = session.getSnapshot().document!.version;
    const remote: PageEditBatch = { ...fixture.batches[0], id: crypto.randomUUID() };
    await repository.receive([remote]);
    assert.equal(session.setInput(pageId, token, phase), true);
    assert.equal(await session.refresh(), false);
    assert.equal(session.getSnapshot().document!.version, initial);
    session.setInput(pageId, token, 'idle');
    holdRead = true;
    const refreshing = session.refresh(); await readStarted;
    session.setInput(pageId, token, phase);
    session.setInput(pageId, token, 'idle');
    release();
    assert.equal(await refreshing, false, 'a completed input still invalidates an older read');
    assert.equal(session.getSnapshot().document!.version, initial);
    holdRead = false;
    assert.equal(await session.refresh(), true);
    assert.equal(session.getSnapshot().document!.version, remote.id);
  });
}

for (const failPoll of [false, true]) {
  test(`pending Undo keeps its inverse selection through a superseding poll${failPoll ? ' and a read failure' : ''}`, async () => {
    let releaseCommit!: () => void, commitEntered!: () => void, readEntered!: () => void;
    const commitStarted = new Promise<void>(resolve => { commitEntered = resolve; });
    const commitGate = new Promise<void>(resolve => { releaseCommit = resolve; });
    const readStarted = new Promise<void>(resolve => { readEntered = resolve; });
    const reads: { resolve(): void; reject(error: Error): void }[] = [];
    let firstCommit = true, holdRead = false, inverseId = '';
    const { repository, session, token, pageId } = await setup(value => ({ ...value,
      commit: async (batch, history) => {
        const result = await value.commit(batch, history);
        if (history?.action?.kind === 'undo') inverseId = batch.id;
        if (firstCommit) { firstCommit = false; commitEntered(); await commitGate; }
        return result;
      },
      read: async id => {
        const result = await value.read(id);
        if (holdRead) {
          await new Promise<void>((resolve, reject) => { reads.push({ resolve, reject }); readEntered(); });
        }
        return result;
      },
    }));
    const saving = session.editPage(pageId, token, [{ type: 'create', annotation }]);
    await commitStarted;
    await repository.receive([{ ...fixture.batches[0], id: crypto.randomUUID(),
      changes: [{ type: 'create', annotation: { ...annotation, id: crypto.randomUUID() } }] }]);
    const undoing = session.undo();
    holdRead = true; releaseCommit(); await readStarted;
    assert.equal(session.getSnapshot().ready, false);
    assert.equal(session.canNavigate(), true);
    const pollStarted = new Promise<void>(resolve => { readEntered = resolve; });
    const poll = session.refresh(); await pollStarted;
    reads[0].resolve(); await saving; await undoing;
    if (failPoll) reads[1].reject(new Error('temporary read failure'));
    else reads[1].resolve();
    assert.equal(await poll, !failPoll);
    holdRead = false;
    assert.equal(await session.refresh(), true);
    assert.equal(session.getSnapshot().heads.length, 2);
    assert.ok(session.getSnapshot().heads.includes(inverseId));
    assert.equal(session.getSnapshot().selectedVersion, inverseId);
    assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 0);
    assert.equal(session.getSnapshot().canRedo, true);
  });
}

test('explicit checkout cancels an in-flight preferred selection and its retry intent', async () => {
  let holdRead = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { repository, session, token, pageId } = await setup(value => ({ ...value, read: async id => {
    const result = await value.read(id);
    if (holdRead) { entered(); await gate; }
    return result;
  } }));
  const root = session.getSnapshot().selectedVersion!;
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  const local = session.getSnapshot().selectedVersion!;
  await repository.receive([{ ...fixture.batches[0], id: crypto.randomUUID() }]);
  holdRead = true;
  const refreshing = session.refresh(local); await started;
  assert.equal(session.checkout(root), true);
  release(); assert.equal(await refreshing, false);
  assert.equal(session.getSnapshot().selectedVersion, root);
  holdRead = false;
  assert.equal(await session.refresh(), true);
  assert.equal(session.getSnapshot().selectedVersion, root, 'default polling must not resurrect the cancelled preferred selection');
});

function textAnnotation(id: string, text = 'draft text'): InkObject {
  return { ...structuredClone(annotation), id,
    geometry: { kind: 'text', text, widthPt: 120, heightPt: 24, fontSizePt: 12, fontFamily: 'sans-serif' } };
}

for (const rejectRead of [false, true]) test(`guarded refresh cancellation preserves selected branch and history${rejectRead ? ' on read failure' : ''}`, async () => {
  let hold = false, cancel = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { repository, session, token, pageId } = await setup(value => ({ ...value, read: async id => {
    const result = await value.read(id);
    if (hold) { entered(); await gate; if (rejectRead) throw new Error('late failure'); }
    return result;
  } }));
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  const selected = session.getSnapshot().selectedVersion!, remote = { ...fixture.batches[0], id: crypto.randomUUID() };
  await repository.receive([remote]); await session.refresh();
  const before = session.getSnapshot(); hold = true;
  const refreshing = session.refresh(remote.id, () => !cancel); await started;
  cancel = true; release(); assert.equal(await refreshing, false);
  assert.equal(session.getSnapshot(), before, 'no state, error or history notification for the canceled read');
  hold = false; assert.equal(await session.refresh(), true);
  assert.equal(session.getSnapshot().selectedVersion, selected, 'canceled preference cannot survive into default poll');
  assert.equal(session.getSnapshot().canUndo, true);
});

test('guarded refresh refuses a former head before adopting its document or history', async () => {
  const { session, token, pageId } = await setup();
  const ancestor = session.getSnapshot().selectedVersion!;
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  const before = session.getSnapshot();
  assert.equal(await session.refresh(ancestor, (document, heads) => {
    assert.equal(document?.version, ancestor); assert.equal(Object.isFrozen(document), true);
    return heads.includes(ancestor);
  }), false);
  assert.equal(session.getSnapshot(), before);
  assert.equal(await session.refresh(), true); assert.equal(session.getSnapshot().selectedVersion, before.selectedVersion);
  assert.equal(session.getSnapshot().canUndo, true);
});

test('guarded refresh leaves a newly discovered recovery intent raw and does not install its pending preview', async () => {
  const { repository, session, pageId } = await setup();
  const before = session.getSnapshot();
  const writer = new DocumentEditSession({ ...repository, commit: async () => ({ status: 'aborted', reason: 'offline' }) }, fixture.document.id);
  await writer.refresh(); const owner = Symbol('writer'); writer.claimPage(pageId, owner);
  await writer.editPage(pageId, owner, [{ type: 'create', annotation }]);
  const raw = await repository.readIntent(fixture.document.id); assert.ok(raw);
  let called = false;
  assert.equal(await session.refresh(before.selectedVersion!, () => { called = true; return true; }), false);
  assert.equal(called, false); assert.equal(session.getSnapshot(), before);
  assert.deepEqual(await repository.readIntent(fixture.document.id), raw);
  assert.equal(await session.refresh(), true); assert.equal(session.getSnapshot().phase, raw.intent.dispatched ? 'unknown' : 'aborted');
});

test('guarded refresh adopts an admitted current branch and rechecks generation after the callback', async () => {
  const { repository, session, token, pageId } = await setup();
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  const local = session.getSnapshot().selectedVersion!, remote = { ...fixture.batches[0], id: crypto.randomUUID() };
  await repository.receive([remote]); await session.refresh();
  assert.equal(await session.refresh(remote.id, (document, heads) => document?.version === remote.id && heads.includes(remote.id)), true);
  assert.equal(session.getSnapshot().selectedVersion, remote.id);
  assert.equal(await session.refresh(remote.id, () => { session.checkout(local); return true; }), false);
  assert.equal(session.getSnapshot().selectedVersion, local);
});

test('selection and text draft survive surface release, keep navigation guarded, and resume under a new owner', async () => {
  const { session, token, pageId } = await setup();
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  assert.equal(session.setSelection(pageId, token, [annotation.id]), true);
  const id = crypto.randomUUID(), baseVersion = session.getSnapshot().selectedVersion;
  assert.equal(session.beginText(pageId, token, { id, at: { x: 72, y: 144 }, text: 'first' }), true);
  assert.equal(session.updateText(pageId, token, 'retained draft'), true);
  assert.equal(session.setInput(pageId, token, 'idle'), false);
  assert.equal(session.setInput(pageId, token, 'drawing'), false);
  session.releasePage(pageId, token);
  assert.equal(session.getSnapshot().inputActive, true);
  assert.equal(session.canNavigate(), false);
  assert.equal(await session.refresh(), false);
  const replacement = Symbol('remounted');
  assert.equal(session.claimPage(pageId, replacement), true);
  assert.equal(session.claimPage(pageId, token), false);
  assert.equal(session.updateText(pageId, token, 'stale owner'), false);
  assert.equal(session.cancelText(pageId, token), false);
  assert.equal(session.setSelection(pageId, token, []), false);
  assert.deepEqual(session.getSnapshot().surfaces[pageId], {
    selectedIds: [annotation.id], textDraft: { id, at: { x: 72, y: 144 }, text: 'retained draft', baseVersion }, annotationDraft: null,
  });
  assert.throws(() => session.getSnapshot().surfaces[pageId].selectedIds.push('mutate'), TypeError);
  assert.equal(session.cancelText(pageId, replacement), true);
  assert.equal(session.canNavigate(), true);
  assert.equal(session.getSnapshot().selectedVersion, baseVersion, 'cancel creates no history command');
  assert.deepEqual(session.getSnapshot().surfaces[pageId].selectedIds, [annotation.id]);
});

test('text starts only for a new ID or existing text and excludes other page input even without an owner', async () => {
  const { session, token, pageId } = await setup();
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  assert.equal(session.beginText(pageId, token, { id: annotation.id, at: { x: 0, y: 0 }, text: '' }), false);
  assert.equal(session.beginText('missing', token, { id: crypto.randomUUID(), at: { x: 0, y: 0 }, text: '' }), false);
  const text = textAnnotation(crypto.randomUUID());
  await session.editPage(pageId, token, [{ type: 'create', annotation: text }]);
  assert.equal(session.beginText(pageId, token, { id: text.id, at: { x: 2, y: 3 }, text: 'edit existing' }), true);
  const otherPage = session.getSnapshot().document!.pages[1].id, other = Symbol('other page');
  session.claimPage(otherPage, other);
  session.releasePage(pageId, token);
  assert.equal(session.canEditPage(otherPage, other), false);
  assert.equal(session.setInput(otherPage, other, 'drawing'), false);
  assert.equal(session.beginText(otherPage, other, { id: crypto.randomUUID(), at: { x: 0, y: 0 }, text: '' }), false);
  assert.deepEqual(await session.editDocument([]), { status: 'refused', reason: 'input-active' });
  assert.deepEqual(await session.commitPageInput(otherPage, other, []), { status: 'refused', reason: 'input-active' });
});

test('text commit validation and stale version refusals preserve draft and owner input', async () => {
  const { session, token, pageId } = await setup();
  const id = crypto.randomUUID();
  session.beginText(pageId, token, { id, at: { x: 12, y: 24 }, text: 'keep this' });
  const draft = session.getSnapshot().surfaces[pageId].textDraft;
  const changes = [{ type: 'create' as const, annotation: textAnnotation(id, 'keep this') }];
  assert.deepEqual(await session.commitPageInput(pageId, token, changes, crypto.randomUUID()), { status: 'refused', reason: 'stale-version' });
  assert.deepEqual(await session.commitPageInput(pageId, Symbol('wrong'), changes), { status: 'refused', reason: 'editor-owner' });
  assert.equal((await session.commitPageInput(pageId, token, [{ type: 'create', annotation: { ...textAnnotation(id, 'keep this'), style: { ...annotation.style, widthPt: -1 } } }])).status, 'refused');
  assert.equal(session.getSnapshot().surfaces[pageId].textDraft, draft);
  assert.equal(session.getSnapshot().inputActive, true);
  assert.equal(session.canNavigate(), false);
  assert.equal((await session.commitPageInput(pageId, token, changes, draft!.baseVersion)).status, 'applied');
  assert.equal(session.getSnapshot().surfaces[pageId].textDraft, null);
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1);
});

test('accepted text commit atomically replaces draft with pending canonical content and retries the exact command', async () => {
  let fail = true;
  const sent: EditBatch[] = [];
  const { session, token, pageId } = await setup(value => ({ ...value, commit: async (batch, history) => {
    sent.push(structuredClone(batch));
    return fail ? { status: 'aborted', reason: 'disk-full' } : value.commit(batch, history);
  } }));
  const id = crypto.randomUUID();
  session.beginText(pageId, token, { id, at: { x: 12, y: 24 }, text: 'durable retry' });
  const observations: { phase: string; input: boolean; draft: boolean; navigate: boolean; annotations: number }[] = [];
  const unsubscribe = session.subscribe(() => {
    const state = session.getSnapshot();
    observations.push({ phase: state.phase, input: state.inputActive, draft: !!state.surfaces[pageId].textDraft,
      navigate: session.canNavigate(), annotations: state.document!.pages[0].annotations.length });
  });
  assert.equal((await session.commitPageInput(pageId, token, [{ type: 'create', annotation: textAnnotation(id, 'durable retry') }])).status, 'applied');
  unsubscribe();
  assert.ok(observations.length > 0);
  assert.ok(observations.every(value => !value.navigate && !value.input && !value.draft && value.annotations === 1));
  assert.equal(session.getSnapshot().phase, 'aborted');
  session.releasePage(pageId, token);
  assert.equal(session.canNavigate(), false);
  fail = false; await session.retry();
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(session.getSnapshot().phase, 'idle');
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 1);
  await session.undo();
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 0);
});

test('text draft invalidates an earlier remote read and remains guarded across release and cancel', async () => {
  let holdRead = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { repository, session, token, pageId } = await setup(value => ({ ...value, read: async id => {
    const result = await value.read(id);
    if (holdRead) { entered(); await gate; }
    return result;
  } }));
  const initial = session.getSnapshot().selectedVersion!;
  const remote: PageEditBatch = { ...fixture.batches[0], id: crypto.randomUUID() };
  await repository.receive([remote]);
  holdRead = true; const refreshing = session.refresh(); await started;
  session.beginText(pageId, token, { id: crypto.randomUUID(), at: { x: 20, y: 30 }, text: 'unsubmitted' });
  session.releasePage(pageId, token);
  release(); assert.equal(await refreshing, false);
  assert.equal(session.getSnapshot().selectedVersion, initial);
  assert.equal(await session.refresh(), false);
  const remounted = Symbol('replacement'); session.claimPage(pageId, remounted);
  assert.equal(session.cancelText(pageId, remounted), true);
  holdRead = false; assert.equal(await session.refresh(), true);
  assert.equal(session.getSnapshot().selectedVersion, remote.id);
});

test('an open new text draft rejects unrelated, mixed, mismatched and empty commits without changing any state or history', async () => {
  const { repository, session, token, pageId } = await setup();
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  const id = crypto.randomUUID(), text = 'must retain this draft';
  session.beginText(pageId, token, { id, at: { x: 12, y: 24 }, text });
  const matching: AnnotationChange = { type: 'create', annotation: textAnnotation(id, text) };
  const rejected: AnnotationChange[][] = [
    [{ type: 'delete', id: annotation.id }],
    [{ type: 'create', annotation: textAnnotation(crypto.randomUUID(), text) }],
    [matching, { type: 'delete', id: annotation.id }],
    [],
    [{ type: 'create', annotation: textAnnotation(id, 'different text') }],
    [{ type: 'create', annotation: { ...annotation, id } }],
    [{ type: 'update', annotation: textAnnotation(id, text) }],
  ];
  const state = session.getSnapshot(), durable = await repository.read(fixture.document.id);
  let notifications = 0;
  const unsubscribe = session.subscribe(() => { notifications++; });
  for (const changes of rejected) {
    assert.deepEqual(await session.commitPageInput(pageId, token, changes), { status: 'refused', reason: 'text-draft-operation-required' });
    assert.equal(session.getSnapshot(), state);
    assert.equal(session.canNavigate(), false);
  }
  unsubscribe();
  assert.equal(notifications, 0);
  assert.deepEqual(await repository.read(fixture.document.id), durable);
  assert.equal((await session.commitPageInput(pageId, token, [matching])).status, 'applied');
  assert.equal(session.getSnapshot().surfaces[pageId].textDraft, null);
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 2);
});

test('an edited existing text draft requires its matching update; only unchanged existing text accepts an empty commit', async () => {
  const { repository, session, token, pageId } = await setup();
  const id = crypto.randomUUID(), original = textAnnotation(id, 'original text');
  await session.editPage(pageId, token, [{ type: 'create', annotation: original }]);
  session.beginText(pageId, token, { id, at: { x: 12, y: 24 }, text: 'modified text' });
  const state = session.getSnapshot(), durable = await repository.read(fixture.document.id);
  for (const changes of [[], [{ type: 'create', annotation: textAnnotation(id, 'modified text') }]] as AnnotationChange[][]) {
    assert.deepEqual(await session.commitPageInput(pageId, token, changes), { status: 'refused', reason: 'text-draft-operation-required' });
    assert.equal(session.getSnapshot(), state);
  }
  assert.deepEqual(await repository.read(fixture.document.id), durable);
  assert.equal((await session.commitPageInput(pageId, token, [{ type: 'update', annotation: textAnnotation(id, 'modified text') }])).status, 'applied');
  assert.equal(session.getSnapshot().surfaces[pageId].textDraft, null);
  session.beginText(pageId, token, { id, at: { x: 12, y: 24 }, text: 'modified text' });
  const version = session.getSnapshot().selectedVersion, afterUpdate = await repository.read(fixture.document.id);
  assert.deepEqual(await session.commitPageInput(pageId, token, []), { status: 'unchanged' });
  assert.equal(session.getSnapshot().selectedVersion, version);
  assert.equal(session.getSnapshot().surfaces[pageId].textDraft, null);
  assert.equal(session.canNavigate(), true);
  assert.deepEqual(await repository.read(fixture.document.id), afterUpdate, 'unchanged save creates no history entry');
});

test('document builders are not invoked while input, detached text drafts, or pending saves hold the session', async () => {
  const { session, token, pageId } = await setup(value => ({ ...value, commit: async () => ({ status: 'aborted', reason: 'disk-full' }) }));
  let calls = 0;
  const build = () => { calls++; return []; };
  session.setInput(pageId, token, 'drawing');
  assert.deepEqual(await session.buildDocumentEdit(build), { status: 'refused', reason: 'input-active' });
  session.setInput(pageId, token, 'idle');
  session.beginText(pageId, token, { id: crypto.randomUUID(), at: { x: 10, y: 20 }, text: 'held' });
  session.releasePage(pageId, token);
  assert.deepEqual(await session.buildDocumentEdit(build), { status: 'refused', reason: 'input-active' });
  session.claimPage(pageId, token); session.cancelText(pageId, token);
  await session.editPage(pageId, token, [{ type: 'create', annotation }]);
  assert.deepEqual(await session.buildDocumentEdit(build), { status: 'refused', reason: 'pending-save' });
  assert.equal(calls, 0);
});

test('document builder exceptions and attempts to mutate its immutable base preserve state and history', async () => {
  const { repository, session } = await setup();
  const state = session.getSnapshot(), durable = await repository.read(fixture.document.id);
  const failed = await session.buildDocumentEdit(() => { throw new Error('invalid paper size'); });
  assert.equal(failed.status, 'refused');
  assert.equal(session.getSnapshot(), state);
  const mutated = await session.buildDocumentEdit(document => {
    document.pages[0].widthPt = 0; return [];
  });
  assert.equal(mutated.status, 'refused');
  assert.equal(session.getSnapshot(), state);
  assert.deepEqual(await repository.read(fixture.document.id), durable);
});

test('document builder receives the committed ID and base synchronously and exact retry never invokes it again', async () => {
  let fail = true;
  const sent: EditBatch[] = [];
  const { session, repository, pageId } = await setup(value => ({ ...value, commit: async (batch, history) => {
    sent.push(structuredClone(batch));
    return fail ? { status: 'aborted', reason: 'disk-full' } : value.commit(batch, history);
  } }));
  const parent = session.getSnapshot().document!.version;
  let builtId = '', calls = 0;
  const saving = session.buildDocumentEdit((document, batchId) => {
    calls++; builtId = batchId;
    assert.equal(document.version, parent);
    assert.ok(Object.isFrozen(document.pages[0]));
    return [{ type: 'move', expected: pageExpectation(document.pages[0]), index: 1 }];
  });
  assert.equal(calls, 1);
  assert.equal(session.getSnapshot().phase, 'saving');
  assert.equal(session.canNavigate(), false);
  assert.equal((await saving).status, 'applied');
  assert.equal(sent[0].id, builtId);
  assert.deepEqual(sent[0].parents, [parent]);
  fail = false; await session.retry();
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(calls, 1);
  assert.equal(session.getSnapshot().document!.pages[1].id, pageId);
  const reopened = new DocumentEditSession(repository, fixture.document.id); await reopened.refresh();
  await reopened.undo();
  assert.equal(reopened.getSnapshot().document!.pages[0].id, pageId);
});

const stroke = (): AnnotationChange & { type: 'create' } => ({ type: 'create', annotation: { ...structuredClone(annotation), id: crypto.randomUUID() } });

test('pending strokes and immediate Undo survive closing during a save, then replay once', async () => {
  const { repository, pageId } = await setup();
  const store = new Map<string, string>();
  const backup = createPageQueue(repository.scope, f => f(), {
    get length() { return store.size; }, key: i => [...store.keys()][i] ?? null, clear: () => store.clear(),
    getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); },
  });
  let started!: () => void;
  const firstSaving = new Promise<void>(resolve => { started = resolve; });
  const slow = new DocumentEditSession({ ...repository, commit: async () => { started(); return new Promise<CommitResult>(() => {}); } },
    fixture.document.id, undefined, undefined, backup);
  await slow.refresh();
  const owner = Symbol('page'); slow.claimPage(pageId, owner);
  const a = stroke(), b = stroke(), c = stroke();
  const draw = (change: AnnotationChange) => {
    assert.ok(slow.setInput(pageId, owner, 'drawing'));
    void slow.commitPageInput(pageId, owner, [change], slow.getSnapshot().document!.version);
  };
  draw(a); await firstSaving;
  draw(b); void slow.undo(); draw(c);
  assert.equal(slow.getSnapshot().waiting, 3);
  assert.deepEqual(backup.targets(), [fixture.document.id]);
  const registry = new DocumentEditSessions(repository, undefined, undefined, undefined, undefined, backup);
  await registry.initialize();
  const restored = registry.get(fixture.document.id);
  const ids = () => restored.getSnapshot().document!.pages[0].annotations.map(value => value.id);
  assert.deepEqual(ids(), [a.annotation.id, c.annotation.id]);
  assert.equal(restored.getSnapshot().phase, 'saving');
  await restored.retry();
  assert.deepEqual(ids(), [a.annotation.id, c.annotation.id]);
  assert.deepEqual(backup.targets(), []);
  assert.equal((await repository.read(fixture.document.id)).checkpoint.batches.length, 4);
  await restored.undo(); assert.deepEqual(ids(), [a.annotation.id]);
});

test('recovery skips an already committed stroke when the journal has cleared', async () => {
  const { repository, pageId } = await setup();
  let raw: unknown;
  const backup = { scope: repository.scope, targets: () => [fixture.document.id], read: () => raw,
    write: (_id: string, value: unknown) => { raw = structuredClone(value); }, remove: () => { raw = undefined; } };
  const slow = new DocumentEditSession({ ...repository, commit: async () => new Promise<CommitResult>(() => {}) },
    fixture.document.id, undefined, undefined, backup);
  await slow.refresh();
  const owner = Symbol('page'); slow.claimPage(pageId, owner);
  for (let i = 0; i < 2; i++) {
    assert.ok(slow.setInput(pageId, owner, 'drawing'));
    void slow.commitPageInput(pageId, owner, [stroke()], slow.getSnapshot().document!.version);
  }
  const [first] = raw as {batch: PageEditBatch}[];
  const clean = await setup();
  await clean.repository.commit(first.batch);
  const restored = new DocumentEditSession(clean.repository, fixture.document.id, undefined, undefined, backup);
  assert.equal(await restored.refresh(), true);
  await restored.retry();
  assert.equal(restored.getSnapshot().document!.pages[0].annotations.length, 2);
  assert.equal((await clean.repository.read(fixture.document.id)).checkpoint.batches.length, 2);
  assert.equal(raw, undefined);
});
/** Holds every commit until it is let through (or refused), so that the next stroke starts while the last is being saved. */
async function heldSaves() {
  const sent: string[] = [], waiting: { id: string; settle(result?: CommitResult): void }[] = [];
  const context = await setup(value => ({ ...value, commit: async (batch, history) => {
    sent.push(batch.id);
    const refused = await new Promise<CommitResult | undefined>(resolve => { waiting.push({ id: batch.id, settle: resolve }); });
    return refused ?? value.commit(batch, history);
  } }));
  const { session, token, pageId } = context;
  const next = async () => { while (!waiting.length) await new Promise(resolve => setTimeout(resolve, 0)); return waiting.shift()!; };
  const draw = () => {
    assert.equal(session.setInput(pageId, token, 'drawing'), true, 'the pen is accepted');
    const change = stroke(), base = session.getSnapshot().document!.version;
    return { id: change.annotation.id, saved: session.commitPageInput(pageId, token, [change], base) };
  };
  const shown = () => session.getSnapshot().document!.pages[0].annotations.map(value => value.id);
  return { ...context, sent, next, draw, shown };
}

test('strokes begun while earlier ones are being saved are kept and saved one after another, with one Undo each', async () => {
  const { repository, session, sent, next, draw, shown, pageId, token } = await heldSaves();
  const a = draw(), first = await next(), b = draw(), c = draw();
  assert.deepEqual(shown(), [a.id, b.id, c.id], 'all are shown before any is durable');
  assert.equal(session.canNavigate(), false); assert.equal(sent.length, 1, 'only the oldest is written');
  first.settle(); const second = await next();
  assert.deepEqual(shown(), [a.id, b.id, c.id]); assert.equal(session.getSnapshot().phase, 'saving');
  const recoverable = (await repository.readIntent(fixture.document.id))?.intent.request;
  assert.ok(recoverable && 'batch' in recoverable); assert.equal(recoverable.batch.id, second.id); assert.equal(second.id, sent[1]);
  second.settle(); (await next()).settle();
  for (const result of await Promise.all([a.saved, b.saved, c.saved])) assert.equal(result.status, 'applied');
  assert.equal(session.getSnapshot().phase, 'idle'); assert.equal(session.canNavigate(), true); assert.equal(session.getSnapshot().ready, true);
  const read = await repository.read(fixture.document.id);
  assert.deepEqual(read.heads, [sent[2]]); assert.equal(await repository.readIntent(fixture.document.id), undefined);
  const parents = new Map(read.checkpoint.batches.map(batch => [batch.id, batch.parents]));
  assert.deepEqual(parents.get(sent[1]), [sent[0]]); assert.deepEqual(parents.get(sent[2]), [sent[1]]);
  const settled = async (command: Promise<unknown>) => { (await next()).settle(); await command; return shown(); };
  assert.deepEqual(await settled(session.undo()), [a.id, b.id]); assert.deepEqual(await settled(session.undo()), [a.id]);
  assert.deepEqual(await settled(session.redo()), [a.id, b.id]); assert.deepEqual(await settled(session.redo()), [a.id, b.id, c.id]);
  assert.equal(session.canEditPage(pageId, token), true);
});

test('a stroke still being drawn when the one before becomes durable keeps its base and page', async () => {
  const { repository, session, token, pageId, next, draw, shown } = await heldSaves();
  const a = draw(), first = await next();
  assert.equal(session.setInput(pageId, token, 'drawing'), true);
  const base = session.getSnapshot().document!.version;
  first.settle(); await a.saved;
  assert.equal(session.getSnapshot().phase, 'idle'); assert.equal(session.getSnapshot().ready, true);
  assert.equal(session.getSnapshot().document!.version, base); assert.equal(session.canEditPage(pageId, token), true);
  const change = stroke(), saved = session.commitPageInput(pageId, token, [change], base);
  (await next()).settle(); assert.equal((await saved).status, 'applied');
  assert.deepEqual(shown(), [a.id, change.annotation.id]);
  assert.equal((await repository.read(fixture.document.id)).heads.length, 1);
});

test('no read separates two strokes: the pen is accepted again as soon as a save ends', async () => {
  let hold = false, release!: () => void;
  const { session, token, pageId } = await setup(value => ({ ...value, read: async id => {
    if (hold) await new Promise<void>(resolve => { release = resolve; });
    return value.read(id);
  } }));
  hold = true;
  const saving = session.commitPageInput(pageId, token, [stroke()]);
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(session.getSnapshot().phase, 'idle'); assert.equal(session.getSnapshot().canUndo, true);
  assert.equal(session.setInput(pageId, token, 'drawing'), true);
  hold = false; release(); await saving;
  assert.equal((await session.commitPageInput(pageId, token, [stroke()])).status, 'applied');
  assert.equal(session.getSnapshot().document!.pages[0].annotations.length, 2);
});

for (const failure of ['aborted', 'unknown'] as const) test(`a failed save (${failure}) keeps the strokes after it; the retry saves all in order`, async () => {
  const { repository, session, sent, next, draw, shown, token, pageId } = await heldSaves();
  const a = draw(), first = await next(), b = draw();
  assert.equal(session.setInput(pageId, token, 'drawing'), true);
  first.settle({ status: failure, reason: 'disk' }); await a.saved;
  assert.equal(session.getSnapshot().phase, failure); assert.deepEqual(shown(), [a.id, b.id]);
  // The stroke in hand is finished; a further one waits for the retry.
  assert.equal(session.canEditPage(pageId, token), true);
  const c = stroke(); assert.equal((await session.commitPageInput(pageId, token, [c])).status, 'applied');
  assert.deepEqual(shown(), [a.id, b.id, c.annotation.id]);
  assert.equal(session.getSnapshot().phase, failure); assert.equal(session.setInput(pageId, token, 'drawing'), false);
  assert.equal(session.canNavigate(), false); assert.equal(sent.length, 1);
  const retry = session.retry();
  for (let i = 0; i < 3; i++) (await next()).settle();
  await retry;
  assert.equal(sent[0], sent[1], 'the failed one is sent again as it was'); assert.equal(sent.length, 4);
  assert.equal(session.getSnapshot().phase, 'idle'); assert.deepEqual(shown(), [a.id, b.id, c.annotation.id]);
  assert.deepEqual((await repository.read(fixture.document.id)).heads, [sent[3]]);
});

test('Undo during saves takes back the newest stroke only, can be redone, and shows the reversal before the first write returns', async () => {
  const { session, next, draw, shown, token, pageId } = await heldSaves();
  const a = draw(), first = await next(), b = draw();
  assert.equal(session.setInput(pageId, token, 'drawing'), true);
  assert.deepEqual(await session.undo(), { status: 'refused', reason: 'input-active' });
  session.setInput(pageId, token, 'idle');
  const undoing = session.undo();
  assert.deepEqual(shown(), [a.id]);
  assert.equal(session.canEditPage(pageId, token), true);
  first.settle(); (await next()).settle(); (await next()).settle(); // a, b, and b taken back
  await undoing; assert.deepEqual(shown(), [a.id]); await b.saved;
  assert.equal(session.getSnapshot().canRedo, true); assert.equal(session.canEditPage(pageId, token), true);
  const redoing = session.redo(); (await next()).settle(); await redoing;
  assert.deepEqual(shown(), [a.id, b.id]);
});

test('a stroke can start on the inverse before the first write returns', async () => {
  const { session, next, draw, shown } = await heldSaves();
  const a = draw(), first = await next(), undoing = session.undo();
  assert.deepEqual(shown(), []);
  const b = draw();
  first.settle(); (await next()).settle(); (await next()).settle();
  await Promise.all([undoing, a.saved, b.saved]);
  assert.deepEqual(shown(), [b.id]); assert.equal(session.getSnapshot().canRedo, false);
});

test('Undo behind a failed save takes back the strokes in reverse order without writing them', async () => {
  const { repository, session, sent, next, draw, shown } = await heldSaves();
  const a = draw(), first = await next(); draw();
  first.settle({ status: 'aborted', reason: 'disk' }); await a.saved;
  assert.equal((await session.undo()).status, 'applied'); assert.deepEqual(shown(), [a.id]);
  assert.equal(session.getSnapshot().phase, 'aborted'); assert.equal(session.getSnapshot().canUndo, true);
  assert.equal((await session.undo()).status, 'applied'); assert.deepEqual(shown(), []);
  assert.equal(session.canNavigate(), true); assert.equal(sent.length, 1);
  assert.equal((await repository.read(fixture.document.id)).checkpoint.batches.length, 0);
});

test('a stroke may follow the save of an Undo, and ends what could be redone', async () => {
  const { session, next, draw, shown } = await heldSaves();
  const a = draw(); (await next()).settle(); await a.saved;
  const undoing = session.undo(), inverse = await next(), b = draw();
  assert.deepEqual(shown(), [b.id]); inverse.settle(); (await next()).settle(); await undoing; await b.saved;
  assert.deepEqual(shown(), [b.id]); assert.equal(session.getSnapshot().canRedo, false); assert.equal(session.getSnapshot().canUndo, true);
});

test('after a change to the pages nothing is accepted until its read ends, so the view can first move to its page', async () => {
  let hold = false, release!: () => void;
  const { session, token, pageId } = await setup(value => ({ ...value, read: async id => {
    if (hold) await new Promise<void>(resolve => { release = resolve; });
    return value.read(id);
  } }));
  hold = true;
  const moving = session.editDocument([{ type: 'move', expected: pageExpectation(session.getSnapshot().document!.pages[0]), index: 1 }]);
  while (!release) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(session.getSnapshot().ready, false); assert.equal(session.canEditPage(pageId, token), false);
  hold = false; release(); assert.equal((await moving).status, 'applied');
  assert.equal(session.getSnapshot().ready, true); assert.equal(session.canEditPage(pageId, token), true);
});

test('a change to the pages is not written on until it is saved, and none starts during a save', async () => {
  const { session, next, draw, token, pageId } = await heldSaves();
  const a = draw(), first = await next(), move = [{ type: 'move' as const, expected: pageExpectation(session.getSnapshot().document!.pages[0]), index: 1 }];
  assert.deepEqual(await session.editDocument(move), { status: 'refused', reason: 'pending-save' });
  first.settle(); await a.saved;
  const moving = session.editDocument([{ ...move[0], expected: pageExpectation(session.getSnapshot().document!.pages[0]) }]);
  const second = await next(); assert.equal(session.canEditPage(pageId, token), false);
  assert.equal(session.beginAnnotationDraft(pageId, token, { kind: 'create-sticky', anchor: { x: 10, y: 10 } }), null);
  second.settle(); assert.equal((await moving).status, 'applied'); assert.equal(session.canEditPage(pageId, token), true);
});

test('the view may move while strokes are being saved or could not be, but not during input', async () => {
  const { session, next, draw, token, pageId } = await heldSaves();
  assert.equal(session.setInput(pageId, token, 'drawing'), true); assert.equal(session.canMoveView(), false);
  session.setInput(pageId, token, 'idle');
  const a = draw(), first = await next();
  assert.equal(session.canMoveView(), true); assert.equal(session.canNavigate(), false);
  first.settle({ status: 'aborted', reason: 'disk' }); await a.saved;
  assert.equal(session.canMoveView(), true); assert.equal(session.canNavigate(), false);
  const retry = session.retry(); (await next()).settle(); await retry; assert.equal(session.canNavigate(), true);
});

test('a stroke on the next page follows the one still being saved on the page before', async () => {
  const { repository, session, sent, next, draw, token, pageId } = await heldSaves();
  const a = draw(), first = await next(), other = session.getSnapshot().document!.pages[1].id, second = Symbol('next page');
  session.releasePage(pageId, token); assert.equal(session.claimPage(other, second), true);
  assert.equal(session.setInput(other, second, 'drawing'), true);
  const change = stroke(), saved = session.commitPageInput(other, second, [change], session.getSnapshot().document!.version);
  first.settle(); (await next()).settle(); assert.equal((await a.saved).status, 'applied'); assert.equal((await saved).status, 'applied');
  assert.deepEqual(session.getSnapshot().document!.pages.slice(0, 2).map(page => page.annotations.map(value => value.id)), [[a.id], [change.annotation.id]]);
  assert.deepEqual((await repository.read(fixture.document.id)).heads, [sent[1]]);
});

test('a note begun while a stroke is being saved is saved after it, and stays open if that save fails', async () => {
  const { repository, session, sent, next, draw, shown, token, pageId } = await heldSaves();
  const a = draw(), first = await next(), id = session.beginAnnotationDraft(pageId, token, { kind: 'create-sticky', anchor: { x: 10, y: 10 } })!;
  assert.ok(id); assert.equal(session.canRepositionAnnotationDraft(pageId, token, id), true); assert.equal(session.canMoveView(), false);
  assert.equal(session.updateAnnotationDraft(pageId, token, id, { text: 'note' }), true);
  const refused = session.commitAnnotationDraft(pageId, token, id); first.settle({ status: 'aborted', reason: 'disk' }); await a.saved;
  assert.deepEqual(await refused, { status: 'refused', reason: 'pending-save' });
  assert.equal(session.getSnapshot().surfaces[pageId].annotationDraft?.annotation.text, 'note');
  const retry = session.retry(), commit = session.commitAnnotationDraft(pageId, token, id);
  (await next()).settle(); await retry; assert.equal(session.getSnapshot().phase, 'idle');
  (await next()).settle(); assert.equal((await commit).status, 'applied');
  assert.equal(session.getSnapshot().surfaces[pageId].annotationDraft, null); assert.equal(shown().length, 2);
  assert.deepEqual((await repository.read(fixture.document.id)).heads, [sent[2]]);
});

test('strokes written while another device branches off stay together on this side of the conflict', async () => {
  const { repository, session, next, draw, shown } = await heldSaves();
  const a = draw(), first = await next(), b = draw();
  await repository.receive([{ ...fixture.batches[0], id: crypto.randomUUID() }]);
  first.settle(); (await next()).settle(); await b.saved;
  assert.equal(session.getSnapshot().heads.length, 2); assert.deepEqual(shown(), [a.id, b.id]);
  assert.ok(session.getSnapshot().heads.includes(session.getSnapshot().selectedVersion!));
});
