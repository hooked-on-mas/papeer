import assert from "node:assert/strict";
import { test } from "node:test";
import { onScreen } from "../src/features/reader/navigation/pageTurn.ts";

test("an element in an inert or hidden part of the page is not on screen", () => {
  const element = (inert: boolean, visible: boolean | undefined) => ({
    closest: (selector: string) => (selector === "[inert]" && inert ? {} : null),
    checkVisibility: visible === undefined ? undefined : () => visible,
  }) as unknown as Element;
  assert.ok(onScreen(element(false, true)));
  assert.ok(!onScreen(element(true, true)));
  assert.ok(!onScreen(element(false, false)));
  // Browsers without checkVisibility go by inert alone.
  assert.ok(onScreen(element(false, undefined)));
});
