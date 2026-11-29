import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { LegacyBackupPlan, LegacyBackupManifest } from '../src/runtime/edits/contracts.ts';
import { assertLegacyBackupManifest, compareBackupKeys, captureLegacyBackup, legacyInventoryHash, readLegacyBackupEntry, type LegacyBackupPort } from '../src/migrations/legacyBackup.ts';

const fixture = JSON.parse(readFileSync(new URL('../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8')).legacyBackup;

test('backup manifests use the same Python hash and scalar key ordering, including empty bodies and nested journals', async () => {
  const manifest = fixture.plan.manifest as LegacyBackupManifest;
  await assertLegacyBackupManifest(manifest);
  assert.equal(await legacyInventoryHash(manifest), manifest.inventorySha256);
  assert.ok(compareBackupKeys(['drafts', '\ue000'], ['drafts', '😀']) < 0);
  for (const mode of ['duplicate', 'unsorted', 'parent', 'collision', 'digest']) {
    const bad = structuredClone(manifest);
    if (mode === 'duplicate') bad.entries.splice(1, 0, structuredClone(bad.entries[0]));
    if (mode === 'unsorted') bad.entries.reverse();
    if (mode === 'parent') bad.containers = [];
    if (mode === 'collision') { bad.containers.push(bad.entries[0].key); bad.containers.sort(compareBackupKeys); }
    bad.inventorySha256 = mode === 'digest' ? '0'.repeat(64) : await legacyInventoryHash(bad);
    await assert.rejects(assertLegacyBackupManifest(bad));
  }
});

test('the common capture/read entry preserves its fixed input despite a mutating host callback', async () => {
  const plan: LegacyBackupPlan = structuredClone(fixture.plan), bodies = new Map<string, Uint8Array>(fixture.bodies.map((value: { sha256: string; dataBase64: string }) => [value.sha256, Uint8Array.from(Buffer.from(value.dataBase64, 'base64'))]));
  const port: LegacyBackupPort = { inventory: async () => plan, plan: async () => plan, assertCurrent: async () => {},
    capture: async input => structuredClone(input.manifest), load: async () => plan.manifest, object: async (_id, entry) => Uint8Array.from(bodies.get(entry.sha256)!) };
  assert.deepEqual(await captureLegacyBackup(port, plan), plan.manifest);
  const entry = plan.manifest.entries[0]; assert.deepEqual(await readLegacyBackupEntry(port, plan.manifest, entry.key), bodies.get(entry.sha256));
  await assert.rejects(captureLegacyBackup({ ...port, capture: async input => { input.manifest.id = crypto.randomUUID(); return input.manifest; } }, plan), /backup-plan-changed/);
  await assert.rejects(readLegacyBackupEntry({ ...port, object: async (_id, input) => { input.byteLength = 1; return new Uint8Array([1]); } }, plan.manifest, entry.key), /backup-object-hash/);
  assert.deepEqual(plan, fixture.plan);
});
