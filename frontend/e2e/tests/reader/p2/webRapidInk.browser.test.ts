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
    let originalLayer;
    if (kind === 'notebook') {
      documentId = await createNotebook(page, title);
      await page.getByRole('button', { name: 'ペン', exact: true }).click();
    } else {
      await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/shared-coordinate-pages.pdf'));
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      documentId = await page.locator('[data-content-document]').getAttribute('data-content-document');
      await page.locator('[data-rendered="true"] .react-pdf__Page canvas').first().waitFor();
      // A fitted page must keep its pen surface from the first click, even during the redraw.
      originalLayer = await page.getByLabel(label, { exact: true }).elementHandle();
      await page.getByRole('button', { name: '書き込みツール', exact: true }).click();
    }
    assert.ok(documentId);
    await slowSaves(page);

    const count = await write(page, engine, label, .15), drawn = (await inks(page)).map(value => value.id);
    if (originalLayer) assert.ok(await originalLayer.evaluate(layer => layer.isConnected));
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

test('two pen strokes on a loading next page retain their colors and positions after switching to eraser', { timeout: 180_000 }, async t => {
  const { page } = await ordinaryWeb(t, 'chromium');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/shared-coordinate-pages.pdf'));
  await page.locator('[data-rendered="true"] .react-pdf__Page canvas').first().waitFor();
  const documentId = await page.locator('[data-content-document]').getAttribute('data-content-document'); assert.ok(documentId);
  const { root } = await committed(page, documentId);
  // Hold only the next page's dimensions. The stack and the actual pen input remain live.
  const release = await page.evaluateHandle(() => {
    const send = Worker.prototype.postMessage, held: (() => void)[] = [];
    Worker.prototype.postMessage = function (message, transfer) {
      const deliver = () => Reflect.apply(send, this, [message, transfer]);
      if (message?.action === 'GetPage' && message.data.pageIndex === 1) held.push(deliver);
      else deliver();
    };
    return () => { Worker.prototype.postMessage = send; held.forEach(deliver => deliver()); return held.length; };
  });
  await button('縦に続けて表示').click(); await button('書き込みツール').click();
  const pageTwo = page.locator(`[data-stacked-page="${root.pages[1].id}"]`);
  await pageTwo.waitFor();
  const picker = page.getByLabel('書き込みの色', { exact: true }).filter({ visible: true }).first();
  await picker.evaluate((el: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const shade of ['#111111', '#222222', '#123456']) {
      set.call(el, shade); el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await button('色: #123456').first().waitFor();
  assert.equal(await button('色: #111111').count(), 0);
  const pen = await tip(page, 'chromium');
  const scroll = (dy: number) => page.locator('[data-pdf-scroller]').first().evaluate((pane, amount) => { pane.scrollTop += amount; }, dy);
  await scroll((await pageTwo.boundingBox())!.y - 840);
  const stroke = async (y: number) => {
    const box = (await pageTwo.boundingBox())!;
    await pen.move(box.x + 80, box.y + y); await pen.down();
    await pen.move(box.x + 130, box.y + y); await pen.up();
  };
  await stroke(55);
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#page-input')?.value === '2');
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); });
  await picker.fill('#3344bb');
  await stroke(110);
  await button('消しゴム').click();
  await scroll(30);
  assert.equal(await page.locator('[data-ink-surface]').count(), 0);
  assert.ok(await release.evaluate(unblock => unblock()) > 0);
  await page.waitForFunction(() => document.querySelectorAll('[data-ink-id]').length === 2);
  const drawn = await inks(page);
  assert.match(drawn[0].drawing, /#123456/); assert.match(drawn[1].drawing, /#3344bb/);
  const saved = await durable(page, documentId, drawn.map(value => value.id), 2);
  for (const { batch } of saved.edits) {
    assert.ok(batch.kind === 'page'); assert.equal(batch.expected.pageId, root.pages[1].id);
  }
  const box = (await pageTwo.boundingBox())!;
  for (const [i, y] of [55, 110].entries()) {
    const line = (await page.locator(`[data-ink-id="${drawn[i].id}"]`).boundingBox())!;
    assert.ok(Math.abs(line.y + line.height / 2 - box.y - y) < 3, 'same point on the paper after scrolling');
  }
});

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

/** From now on no save ends before the returned function is called. */
async function holdSaves(page: Page) {
  await page.evaluate(() => {
    const held = window as unknown as { savesHeld?: boolean };
    if (held.savesHeld !== undefined) { held.savesHeld = true; return; }
    held.savesHeld = true;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value: unknown, key?: IDBValidKey) {
      const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
      // Reads keep the transaction open, so it commits only afterwards.
      if (this.name === 'edits') { const hold = () => { if (held.savesHeld) this.count().onsuccess = hold; }; hold(); }
      return request;
    };
  });
  return () => page.evaluate(() => { (window as unknown as { savesHeld: boolean }).savesHeld = false; });
}
// The same outstanding write shows a count after three seconds.
const savingShown = (page: Page) => page.getByRole('status').filter({ hasText: /^(保存中…|端末への保存待ち \d+件)$/ }).waitFor();
/** What is tried while a save is held may not wait for its end. */
const AT_ONCE = { timeout: 3000 };

for (const engine of ['chromium', 'webkit'] as const) test(`while a stroke is being saved, pages turn and writing goes on (${engine})`, { timeout: 180_000 }, async t => {
  const { page } = await ordinaryWeb(t, engine), documentId = await createNotebook(page, 'Busy notebook');
  const number = page.getByLabel('ページ番号', { exact: true });
  const shown = async (value: string) => {
    await page.waitForFunction(expected => (document.querySelector('#page-input') as HTMLInputElement | null)?.value === expected, value, AT_ONCE);
    assert.equal(await number.isEnabled(), true);
  };
  await page.getByRole('button', { name: 'ページ追加', exact: true }).click();
  await page.waitForFunction(() => (document.querySelector('#page-input') as HTMLInputElement | null)?.value === '2');
  await page.getByRole('button', { name: '前のページ', exact: true }).click(); await shown('1');
  await page.getByRole('button', { name: 'ペン', exact: true }).click();
  await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  const release = await holdSaves(page);
  await draw(page, .2); const [first] = (await inks(page)).map(value => value.id); await savingShown(page);
  // Its colour is changed too, and that is not lost by turning the page at once.
  await page.getByRole('button', { name: '書き込みを選ぶ', exact: true }).click(AT_ONCE);
  const area = page.getByRole('menuitem', { name: '範囲選択', exact: true }); await area.click(AT_ONCE); await area.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+a');
  await page.getByLabel('書き込みの色', { exact: true }).fill('#2040c0', AT_ONCE);
  await page.getByRole('button', { name: 'ペン', exact: true }).click(AT_ONCE);

  await page.getByRole('button', { name: '次のページ', exact: true }).click(AT_ONCE); await shown('2');
  // WebKit leaves the focus on the toolbar, which keeps the key for scrolling itself.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('PageUp'); await shown('1');
  assert.deepEqual((await inks(page)).map(value => value.id), [first]);
  await number.fill('2', AT_ONCE); await number.press('Enter'); await shown('2');
  const zoom = page.getByLabel('倍率', { exact: true });
  await zoom.selectOption('1.5', AT_ONCE); assert.equal(await zoom.inputValue(), '1.5'); await zoom.selectOption('0', AT_ONCE);
  assert.deepEqual(await inks(page), []);
  await draw(page, .3); const [second] = (await inks(page)).map(value => value.id); assert.ok(second);
  // A note can be placed and written meanwhile; it is saved after what came before it.
  await page.getByRole('button', { name: '付箋を貼る', exact: true }).click(AT_ONCE);
  const layer = page.getByLabel('注釈の配置と選択', { exact: true }), box = await layer.boundingBox(); assert.ok(box);
  await layer.click({ position: { x: box.width * .7, y: box.height * .5 }, ...AT_ONCE });
  await page.getByPlaceholder('メモを入力…').fill('保存中に貼った付箋', AT_ONCE);
  await page.getByRole('button', { name: '確定', exact: true }).click(AT_ONCE);
  await savingShown(page); await release();
  await page.getByPlaceholder('メモを入力…').waitFor({ state: 'detached' });

  const saved = await durable(page, documentId, [second], 5), byParent = new Map(saved.edits.map(edit => [edit.batch.parents[0], edit.batch]));
  const made: string[][] = [];
  for (let batch = byParent.get(saved.root.version); batch; batch = byParent.get(batch.id)) if (batch.kind === 'page') {
    const change = batch.changes[0]; if (change.type !== 'create' && change.type !== 'update') break;
    const value = change.annotation;
    made.push([batch.expected.pageId === saved.root.pages[0].id ? '1' : '2', value.kind !== 'ink' ? value.text : change.type === 'create' ? value.id : value.style.color]);
  }
  assert.deepEqual(made, [['1', first], ['1', '#2040c0'], ['2', second], ['2', '保存中に貼った付箋']]);

  // Hold the note's own write, after the earlier strokes have finished. Turn as soon as its form closes.
  const sticky = page.getByRole('button', { name: '付箋を貼る', exact: true });
  await sticky.click(); await layer.click({ position: { x: box.width * .3, y: box.height * .4 } });
  const memo = page.getByPlaceholder('メモを入力…');
  await memo.fill('確定してすぐ移動');
  const finish = await holdSaves(page);
  await page.getByRole('button', { name: '確定', exact: true }).click();
  await memo.waitFor({ state: 'detached', ...AT_ONCE });
  await page.getByRole('button', { name: '前のページ', exact: true }).click(AT_ONCE); await shown('1');
  assert.equal(await sticky.isEnabled(), true);
  await finish(); await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  await page.getByRole('button', { name: '次のページ', exact: true }).click(); await shown('2');
  assert.equal(await sticky.isEnabled(), true);
});

for (const engine of ['chromium', 'webkit'] as const) test(`while a stroke is being saved, a paper can be read on and highlighted (${engine})`, { timeout: 180_000 }, async t => {
  const { page } = await ordinaryWeb(t, engine);
  await page.getByLabel('取り込むPDF', { exact: true }).setInputFiles(path.resolve(import.meta.dirname, '../../../../../tests/fixtures/sample.pdf'));
  await page.getByRole('heading', { name: 'Adaptive Control — Sample Paper', exact: true }).waitFor();
  await page.locator('[data-rendered="true"] .react-pdf__Page canvas').first().waitFor();
  await page.getByRole('button', { name: '書き込みツール', exact: true }).click(); await delay(1000);
  await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  const release = await holdSaves(page), layer = await page.getByLabel('PDF書き込みレイヤー', { exact: true }).boundingBox(); assert.ok(layer);
  await page.mouse.move(layer.x + layer.width * .3, layer.y + layer.height * .9); await page.mouse.down();
  await page.mouse.move(layer.x + layer.width * .5, layer.y + layer.height * .9, { steps: 6 }); await page.mouse.up();
  assert.equal((await inks(page)).length, 1); await savingShown(page);

  await page.getByRole('button', { name: '書き込みツール', exact: true, pressed: true }).click(AT_ONCE);
  for (const name of ['左右', '訳文', '原文']) {
    await page.getByRole('button', { name, exact: true }).click(AT_ONCE);
    await page.getByRole('button', { name, exact: true, pressed: true }).waitFor(AT_ONCE);
  }
  const words = page.locator('.react-pdf__Page__textContent span').filter({ hasText: /\S{3}/ }).first(); await words.waitFor(); await delay(1000);
  const line = await words.boundingBox(); assert.ok(line);
  await page.mouse.move(line.x + 1, line.y + line.height / 2); await page.mouse.down();
  await page.mouse.move(line.x + line.width - 1, line.y + line.height / 2, { steps: 8 }); await page.mouse.up();
  await page.getByRole('button', { name: '選択した文章をハイライト', exact: true }).click(AT_ONCE);
  assert.equal(await page.getByRole('alert').count(), 0);
  // The highlight does not hold the page either.
  await page.getByRole('button', { name: '左右', exact: true }).click(AT_ONCE); await page.getByRole('button', { name: '原文', exact: true }).click(AT_ONCE);
  await page.getByRole('button', { name: '原文', exact: true, pressed: true }).waitFor(AT_ONCE);
  await release();
  await page.getByRole('status').filter({ hasText: /^保存済み$/ }).waitFor();
  // One tap opens it. The page has moved: the contents, read after the save, are empty and their panel closes.
  await page.getByText('目次を読み込み中…', { exact: true }).waitFor({ state: 'detached' });
  await words.click();
  await page.getByText('本文ハイライトを編集', { exact: true }).waitFor();
});

test('Undo drops only the selected colour queued before it, even on a page turn', { timeout: 180_000 }, async t => {
  const { page } = await ordinaryWeb(t, 'chromium');
  await createNotebook(page, 'Pending colour');
  const button = (name: string) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).last();
  const saved = page.getByRole('status').filter({ hasText: /^保存済み$/ });
  const colour = page.getByLabel('書き込みの色', { exact: true }).filter({ visible: true }).first();
  await button('ページ追加').click();
  await page.waitForFunction(() => (document.querySelector('#page-input') as HTMLInputElement)?.value === '2');
  await button('ペン').click(); await draw(page, .2); await saved.waitFor();
  const [original] = await inks(page);
  for (const after of [false, true]) {
    await button('書き込みを選ぶ').click();
    const region = page.getByRole('menuitem', { name: '範囲選択', exact: true });
    await region.click(); await region.waitFor({ state: 'detached' }); await page.keyboard.press('Control+a');
    const release = await holdSaves(page);
    await colour.fill('#2563eb'); await savingShown(page);
    if (!after) await colour.fill('#16a34a');
    await button('元に戻す').click(AT_ONCE);
    if (after) await colour.fill('#16a34a', AT_ONCE);
    else await button('前のページ').click(AT_ONCE);
    await release(); await saved.waitFor();
    if (!after) {
      await button('次のページ').click();
      await page.locator('[data-ink-id]').first().waitFor({ state: 'attached' });
      assert.deepEqual(await inks(page), [original]);
      assert.equal(await button('やり直す').isEnabled(), true);
    } else {
      assert.match((await inks(page))[0].drawing, /#16a34a/);
      assert.equal(await button('やり直す').isEnabled(), false);
    }
  }
});
