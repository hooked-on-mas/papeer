import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendDestinations, suggestedDestination } from '../../../src/features/notes/append/appendDestinations.ts';
import type { LibraryItem, LibrarySnapshot } from '../../../src/runtime/edits/contracts.ts';

const item = (id: string, kind: LibraryItem['kind'], fields: Partial<LibraryItem> = {}): LibraryItem => ({ id, kind, title: id, ownerId: null, folderId: null,
  position: 0, tags: [], read: false, metadata: {}, ...fields });
const note = (id: string, fields: Partial<LibraryItem> = {}) => item(id, 'markdown', fields);
const library: LibrarySnapshot = { kind: 'library', id: 'library', version: 'v',
  folders: [{ id: 'field', title: '制御', parentId: null, position: 0 }, { id: 'mpc', title: 'MPC', parentId: 'field', position: 0 }, { id: 'pid', title: 'PID', parentId: 'field', position: 1 },
    { id: 'far', title: '画像', parentId: null, position: 1 }],
  items: [item('paper', 'pdf', { folderId: 'mpc', tags: ['読む'] }), item('same', 'pdf', { folderId: 'mpc', title: '同じ分野の論文' }), item('away', 'pdf', { folderId: 'far', title: '遠い論文' }),
    note('unrelated'), note('tagged', { tags: ['読む'] }), note('of-away', { ownerId: 'away' }), note('in-pid', { folderId: 'pid' }), note('in-mpc', { folderId: 'mpc' }),
    note('of-same', { ownerId: 'same' }), note('cites', { folderId: 'far' }), note('linked'), note('attached', { ownerId: 'paper' }),
    note('summary', { ownerId: 'paper', metadata: { 'papeer.summary': 'v1' } }), note('template', { metadata: { 'papeer.note-template': 'v1' } }), note('gone', { ownerId: 'paper' }), item('ink', 'notebook')],
  links: [{ pdfId: 'paper', noteId: 'linked' }], deletions: [{ id: 'd', itemIds: ['gone'], observed: [], active: true }] };

test('notes are offered by how near they are to the paper, and say what they belong to', () => {
  const found = appendDestinations(library, ['paper'], new Set(['cites', 'attached']));
  assert.deepEqual(found.map(value => [value.id, value.near, value.detail]), [
    ['attached', 'own', ''], ['linked', 'own', ''], ['cites', 'cited', '画像'],
    ['in-mpc', 'folder', '制御 / MPC'], ['of-same', 'folder', '同じ分野の論文'],
    ['in-pid', 'other', '制御 / PID'], ['tagged', 'other', ''], ['of-away', 'other', '遠い論文'], ['unrelated', 'other', '']]);
  // Notes outside every folder are not in "the same folder".
  assert.equal(appendDestinations(library, ['linked']).find(value => value.id === 'unrelated')?.near, 'other');
});

test('a note is chosen beforehand only when one is plainly meant', () => {
  const found = appendDestinations(library, ['paper'], new Set(['cites']));
  assert.equal(suggestedDestination(found, 'unrelated', 'paper'), 'unrelated');
  assert.equal(suggestedDestination(found, 'missing', 'paper'), 'attached', 'the only one attached goes before one that is linked');
  const without = (...ids: string[]) => found.filter(value => !ids.includes(value.id));
  assert.equal(suggestedDestination(without('attached'), null, 'paper'), 'linked');
  assert.equal(suggestedDestination(without('attached', 'linked'), null, 'paper'), 'cites');
  assert.equal(suggestedDestination(without('attached', 'linked', 'cites'), null, 'paper'), '');
  assert.equal(suggestedDestination([...found, { ...found[0], id: 'second' }], null, 'paper'), '', 'two attached notes are for the reader to choose from');
});
