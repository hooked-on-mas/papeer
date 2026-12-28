import type { EditScope } from '../../../runtime/edits/ports.ts';
import type { StoredEdit } from '../../../runtime/edits/repository.ts';
import type { HostOperation, LocalHostAuthority } from '../localHostAuthority.ts';
import { canonicalHostTransaction } from '../canonicalHostTransaction.ts';
import { assertAdmission, targetsOf } from '../indexedDbPlan.ts';

/** The ids of every document's edits. Reads keys only, apart from edits that were not seen before. */
export async function readContentStamps(authority: LocalHostAuthority, operation: HostOperation, scope: EditScope): Promise<Record<string, string>> {
  const namespace = JSON.stringify([scope.accountId, scope.libraryId, scope.epoch]);
  const id = (key: IDBValidKey) => (JSON.parse(String(key)) as [string, string])[1];
  return canonicalHostTransaction<Record<string, string>>(authority, operation, ['roots', 'edits'], 'readonly', (tx, tuple, finish) => {
    assertAdmission(tuple, scope);
    const targets = targetsOf(authority, namespace), edits = tx.objectStore('edits');
    const roots = tx.objectStore('roots').index('scope').getAllKeys(namespace), keys = edits.index('scope').getAllKeys(namespace);
    let pending = 2;
    const ready = () => {
      if (--pending) return;
      const lists = new Map<string, string[]>(roots.result.map(key => [id(key), []]));
      for (const key of keys.result) lists.get(targets.get(String(key))!)?.push(id(key));
      finish(Object.fromEntries([...lists].map(([target, ids]) => [target, ids.join()])));
    };
    roots.onsuccess = ready;
    keys.onsuccess = () => {
      const unseen = keys.result.filter(key => !targets.has(String(key)));
      const learn = (row: { key: string; value: StoredEdit }) => { targets.set(row.key, row.value.batch.targetId); };
      if (unseen.length > 32) { pending++; const all = edits.index('scope').getAll(namespace); all.onsuccess = () => { all.result.forEach(learn); ready(); }; }
      else for (const key of unseen) { pending++; const row = edits.get(key); row.onsuccess = () => { learn(row.result); ready(); }; }
      ready();
    };
  });
}
