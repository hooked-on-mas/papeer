import type { EditScope } from '../../../runtime/edits/ports.ts';
import type { ResourceMetadata } from '../../../runtime/edits/contracts.ts';
import { assertResourceMetadata } from '../../../runtime/edits/contentPublication.ts';
import type { HostOperation, LocalHostAuthority } from '../localHostAuthority.ts';
import { canonicalHostTransaction } from '../canonicalHostTransaction.ts';

/** The files this scope describes without holding their bytes. Reads keys only on the side of the bytes. */
export async function readMissingResources(authority: LocalHostAuthority, operation: HostOperation, scope: EditScope): Promise<ResourceMetadata[]> {
  const namespace = JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]);
  const missing = await canonicalHostTransaction<ResourceMetadata[]>(authority, operation, ['resources', 'resourceBytes'], 'readonly', (tx, _tuple, finish) => {
    const described = tx.objectStore('resources').index('scope').getAll(namespace), held = tx.objectStore('resourceBytes').index('scope').getAllKeys(namespace);
    let pending = 2;
    const ready = () => {
      if (--pending) return;
      const keys = new Set(held.result.map(String));
      finish((described.result as { value: ResourceMetadata }[]).map(row => row.value).filter(value => !keys.has(JSON.stringify([namespace, value.sha256]))));
    };
    described.onsuccess = ready; held.onsuccess = ready;
  });
  missing.forEach(assertResourceMetadata); return missing;
}
