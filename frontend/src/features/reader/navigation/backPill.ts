/**
 * When to offer the "back to where you jumped from" pill. It shows only right after a jump that
 * pushed a new entry on the history, never for history merely restored from storage.
 * A jump is a deeper history, or (when the saved history is full and the oldest entry is dropped) the same depth
 * with a different newest entry; `top` is that newest entry, compared by identity.
 */
export interface BackPillState { seenDepth: number; seenTop: object | null; visible: boolean }

export type BackPillEvent =
  | { type: 'observe'; depth: number; top: object | null; pageNumber: number; backPageNumber: number | null }
  | { type: 'dismiss' };

/** The state when a document is opened: the saved history alone does not show the pill. */
export function initialBackPill(depth: number, top: object | null): BackPillState {
  return { seenDepth: depth, seenTop: top, visible: false };
}

export function nextBackPill(state: BackPillState, event: BackPillEvent): BackPillState {
  if (event.type === 'dismiss') return state.visible ? { ...state, visible: false } : state;
  const { depth, top, pageNumber, backPageNumber } = event;
  let visible = state.visible;
  if (depth > state.seenDepth) visible = true;
  else if (depth < state.seenDepth) visible = false;
  else if (top !== null && top !== state.seenTop) visible = true;
  if (backPageNumber !== null && pageNumber === backPageNumber) visible = false;
  if (depth === state.seenDepth && top === state.seenTop && visible === state.visible) return state;
  return { seenDepth: depth, seenTop: top, visible };
}
