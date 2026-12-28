import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { committed, draw, durable, inks } from './ordinaryStorage.ts';
import { createNotebook, ordinaryWeb } from './ordinaryWeb.ts';

/** Pauses between lifting the pen and the next stroke, as in handwriting. */
const GAPS_MS = [50, 80, 100, 120, 150, 50, 80, 50];

/** Every save takes at least this long, as on a tablet or in a much-written document. */
const SAVE_MS = 200;
const slowSaves = (page: Page) => page.evaluate(ms => {
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function(value: unknown, key?: IDBValidKey) {
    const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
    if (this.name === 'edits') {
      const until = performance.now() + ms;
      // Reads keep the transaction open, so it commits only afterwards.
      const hold = () => { if (performance.now() < until) this.count().onsuccess = hold; };
      hold();
    }
    return request;
  };
}, SAVE_MS);

/** The left button of a mouse, or in Chromium a pen as an iPad's Pencil reports itself. */
async function tip(page: Page, engine: 'chromium' | 'webkit') {
  if (engine === 'webkit') return { move: (x: number, y: number) => page.mouse.move(x, y), down: () => page.mouse.down(), up: () => page.mouse.up() };
  const cdp = await page.context().newCDPSession(page); let at = { x: 0, y: 0 }, buttons = 0;
  const send = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased') => cdp.send('Input.dispatchMouseEvent',
    { type, ...at, buttons, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'pen' });
  return { move: async (x: number, y: number) => { at = { x, y }; await send('mouseMoved'); },
    down: async () => { buttons = 1; await send('mousePressed'); }, up: async () => { buttons = 0; await send('mouseReleased'); } };
}

/** One short stroke per row, each started the given time after the previous one was lifted. */
async function write(page: Page, engine: 'chromium' | 'webkit', label: string, left: number) {
  const layer = page.getByLabel(label, { exact: true });
  await layer.scrollIntoViewIfNeeded();
  const box = await layer.boundingBox(); assert.ok(box && box.width > 0 && box.height > 0);
  const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
  const pen = await tip(page, engine);
  for (const [index, gap] of [0, ...GAPS_MS].entries()) {
    const y = .1 + index * .05;
    await pen.move(...at(left, y));
    if (gap) await delay(gap);
    await pen.down();
    for (let step = 1; step <= 4; step++) await pen.move(...at(left + .025 * step, y + .0025 * step));
    await pen.up();
  }
  return GAPS_MS.length + 1;
}

for (const engine of ['chromium', 'webkit'] as const) for (const kind of ['notebook', 'pdf'] as const) {
  test(`strokes written in quick succession all stay, in order (${kind}, ${engine})`, { timeout: 180_000 }, async t => {
    const app = await ordinaryWeb(t, engine), page = app.page, title = kind === 'notebook' ? `Rapid ink ${engine}` : 'shared-coordinate-pages.pdf';
    const label = kind === 'notebook' ? 'ノート書き込みレイヤー' : 'PDF書き込みレイヤー';
    let documentId: string | null;
    if (kind === 'notebook') {
      documentId = await createNotebook(page, title);
      await page.getByRole('button', { name: 'ペン', exact: true }).click();
    } else {
      await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/shared-coordinate-pages.pdf'));
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      documentId = await page.locator('[data-content-document]').getAttribute('data-content-document');
      await page.locator('[data-rendered="true"] .react-pdf__Page canvas').first().waitFor();
      await page.getByRole('button', { name: '書き込みツール', exact: true }).click();
      // The page is refitted when the toolbar row comes, so draw only after it has settled.
      await delay(1000);
    }
    assert.ok(documentId);
    await slowSaves(page);

    const count = await write(page, engine, label, .15), drawn = (await inks(page)).map(value => value.id);
    assert.equal(drawn.length, count, 'every stroke is on the page at once');
    const saved = await durable(page, documentId, drawn, count);
    // One line of versions, saved in the order they were written.
    const byParent = new Map(saved.edits.map(edit => [edit.batch.parents[0], edit.batch])), order: string[] = [];
    for (let batch = byParent.get(saved.root.version); batch; batch = byParent.get(batch.id)) {
      assert.equal(batch.kind, 'page'); if (batch.kind !== 'page') break;
      assert.equal(batch.changes.length, 1); const change = batch.changes[0];
      assert.equal(change.type, 'create'); if (change.type === 'create') order.push(change.annotation.id);
    }
    assert.deepEqual(order, drawn);

    // The last stroke written is the first one undone.
    for (let left = count - 1; left >= count - 3; left--) {
      await page.getByRole('button', { name: '元に戻す', exact: true }).click();
      await page.waitForFunction(expected => document.querySelectorAll('[data-ink-id]').length === expected, left);
      assert.deepEqual((await inks(page)).map(value => value.id), drawn.slice(0, left));
    }
    for (let left = count - 2; left <= count; left++) {
      await page.getByRole('button', { name: 'やり直す', exact: true }).click();
      await page.waitForFunction(expected => document.querySelectorAll('[data-ink-id]').length === expected, left);
      assert.deepEqual((await inks(page)).map(value => value.id), drawn.slice(0, left));
    }
    await durable(page, documentId, drawn, count + 6);

    // A colour dragged over many shades does not become an edit for each of them, and ends on the last one.
    await page.getByRole('button', { name: '書き込みを選ぶ', exact: true }).click();
    const area = page.getByRole('menuitem', { name: '範囲選択', exact: true });
    await area.click(); await area.waitFor({ state: 'detached' });
    await page.keyboard.press('Control+a');
    const shades = Array.from({ length: 30 }, (_, index) => `#${(0x20 + index * 4).toString(16)}40c0`), last = shades[shades.length - 1];
    await page.getByLabel('書き込みの色', { exact: true }).evaluate(async (input: HTMLInputElement, values) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (const value of values) {
        set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 16));
      }
    }, shades);
    const newest = ({ edits }: Awaited<ReturnType<typeof committed>>) => {
      const parents = new Set(edits.flatMap(edit => edit.batch.parents)), batch = edits.find(edit => !parents.has(edit.batch.id))?.batch;
      return batch?.kind === 'page' ? batch.changes.map(change => change.type === 'update' && change.annotation.kind === 'ink' ? change.annotation.style.color : change.type) : [];
    };
    let after = await committed(page, documentId);
    for (const until = Date.now() + 15_000; Date.now() < until && (newest(after)[0] !== last || after.pendingIntents); after = await committed(page, documentId)) await delay(100);
    assert.deepEqual(newest(after), drawn.map(() => last));
    assert.ok(after.edits.length - (count + 6) <= 10, `${after.edits.length - (count + 6)} edits for one drag`);
    assert.equal(after.pendingIntents, 0);
  });
}

test('the save status does not change with every stroke', { timeout: 120_000 }, async t => {
  const { page } = await ordinaryWeb(t, 'chromium');
  await createNotebook(page, 'Steady status');
  await page.getByRole('button', { name: 'ペン', exact: true }).click();
  await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  await slowSaves(page);
  await page.evaluate(() => {
    const seen: string[] = []; (window as unknown as { seenStatus: string[] }).seenStatus = seen;
    const look = () => { const text = document.querySelector('[role="status"][title^="保存"]')?.textContent ?? ''; if (text !== seen[seen.length - 1]) seen.push(text); };
    look(); new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  // Long enough for each stroke to be saved before the next one starts.
  for (let stroke = 0; stroke < 6; stroke++) { await draw(page, .1 + stroke * .05); await delay(500); }
  await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => (window as unknown as { seenStatus: string[] }).seenStatus), ['保存済み', '保存中…', '保存済み']);
});
