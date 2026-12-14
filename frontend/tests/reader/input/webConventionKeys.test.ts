import assert from 'node:assert/strict';
import { test } from 'node:test';
import { escapeAction, hasOpenOverlay, isEditableTarget, isPlainEscape, isSaveShortcut, isSearchShortcut } from '../../../src/features/reader/webConventionKeys.ts';

const key = (init: Record<string, unknown>) => ({ key: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init }) as Parameters<typeof isSaveShortcut>[0];
const element = (matches: boolean, extra: Record<string, unknown> = {}) => ({ closest: () => matches ? {} : null, ...extra });

test('Ctrl or Cmd with S is the save shortcut; Alt, Shift, plain S and IME conversion are not', () => {
  assert.equal(isSaveShortcut(key({ key: 's', ctrlKey: true })), true);
  assert.equal(isSaveShortcut(key({ key: 'S', metaKey: true })), true);
  assert.equal(isSaveShortcut(key({ key: 's' })), false);
  assert.equal(isSaveShortcut(key({ key: 's', ctrlKey: true, altKey: true })), false);
  assert.equal(isSaveShortcut(key({ key: 's', ctrlKey: true, shiftKey: true })), false);
  assert.equal(isSaveShortcut(key({ key: 's', ctrlKey: true, isComposing: true })), false);
  assert.equal(isSaveShortcut(key({ key: 's', ctrlKey: true, keyCode: 229 })), false);
});

test('plain Escape is claimed only when nothing earlier did and focus is not in text entry', () => {
  assert.equal(isPlainEscape({ ...key({ key: 'Escape' }), target: element(false) }), true);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape' }), target: element(true) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape' }), target: element(false, { isContentEditable: true }) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape' }), defaultPrevented: true, target: element(false) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape', ctrlKey: true }), target: element(false) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape', shiftKey: true }), target: element(false) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape', isComposing: true }), target: element(false) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'Escape', keyCode: 229 }), target: element(false) }), false);
  assert.equal(isPlainEscape({ ...key({ key: 'a' }), target: element(false) }), false);
  assert.equal(isEditableTarget(null), false);
});

test('"/" jumps to the search box unless modified, in an IME, claimed or typed into a text field', () => {
  const slash = (extra: Record<string, unknown> = {}, target: unknown = element(false)) => isSearchShortcut({ ...key({ key: '/', ...extra }), target });
  assert.equal(slash(), true);
  assert.equal(slash({ shiftKey: true }), true);
  assert.equal(isSearchShortcut({ ...key({ key: '?', shiftKey: true }), target: element(false) }), false);
  assert.equal(slash({ ctrlKey: true }), false);
  assert.equal(slash({ metaKey: true }), false);
  assert.equal(slash({ altKey: true }), false);
  assert.equal(slash({ isComposing: true }), false);
  assert.equal(slash({ keyCode: 229 }), false);
  assert.equal(slash({ defaultPrevented: true }), false);
  assert.equal(slash({}, element(true)), false);
  assert.equal(slash({}, element(false, { isContentEditable: true })), false);
  assert.equal(slash({}, null), true);
});

test('a visible dialog or menu blocks; hidden or inert ones and an empty page do not', () => {
  const overlay = (hidden: boolean, rects = 1) => ({ closest: () => hidden ? {} : null, getClientRects: () => ({ length: rects }) });
  const root = (...found: ReturnType<typeof overlay>[]) => ({ querySelectorAll: () => found });
  assert.equal(hasOpenOverlay(root()), false);
  assert.equal(hasOpenOverlay(root(overlay(false))), true);
  assert.equal(hasOpenOverlay(root(overlay(true))), false);
  assert.equal(hasOpenOverlay(root(overlay(false, 0))), false);
  assert.equal(hasOpenOverlay(root(overlay(true), overlay(false))), true);
});

test('the overlay catalog of a narrow screen closes before the focus display; wide screens only leave focus', () => {
  assert.equal(escapeAction({ narrow: true, catalogOpen: true, focused: false }), 'close-catalog');
  assert.equal(escapeAction({ narrow: true, catalogOpen: true, focused: true }), 'leave-focus');
  assert.equal(escapeAction({ narrow: false, catalogOpen: true, focused: false }), null);
  assert.equal(escapeAction({ narrow: false, catalogOpen: false, focused: true }), 'leave-focus');
  assert.equal(escapeAction({ narrow: true, catalogOpen: false, focused: false }), null);
});
