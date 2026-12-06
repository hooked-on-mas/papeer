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
  const closeTab = async () => { await page.evaluate(key => sessionStorage.removeItem(key), TOKEN); await page.reload({ waitUntil: 'domcontentloaded' }); };

  await page.goto(`http://127.0.0.1:${address.port}/e2e/fixtures/provider/providerOrdinary.html`, { waitUntil: 'domcontentloaded' });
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

  // Closed tab/PWA: the section is already open and one click returns to the library.
  await closeTab();
  await button('Googleに接続').click();
  await phase('ready');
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
  await button('保存先を選び直す').click();
  await button('同期せずこの端末だけで使う').click();
  await page.getByLabel('新しいライブラリの名前', { exact: true }).fill('Device shelf');
  await button('作成').click();
  const acknowledge = button('一覧に表示');
  await acknowledge.or(button('Device shelf')).first().waitFor();
  if (await acknowledge.isVisible()) await acknowledge.click();
  await button('Device shelf').click();
  await phase('ready');
  assert.equal(await name(), 'Device shelf');
  assert.equal((await stored()).last, null);
  assert.deepEqual(errors, []);
});
