/** Browser storage protection: ask the browser not to evict our data, and report what it says. The web host passes navigator.storage. */
export type DeviceStorageApi = {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
  estimate?: () => Promise<{ usage?: number }>;
};
export type DeviceStorageState = { persisted: boolean | null; usageBytes: number | null };


/** Each request asks at most once per instance; failures are swallowed (the browser may refuse or lack the API). */
export function createPersistentStorageRequest(storage: DeviceStorageApi | undefined): () => Promise<void> {
  let pending: Promise<void> | null = null;
  return () => {
    pending ??= (async () => {
      try {
        if (!storage?.persisted || !storage.persist) return;
        if (!(await storage.persisted())) await storage.persist();
      } catch { /* best effort */ }
    })();
    return pending;
  };
}

let pageRequest: (() => Promise<void>) | null = null;
/** Asks once per page load. */
export function requestPersistentStorage(storage: DeviceStorageApi | undefined): Promise<void> {
  pageRequest ??= createPersistentStorageRequest(storage);
  return pageRequest();
}

export async function readDeviceStorage(storage: DeviceStorageApi | undefined): Promise<DeviceStorageState> {
  let persisted: boolean | null = null, usageBytes: number | null = null;
  try { if (storage?.persisted) persisted = await storage.persisted(); } catch { /* unknown */ }
  try {
    const usage = storage?.estimate ? (await storage.estimate()).usage : undefined;
    if (typeof usage === 'number' && Number.isFinite(usage) && usage >= 0) usageBytes = usage;
  } catch { /* unknown */ }
  return { persisted, usageBytes };
}

function describeUsage(bytes: number): string {
  const mb = bytes / 1_000_000;
  if (mb < 1) return '1 MB 未満';
  const rounded = Math.round(mb);
  if (rounded >= 1000) return `約 ${(mb / 1000).toFixed(1)} GB`;
  return `約 ${rounded} MB`;
}

export function describeDeviceStorage({ persisted, usageBytes }: DeviceStorageState): string {
  const head = persisted === true ? '保護あり（ブラウザが自動で消すことはありません）'
    : persisted === false ? '保護なし（空き容量が少ないとブラウザが消すことがあります）'
      : '確認できません';
  return usageBytes === null ? head : `${head}・使用量 ${describeUsage(usageBytes)}`;
}
