/**
 * Rules the sidecar keeps too, tested against the same cases as its tests (tests/test_shared_cases.py):
 * the sidecar has the last word, so a case both disagree on is settled its way.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PY_SPACE, pyStrip } from "../src/lib/pyWhitespace.ts";

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), "utf8")) as T;

test("PY_SPACE is exactly Python's whitespace", () => {
  const space = new RegExp(`^${PY_SPACE}$`);
  const taken: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (space.test(String.fromCodePoint(code))) taken.push(code.toString(16).toUpperCase().padStart(4, "0"));
  }
  assert.deepEqual(taken, fixture<{ code_points: string[] }>("python_whitespace.json").code_points);
});

test("pyStrip takes the whitespace Python's str.strip() takes, not U+FEFF", () => {
  assert.equal(pyStrip("\u3000\t a b \u001c\u0085\n"), "a b");
  assert.equal(pyStrip("\ufeffa\ufeff"), "\ufeffa\ufeff");
  assert.equal(pyStrip(" \u200b "), "\u200b");
});
