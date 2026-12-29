import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserInkPreferences } from '../../../src/adapters/browser/inkPreferences.ts';
import { inkPreferenceKey } from '../../../src/features/reader/ink/inkPreferencePersistence.ts';
import { DocumentInkSettings } from '../../../src/features/reader/ink/DocumentInkSettings.ts';
const scope = { accountId: 'account', libraryId: 'library', epoch: 'epoch' };

test('the three most used colors survive restart in this library without restoring the eraser or tool', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const port = createBrowserInkPreferences(scope, storage);
  const settings = new DocumentInkSettings(scope, port);
  settings.toggleEraseReturn(); settings.setTool('eraser');
  for (const color of ['#aa0000', '#0000FF', '#00aa00', '#123456', '#0000ff']) settings.change({ color });
  const again = new DocumentInkSettings(scope, port);
  assert.deepEqual(again.getSnapshot().quickColors, ['#0000ff', '#aa0000', '#00aa00']);
  assert.equal(again.getSnapshot().tool, 'select');
  assert.equal(again.getSnapshot().returnAfterErase, false);
  again.change({ highColor: '#123456' });
  assert.deepEqual(again.getSnapshot().quickColors, ['#0000ff', '#123456', '#aa0000']);
  const other = { ...scope, libraryId: 'another' };
  assert.deepEqual(new DocumentInkSettings(other, createBrowserInkPreferences(other, storage)).getSnapshot().quickColors, []);
});

test('a preview changes the next stroke immediately but only the confirmed shade is counted', () => {
  const settings = new DocumentInkSettings(scope);
  for (const shade of ['#121212', '#343434', '#565656']) settings.change({ color: shade }, 'preview');
  assert.equal(settings.getSnapshot().color, '#565656');
  assert.deepEqual(settings.getSnapshot().quickColors, []);
  settings.change({ color: '#565656' });
  assert.deepEqual(settings.getSnapshot().quickColors, ['#565656']);
});

test('a full history still learns two alternating new colors and drops the oldest ties', () => {
  const values = new Map<string, string>();
  const port = createBrowserInkPreferences(scope, {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); },
  });
  const settings = new DocumentInkSettings(scope, port);
  for (let i = 0; i < 24; i++) settings.change({ color: '#' + i.toString(16).padStart(6, '0') });
  for (let i = 0; i < 10; i++) {
    settings.change({ color: '#0055ff' }); settings.change({ highColor: '#ff4455' });
  }
  assert.deepEqual(new DocumentInkSettings(scope, port).getSnapshot().quickColors, ['#0055ff', '#ff4455', '#000002']);
});

test('browser preference adapter admits only its fixed full namespace and retains storage read/write failures', () => {
  const values = new Map<string, string>();
  const mutable = { ...scope };
  const port = createBrowserInkPreferences(mutable, { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } });
  mutable.accountId = 'changed';
  const settings = new DocumentInkSettings(scope, port); settings.change({ color: '#123456' });
  assert.equal(new DocumentInkSettings(scope, port).getSnapshot().color, '#123456');
  assert.throws(() => port.getItem(inkPreferenceKey(mutable)), /ink-preference-scope/);
  assert.throws(() => port.setItem(inkPreferenceKey(mutable), '{}'), /ink-preference-scope/);
  const denied = createBrowserInkPreferences(scope, { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); } });
  const failed = new DocumentInkSettings(scope, denied); assert.ok(failed.getSnapshot().persistenceError);
  failed.change({ width: .006 }); assert.equal(failed.getSnapshot().width, .006); assert.ok(failed.getSnapshot().persistenceError);
});
