import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { chromium, webkit, type Page } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ProviderOrdinaryFixture } from '../../../fixtures/provider/providerOrdinary.tsx';
import { createCompositionDrive, installBrowserDriveBoundary } from '../../../support/provider/fakeDrive.ts';

const frontend = path.resolve(import.meta.dirname, '../../../..');
const LAST = 'papeer-google-last-library:v1', TOKEN = 'papeer-google-session:v1';
type Hooks = { providerOrdinary: ProviderOrdinaryFixture; fixturePrompts?: string[] };

for (const engine of ['chromium', 'webkit'] as const) test(`reload and relaunch return to the last Drive library; leaving, disconnecting and switching accounts forget it (${engine})`, { timeout: 180000 }, async t => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'papeer-provider-reconnect-'));
  const server = await createServer({ root: frontend, configFile: path.join(frontend, 'vite.config.ts'), cacheDir, logLevel: 'error',
    optimizeDeps: { entries: ['e2e/fixtures/provider/providerOrdinary.html'] }, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false } });
  await server.listen();
  t.after(async () => { await server.close(); await rm(cacheDir, { recursive: true, force: true }); });
  const address = server.httpServer?.address(); assert.ok(address && typeof address !== 'string');
  const browser = engine === 'chromium' ? await chromium.launch({ channel: 'msedge', headless: true }) : await webkit.launch({ headless: true });
  t.after(() => browser.close());
  const drive = createCompositionDrive(), errors: string[] = [];
  let account: string | undefined;
  const context = await browser.newContext({ viewport: { width: 1000, height: 720 } });
  await installBrowserDriveBoundary(context, { ...drive, async request(input, client) {
    const result = await drive.request(input, client);
    return account && new URL(input.url).pathname === '/drive/v3/about'
      ? { ...result, bodyBase64: Buffer.from(JSON.stringify({ user: { permissionId: account } })).toString('base64') } : result;
  } }, 'only');
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(30000);

  const button = (name: string, target: Page = page) => target.getByRole('button', { name, exact: true });
  const stored = () => page.evaluate(([last, token]) => ({ last: localStorage.getItem(last), token: sessionStorage.getItem(token),
    everything: JSON.stringify({ ...localStorage }) }), [LAST, TOKEN] as const);
  const prompts = () => page.evaluate(() => (window as unknown as Hooks).fixturePrompts ?? []);
  // Also wait for the connection to be idle: a create is acknowledged just after its library opens.
  const phase = (value: string) => page.waitForFunction(expected => {
    const status = (window as unknown as Partial<Hooks>).providerOrdinary?.status();
    return status?.session.phase === expected && !status.provider?.busy;
  }, value);
  const scope = () => page.evaluate(() => (window as unknown as Hooks).providerOrdinary.status().retainedScope);
  const name = () => page.locator('[data-library-name]').textContent();
  const unsynced = () => page.getByText('同期できていません。', { exact: true });
  const closeTab = async () => { await page.evaluate(key => sessionStorage.removeItem(key), TOKEN); await page.reload({ waitUntil: 'domcontentloaded' }); };

  await page.goto(`http://127.0.0.1:${address.port}/e2e/fixtures/provider/providerOrdinary.html`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  // A first visit stays closed and asks Google nothing.
  await button('Google Driveを使う').click();
  await button('Googleに接続').click();
  await page.getByLabel('新しいライブラリの名前').fill('Reading shelf');
  await button('作成').click();
  await phase('ready');
  const opened = await scope(); assert.ok(opened);
  assert.equal(await name(), 'Reading shelf');
  assert.deepEqual(await prompts(), ['']);
  const first = await stored();
  assert.deepEqual(Object.keys(JSON.parse(first.last!)).sort(), ['library', 'principal']);
  assert.ok(first.token); assert.equal(first.everything.includes('fixture-only-token'), false);

  // Reload inside the token lifetime: no click and no Google popup.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await phase('ready');
  assert.deepEqual(await scope(), opened); assert.equal(await name(), 'Reading shelf'); assert.deepEqual(await prompts(), []);

  // Closed tab/PWA: the library opens from this device without Google, and one click puts it back in sync.
  await closeTab();
  await phase('ready'); await unsynced().waitFor();
  assert.deepEqual(await scope(), opened); assert.equal(await name(), 'Reading shelf'); assert.deepEqual(await prompts(), []);
  await button('Googleにログイン').click();
  await unsynced().waitFor({ state: 'detached' }); await phase('ready');
  assert.deepEqual(await scope(), opened); assert.deepEqual(await prompts(), ['']);

  // Leaving for the list is respected by the next reload.
  await button('ライブラリを切り替える').click();
  await button('Reading shelf').waitFor();
  assert.equal((await stored()).last, null);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await button('Reading shelf').waitFor();
  assert.equal(await page.evaluate(() => (window as unknown as Hooks).providerOrdinary.status().retainedScope), undefined);
  assert.deepEqual(await prompts(), []);

  // Ending the connection removes the token, and nothing reconnects afterwards.
  await button('Googleとの接続を終了').click();
  await button('Googleに接続').waitFor();
  assert.deepEqual({ ...await stored(), everything: undefined }, { last: null, token: null, everything: undefined });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await button('Google Driveを使う').waitFor();

  // Another account is chosen explicitly and never inherits the remembered library.
  await button('Google Driveを使う').click();
  await button('Googleに接続').click();
  await button('Reading shelf').click();
  await phase('ready');
  assert.ok((await stored()).last);
  await closeTab();
  await phase('ready'); await button('ライブラリを切り替える').click();
  account = 'fixture-only-second-google-permission-id';
  await button('別のアカウントで接続').click();
  await button('Googleとの接続を終了').waitFor();
  await button('Driveの一覧を更新').and(page.locator(':enabled')).waitFor();
  assert.deepEqual(await prompts(), ['select_account']);
  assert.equal((await stored()).last, null);
  assert.equal(await page.evaluate(() => (window as unknown as Hooks).providerOrdinary.status().retainedScope), undefined);

  // Opening a local library also drops the remembered Drive library.
  account = undefined;
  await button('Googleとの接続を終了').click();
  await button('Googleに接続').click();
  await button('Reading shelf').click();
  await phase('ready');
  assert.ok((await stored()).last);
  await closeTab();
  await phase('ready'); await button('ライブラリを切り替える').click();
  // The list still offers it without a login.
  await page.getByRole('list', { name: 'この端末に保存済みのライブラリ一覧' }).getByRole('button', { name: 'Reading shelf' }).waitFor();
  await button('保存先を選び直す').click();
  await button('同期せずこの端末だけで使う').click();
  await page.getByLabel('新しいライブラリの名前', { exact: true }).fill('Device shelf');
  await button('作成').click();
  // A created library opens at once.
  await phase('ready');
  assert.equal(await name(), 'Device shelf');
  assert.equal((await stored()).last, null);
  assert.deepEqual(errors, []);
});

for (const engine of ['chromium', 'webkit'] as const) test(`an expired login keeps the open library editable on this device and sends its edits after the next login (${engine})`, { timeout: 180000 }, async t => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'papeer-provider-unsynced-'));
  const server = await createServer({ root: frontend, configFile: path.join(frontend, 'vite.config.ts'), cacheDir, logLevel: 'error',
    optimizeDeps: { entries: ['e2e/fixtures/provider/providerOrdinary.html'] }, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false } });
  await server.listen();
  t.after(async () => { await server.close(); await rm(cacheDir, { recursive: true, force: true }); });
  const address = server.httpServer?.address(); assert.ok(address && typeof address !== 'string');
  const browser = engine === 'chromium' ? await chromium.launch({ channel: 'msedge', headless: true }) : await webkit.launch({ headless: true });
  t.after(() => browser.close());
  const drive = createCompositionDrive(); let expired = false, bodies: string[] = [];
  const context = await browser.newContext({ viewport: { width: 1000, height: 720 } });
  await installBrowserDriveBoundary(context, { ...drive, async request(input, client) {
    if (expired) { const headers = { ...input.headers }; delete headers.authorization; return drive.request({ ...input, headers }, client); }
    const url = new URL(input.url);
    if (url.searchParams.get('alt') === 'media') bodies.push(drive.files.get(url.pathname.split('/').pop()!)?.properties?.editKind ?? '');
    return drive.request(input, client);
  } }, 'only');
  const page = await context.newPage(), errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(30000);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const unsynced = page.getByText('同期できていません。', { exact: true });
  const call = <T,>(run: (fixture: ProviderOrdinaryFixture, value: string) => T | Promise<T>, value = '') =>
    page.evaluate(([source, input]) => (0, eval)(`(${source})`)((window as unknown as Hooks).providerOrdinary, input), [run.toString(), value] as const) as Promise<Awaited<T>>;
  const settled = async (connected: boolean) => {
    for (const deadline = Date.now() + 30000; ;) {
      const status = await call(fixture => fixture.status());
      if (status.session.phase === 'ready' && !status.session.locked && !status.provider?.busy && !!status.provider?.connected === connected) return status;
      assert.ok(Date.now() < deadline, JSON.stringify(status)); await new Promise(resolve => setTimeout(resolve, 50));
    }
  };

  // The first load builds the page.
  await page.goto(`http://127.0.0.1:${address.port}/e2e/fixtures/provider/providerOrdinary.html`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await button('Google Driveを使う').click(); await button('Googleに接続').click();
  await page.getByLabel('新しいライブラリの名前').fill('Reading shelf'); await button('作成').click();
  const { retainedScope } = await settled(true);
  const note = await call(fixture => fixture.createMarkdown('Note', 'First'));
  assert.equal(await unsynced.count(), 0);

  // Google stops accepting the login while the library is open.
  expired = true; const posts = drive.posts.length;
  await call(fixture => fixture.sync().catch(() => undefined));
  await unsynced.waitFor(); await settled(false);
  assert.deepEqual((await call(fixture => fixture.status())).retainedScope, retainedScope);
  assert.equal(await page.getByText('Google への再接続が必要です').count(), 0);
  await call((fixture, id) => fixture.editMarkdownNoSync(id, 'Written while signed out'), note);

  // A new tab session has no login at all; the library and the edit are still there.
  await page.evaluate(key => sessionStorage.removeItem(key), TOKEN);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await unsynced.waitFor(); await settled(false);
  assert.equal((await call((fixture, id) => fixture.body(id), note))?.content, 'Written while signed out');
  assert.equal(drive.posts.length, posts);

  // A sign-in that Google refuses changes nothing about the library in use.
  await button('Googleにログイン').click();
  await page.getByRole('group', { name: '同期の状態' }).getByRole('alert').waitFor(); await settled(false);
  await call((fixture, id) => fixture.editMarkdownNoSync(id, 'Written after a refused login'), note);

  expired = false;
  await button('Googleにログイン').click();
  await unsynced.waitFor({ state: 'detached' }); await settled(true);
  await call(fixture => fixture.sync());
  assert.ok(drive.posts.length > posts, 'the edits made without a login are sent');
  assert.equal((await call(fixture => fixture.snapshot())).active?.pending.length, 0);
  assert.equal((await call((fixture, id) => fixture.body(id), note))?.content, 'Written after a refused login');

  // The next launch leaves the edits it has stored, and reads the one that came since.
  await call(fixture => fixture.sync());
  const edits = () => bodies.filter(kind => kind === 'edit-record').length; assert.ok(edits() > 0);
  await page.reload({ waitUntil: 'domcontentloaded' }); bodies = []; await settled(true);
  await call(fixture => fixture.sync()); assert.equal(edits(), 0, bodies.join(' '));
  assert.equal((await call((fixture, id) => fixture.body(id), note))?.content, 'Written after a refused login');
  // Without the note of them (its own database, thrown away here) they are read again, and nothing is lost.
  await page.evaluate(() => new Promise<void>((resolve, reject) => { const gone = indexedDB.deleteDatabase('papeer.drive-received.v1'); gone.onsuccess = () => resolve(); gone.onerror = () => reject(gone.error); }));
  await page.reload({ waitUntil: 'domcontentloaded' }); bodies = []; await settled(true);
  await call(fixture => fixture.sync()); assert.ok(edits() > 0);
  assert.equal((await call((fixture, id) => fixture.body(id), note))?.content, 'Written after a refused login');
  assert.deepEqual(errors, []);
});
