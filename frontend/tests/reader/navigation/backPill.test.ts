import assert from "node:assert/strict";
import { test } from "node:test";
import { initialBackPill, nextBackPill } from "../../../src/features/reader/navigation/backPill.ts";

const topA = { id: "a" }, topB = { id: "b" }, topC = { id: "c" };
const observe = (depth: number, pageNumber: number, backPageNumber: number | null, top: object | null = depth ? topA : null) =>
  ({ type: "observe" as const, depth, top, pageNumber, backPageNumber });

test("saved history alone does not show the pill", () => {
  const state = initialBackPill(3, topA);
  assert.deepEqual(state, { seenDepth: 3, seenTop: topA, visible: false });
  assert.equal(nextBackPill(state, observe(3, 5, 2)).visible, false);
});

test("a new jump (deeper history) shows the pill and keeps it while reading on", () => {
  let state = nextBackPill(initialBackPill(0, null), observe(1, 15, 2));
  assert.deepEqual(state, { seenDepth: 1, seenTop: topA, visible: true });
  state = nextBackPill(state, observe(1, 16, 2));
  assert.equal(state.visible, true);
});

test("a further jump keeps the pill and updates the depth", () => {
  const state = nextBackPill({ seenDepth: 1, seenTop: topA, visible: true }, observe(2, 20, 15, topB));
  assert.deepEqual(state, { seenDepth: 2, seenTop: topB, visible: true });
});

test("history getting shallower (went back by key) hides the pill", () => {
  const state = nextBackPill({ seenDepth: 2, seenTop: topB, visible: true }, observe(1, 2, 2));
  assert.deepEqual(state, { seenDepth: 1, seenTop: topA, visible: false });
});

test("dismissing hides the pill but does not forget the depth", () => {
  const dismissed = nextBackPill({ seenDepth: 1, seenTop: topA, visible: true }, { type: "dismiss" });
  assert.deepEqual(dismissed, { seenDepth: 1, seenTop: topA, visible: false });
  assert.equal(nextBackPill(dismissed, observe(1, 15, 2)).visible, false);
  assert.equal(nextBackPill(dismissed, observe(2, 20, 15, topB)).visible, true);
});

test("scrolling by hand back to the return page hides the pill", () => {
  const state = nextBackPill({ seenDepth: 1, seenTop: topA, visible: true }, observe(1, 2, 2));
  assert.deepEqual(state, { seenDepth: 1, seenTop: topA, visible: false });
});

test("a jump onto the page it would return to does not show the pill, and depth is updated", () => {
  assert.deepEqual(nextBackPill(initialBackPill(0, null), observe(1, 2, 2)), { seenDepth: 1, seenTop: topA, visible: false });
});

test("no return target: nothing to compare", () => {
  assert.deepEqual(nextBackPill({ seenDepth: 1, seenTop: topA, visible: true }, observe(0, 4, null)), { seenDepth: 0, seenTop: null, visible: false });
});

test("a jump with the history already full (same depth, new newest entry) shows the pill", () => {
  const state = nextBackPill(initialBackPill(100, topA), observe(100, 30, 12, topB));
  assert.deepEqual(state, { seenDepth: 100, seenTop: topB, visible: true });
  // Reading on without another jump keeps it.
  assert.equal(nextBackPill(state, observe(100, 31, 12, topB)).visible, true);
});

test("a jump at full depth onto the return page does not show the pill", () => {
  assert.equal(nextBackPill(initialBackPill(100, topA), observe(100, 12, 12, topB)).visible, false);
});

test("seeing the same newest entry at the same depth again does not re-show a dismissed pill", () => {
  const shown = nextBackPill(initialBackPill(100, topA), observe(100, 30, 12, topB));
  const dismissed = nextBackPill(shown, { type: "dismiss" });
  assert.equal(nextBackPill(dismissed, observe(100, 31, 12, topB)), dismissed);
  assert.equal(nextBackPill(dismissed, observe(100, 40, 12, topC)).visible, true);
});
