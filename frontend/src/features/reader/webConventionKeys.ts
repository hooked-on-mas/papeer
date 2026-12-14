import { isImeKey } from '../../lib/imeKeys.ts';

/** Key decisions for the browser-style conventions of the workspace (Ctrl/Cmd+S, Esc, "/"). No React, no DOM globals. */
type KeyLike = { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number };
type ElementLike = { closest(selector: string): unknown; getClientRects?(): { length: number }; isContentEditable?: boolean };

/** Ctrl/Cmd+S without Alt or Shift, outside an IME conversion. The browser would offer to save the page. */
export function isSaveShortcut(event: KeyLike): boolean {
  return event.key.toLowerCase() === 's' && !!(event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !isImeKey(event);
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor';
/** Text entry owns Esc (cancel the edit, close its own suggestions); the page must not act on it. */
export function isEditableTarget(target: unknown): boolean {
  const element = target as Partial<ElementLike> | null;
  return !!element && (element.isContentEditable === true || (typeof element.closest === 'function' && !!element.closest(EDITABLE)));
}

const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
/** A dialog or menu that is on screen: it closes first, whatever it is. */
export function hasOpenOverlay(root: { querySelectorAll(selector: string): Iterable<ElementLike> }): boolean {
  for (const element of root.querySelectorAll(OVERLAYS))
    if (!element.closest('[hidden], [inert]') && (element.getClientRects?.().length ?? 1) > 0) return true;
  return false;
}

/** A plain Esc that nothing earlier has claimed. The caller still checks defaultPrevented after other handlers ran. */
export function isPlainEscape(event: KeyLike & { defaultPrevented?: boolean; target?: unknown }): boolean {
  return event.key === 'Escape' && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    && !isImeKey(event) && !isEditableTarget(event.target);
}

/** A plain "/" (Shift is allowed: some layouts type it that way) that nothing claimed and that is not typed into a text field or an IME. */
export function isSearchShortcut(event: KeyLike & { defaultPrevented?: boolean; target?: unknown }): boolean {
  return event.key === '/' && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey
    && !isImeKey(event) && !isEditableTarget(event.target);
}

export type EscapeAction = 'close-catalog' | 'leave-focus' | null;
/** The catalog overlay of a narrow screen, else the focus display; otherwise nothing. */
export function escapeAction(state: { narrow: boolean; catalogOpen: boolean; focused: boolean }): EscapeAction {
  if (state.narrow && state.catalogOpen && !state.focused) return 'close-catalog';
  return state.focused ? 'leave-focus' : null;
}
