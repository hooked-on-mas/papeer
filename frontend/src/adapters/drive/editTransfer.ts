import { canonicalJson } from '../../runtime/edits/editModel.ts';
import { validateRepositoryCheckpoint, type DatasetManifest, type EditRecord, type ResourceMetadata, type RepositoryCheckpoint } from '../../runtime/edits/contracts.ts';
import type { EditScope } from '../../runtime/edits/ports.ts';
import { scopeKey } from '../../runtime/edits/repository.ts';
import type { EditTransferPort } from '../../runtime/edits/replication.ts';
import type { StoredResource } from '../../runtime/edits/ports.ts';
import { assertResourceMetadata, resourceHash } from '../../runtime/edits/contentPublication.ts';
import { assertEditRecord } from '../../runtime/edits/editRecord.ts';
import { assertDatasetManifest } from '../../runtime/edits/datasetManifest.ts';

/** Binary/authenticated I/O only. Both hosts use the envelope rules below. */
export interface DriveEditStorage {
  bindAccount(accountId: string): Promise<DriveEditStorage>;
  assertCurrent(): void | Promise<void>;
  exchangeReading?(namespace: string, folderId: string, device: string, payload: string | null): Promise<string[]>;
  sharedEditFiles(namespace: string): Promise<{ id: string; version?: string | null; kind?: string | null }[]>;
  annotation(id: string): Promise<unknown>;
  /** Resolves with the file it made, where the storage knows it. */
  saveSharedEdit(namespace: string, folderId: string, id: string, value: unknown): Promise<{ id: string; version?: string } | void>;
  sharedResource(namespace: string, metadata: ResourceMetadata, blobId: string): Promise<Uint8Array>;
  saveSharedResource(namespace: string, folderId: string, resource: StoredResource): Promise<void>;
}

/** A Drive file whose contents this device has stored: enough to leave it alone from then on, and to find a resource's bytes. */
export type ReceivedDriveFile = { id: string; version: string; digest: string }
  & ({ kind: 'edit-record'; batchId: string } | { kind: 'resource'; metadata: ResourceMetadata; blobId: string });
/** Kept between launches, so that a launch reads only what is new. `load` gives only what is stored still. Without it everything is read. */
export interface ReceivedDriveFiles { load(): Promise<ReceivedDriveFile[]>; save(files: ReceivedDriveFile[]): Promise<void> }

/** How many envelope bodies one pull reads at once. Drive allows far more; this keeps a slow link and the token lease calm. */
const BODY_READS_AT_ONCE = 12;

/**
 * Reads bodies concurrently and keeps each outcome by id, so the caller can consume them in its own order and see the first
 * failure in that order. After a failure no further reads start: every id listed before the failed one has already been picked.
 */
async function fetchBodies(ids: string[], read: (id: string) => Promise<unknown>, progress?: (done: number, total: number) => void) {
  const results = new Map<string, { value: unknown } | { error: unknown }>();
  let next = 0, failed = false;
  const worker = async () => {
    while (!failed && next < ids.length) {
      const id = ids[next++];
      try { results.set(id, { value: await read(id) }); progress?.(results.size, ids.length); }
      catch (error) { failed = true; results.set(id, { error }); }
    }
  };
  if (ids.length) progress?.(0, ids.length);
  await Promise.all(Array.from({ length: Math.min(BODY_READS_AT_ONCE, ids.length) }, worker));
  return results;
}

/** Drive IDs, query syntax, authentication and upload framing stop at this adapter. */
export function createDriveEditTransfer(session: DriveEditStorage, scope: EditScope, folderId: string): EditTransferPort & {
  uploadCheckpoint(checkpoint: RepositoryCheckpoint, objectId: string): Promise<void>;
  uploadDatasetManifest(manifest: DatasetManifest): Promise<void>;
} {
  scope = Object.freeze({ ...scope });
  let binding: Promise<DriveEditStorage> | undefined = session.bindAccount(scope.accountId);
  void binding.catch(() => undefined); // Preserve rejection for the caller without an idle unhandled rejection.
  const boundSession = async () => {
    const attempt = binding ??= session.bindAccount(scope.accountId);
    try { return await attempt; }
    catch (error) {
      // Failed initial identity lookup sent no scoped payload and may retry.
      // Once acquired, the lease never rebinds after an authentication change.
      if (binding === attempt) binding = undefined;
      throw error;
    }
  };
  return transferWithReceiver(() => boundSession(), scope, folderId);
}

/** Host-private composition: identity was already pinned by the fixed provider host.
 * Canonical account UUIDs never rebind a Google credential receiver.
 */
export function createBoundDriveEditTransfer(session: Omit<DriveEditStorage, 'bindAccount'>, scope: EditScope, folderId: string, received?: ReceivedDriveFiles) {
  return transferWithReceiver(async () => { await session.assertCurrent(); return session; }, scope, folderId, received);
}

function transferWithReceiver(boundSession: () => Promise<Omit<DriveEditStorage, 'bindAccount'>>, scope: EditScope, folderId: string, received?: ReceivedDriveFiles): EditTransferPort & {
  uploadCheckpoint(checkpoint: RepositoryCheckpoint, objectId: string): Promise<void>; uploadDatasetManifest(manifest: DatasetManifest): Promise<void>;
} {
  scope = Object.freeze({ ...scope });
  const namespace = crypto.subtle.digest('SHA-256', new TextEncoder().encode(scopeKey(scope))).then(value =>
    [...new Uint8Array(value)].map(byte => byte.toString(16).padStart(2, '0')).join(''));
  const seen = new Map<string, { version?: string | null; digest: string; kind: string }>();
  const pending = new Map<string, Record<string, unknown>>();
  const references = new Map<string, { metadata: ResourceMetadata; blobIds: string[] }>();
  const refer = (metadata: ResourceMetadata, blobId: string) => {
    const reference = references.get(metadata.id) ?? { metadata, blobIds: [] };
    if (canonicalJson(reference.metadata) !== canonicalJson(metadata)) throw new Error('resource-id-reused');
    if (!reference.blobIds.includes(blobId)) reference.blobIds.push(blobId);
    references.set(metadata.id, reference);
  };
  let recalled = !received;
  /** What an earlier launch stored counts as seen, as far as Drive still lists it. A file with another version is read, and compared. */
  const recall = async (listed: { id: string; version?: string | null }[]) => {
    if (recalled) return;
    try {
      const before = new Map((await received!.load()).map(file => [file.id, file]));
      for (const { id, version } of listed) {
        const file = before.get(id); if (!file || seen.has(id)) continue;
        if (file.kind === 'resource' && file.version === version) refer(file.metadata, file.blobId);
        seen.set(id, { version: file.version, digest: file.digest, kind: file.kind });
      }
      recalled = true;
    } catch { /* Read again, as without it. The next pull asks once more. */ }
  };
  /** Only what this device has stored: a file noted too early would never be read again. */
  const keep = (id: string, data: Record<string, unknown>) => {
    const file = seen.get(id); if (!received || typeof file?.version !== 'string') return [];
    const anchor = { id, version: file.version, digest: file.digest };
    return data.kind === 'edit-record' ? [{ ...anchor, kind: data.kind, batchId: (data.record as EditRecord).batch.id } as const]
      : data.kind === 'resource' ? [{ ...anchor, kind: data.kind, metadata: data.metadata as ResourceMetadata, blobId: data.blobId as string } as const] : [];
  };
  const save = (files: ReceivedDriveFile[]) => { if (files.length) void received?.save(files).catch(() => undefined); };
  /** An own file need not be read back: its edit is stored here already. (Read again if Drive raises its version, and compared then.) */
  const noteSent = async (file: { id: string; version?: string } | void, envelope: { kind: 'edit-record'; record: EditRecord }) => {
    if (typeof file?.id !== 'string' || typeof file.version !== 'string') return;
    // As it would be read back, so that a later reading of the same file compares equal.
    const asRead: unknown = JSON.parse(JSON.stringify(envelope));
    seen.set(file.id, { version: file.version, digest: await resourceHash(new TextEncoder().encode(canonicalJson(asRead))), kind: envelope.kind });
    save(keep(file.id, envelope));
  };
  return {
    async exchangeReading(device, payload) {
      const session = await boundSession();
      if (!session.exchangeReading) throw new Error('reading-unavailable');
      return session.exchangeReading(await namespace, folderId, device, payload);
    },
    async pull(options) {
      const session = await boundSession();
      const edits: EditRecord[] = [], imports: { batchId: string; peerId: string }[] = [];
      const checkpoints: RepositoryCheckpoint[] = [];
      const manifests: DatasetManifest[] = [];
      const resources = new Map<string, ResourceMetadata>();
      // Earlier versions sent a receipt for every edit they received. Nothing uses them, and there are as many as of all the rest.
      const listed = (await session.sharedEditFiles(await namespace)).filter(file => file.kind !== 'import-receipt');
      if (!options?.dataset) await recall(listed);
      const take = async (files: typeof listed) => {
        // A first pull reads every envelope, and each read costs a network round trip. Fetch the bodies a few at a time,
        // then validate and record them one by one in listing order exactly as before.
        const bodies = await fetchBodies(files.filter(file => {
          const previous = seen.get(file.id), kind = file.kind ?? previous?.kind;
          const datasetObject = kind === 'dataset-manifest' || kind === 'repository-checkpoint';
          if (datasetObject && !options?.dataset) return false;
          return !(previous && previous.version === file.version && !datasetObject);
        }).map(file => file.id), id => session.annotation(id), options?.progress);
        for (const file of files) {
          const previous = seen.get(file.id);
          const kind = file.kind ?? previous?.kind;
          const datasetObject = kind === 'dataset-manifest' || kind === 'repository-checkpoint';
          if (datasetObject && !options?.dataset) continue;
          let value: unknown;
          let digest = previous?.digest;
          if (previous && previous.version === file.version && !datasetObject) {
            value = pending.get(file.id);
            if (!value) continue;
          } else {
            const body = bodies.get(file.id);
            if (!body) throw new Error('drive-file-not-read');
            if ('error' in body) throw body.error;
            value = body.value;
            digest = await resourceHash(new TextEncoder().encode(canonicalJson(value)));
            if (previous && digest !== previous.digest) throw new Error('immutable-drive-file-changed');
          }
          const data = value as { kind?: string; batchId?: unknown; peerId?: unknown; record?: EditRecord; metadata?: ResourceMetadata; blobId?: unknown; checkpoint?: RepositoryCheckpoint; manifest?: DatasetManifest };
          if (data?.kind === 'import-receipt') {
            if (typeof data.batchId !== 'string' || !/^[0-9a-f-]{36}$/.test(data.batchId)
              || typeof data.peerId !== 'string' || !/^[0-9a-f-]{36}$/.test(data.peerId)
              || Object.keys(data).sort().join(',') !== 'batchId,kind,peerId') throw new Error('invalid-import-receipt');
            imports.push({ batchId: data.batchId, peerId: data.peerId });
          } else if (data?.kind === 'dataset-manifest') {
            if (Object.keys(data).sort().join(',') !== 'kind,manifest') throw new Error('invalid-dataset-envelope');
            assertDatasetManifest(data.manifest, scope); if (options?.dataset) manifests.push(data.manifest);
          } else if (data?.kind === 'repository-checkpoint') {
            if (Object.keys(data).sort().join(',') !== 'checkpoint,kind') throw new Error('invalid-checkpoint-envelope');
            validateRepositoryCheckpoint(data.checkpoint);
            if (data.checkpoint.libraryId !== scope.libraryId) throw new Error('batch-scope');
            if (options?.dataset) checkpoints.push(data.checkpoint);
          } else if (data?.kind === 'edit-record') {
            if (Object.keys(data).sort().join(',') !== 'kind,record') throw new Error('invalid-edit-envelope');
            assertEditRecord(data.record);
            if (data.record.batch.libraryId !== scope.libraryId) throw new Error('batch-scope');
            edits.push(data.record);
          } else if (data?.kind === 'resource') {
            if (Object.keys(data).sort().join(',') !== 'blobId,kind,metadata' || typeof data.blobId !== 'string') throw new Error('invalid-resource-envelope');
            assertResourceMetadata(data.metadata);
            refer(data.metadata, data.blobId);
            resources.set(data.metadata.id, data.metadata);
          } else throw new Error('invalid-edit-envelope');
          seen.set(file.id, { version: file.version, digest: digest!, kind: data.kind });
          if (data.kind !== 'dataset-manifest' && data.kind !== 'repository-checkpoint') pending.set(file.id, data);
        }
      };
      if (options?.dataset) {
        // Opening a library uses its published snapshot only, two files however long the library has been in use. The edits
        // since then are left, unseen, for the first ordinary pull; the resource envelopes are read when the
        // snapshot names resources, to find their bytes. A file that does not say what it is gets read.
        const later = ['edit-record', 'resource'];
        await take(listed.filter(file => !later.includes(file.kind ?? seen.get(file.id)?.kind ?? '')));
        if (manifests.some(manifest => manifest.resources.length)) await take(listed.filter(file => (file.kind ?? seen.get(file.id)?.kind) === 'resource'));
      } else await take(listed);
      await session.assertCurrent();
      return structuredClone({ edits, imports, resources: [...resources.values()], checkpoints, manifests });
    },
    holdsResource: id => references.has(id),
    acknowledgePull: async (batchIds, receipts, resourceIds) => {
      await (await boundSession()).assertCurrent();
      const batches = new Set(batchIds), imports = new Set(receipts), resources = new Set(resourceIds), stored: ReceivedDriveFile[] = [];
      for (const [id, data] of pending) {
        const handled = data.kind === 'edit-record' ? batches.has((data.record as EditRecord).batch.id)
          : data.kind === 'import-receipt' ? imports.has(`${data.batchId}:${data.peerId}`)
          : data.kind === 'resource' && resources.has((data.metadata as ResourceMetadata).id);
        if (handled) { pending.delete(id); stored.push(...keep(id, data)); }
      }
      save(stored);
    },
    uploadDatasetManifest: async manifest => {
      const stable = structuredClone(manifest);
      const session = await boundSession(); assertDatasetManifest(stable, scope);
      await session.saveSharedEdit(await namespace, folderId, stable.id, { kind: 'dataset-manifest', manifest: stable });
      await session.assertCurrent();
    },
    uploadCheckpoint: async (checkpoint, objectId) => {
      checkpoint = structuredClone(checkpoint);
      const session = await boundSession();
      validateRepositoryCheckpoint(checkpoint);
      if (checkpoint.libraryId !== scope.libraryId) throw new Error('batch-scope');
      await session.saveSharedEdit(await namespace, folderId, objectId, { kind: 'repository-checkpoint', checkpoint });
      await session.assertCurrent();
    },
    upload: async record => {
      const stable = structuredClone(record);
      const session = await boundSession();
      assertEditRecord(stable); if (stable.batch.libraryId !== scope.libraryId) throw new Error('batch-scope');
      const envelope = { kind: 'edit-record' as const, record: stable };
      const made = await session.saveSharedEdit(await namespace, folderId, stable.batch.id, envelope);
      await session.assertCurrent();
      await noteSent(made, envelope);
    },
    uploadResource: async resource => {
      resource = structuredClone(resource);
      const session = await boundSession();
      assertResourceMetadata(resource.metadata);
      if (resource.bytes.byteLength !== resource.metadata.byteLength || await resourceHash(resource.bytes) !== resource.metadata.sha256) throw new Error('resource-hash');
      await session.saveSharedResource(await namespace, folderId, resource);
      await session.assertCurrent();
    },
    downloadResource: async metadata => {
      metadata = structuredClone(metadata);
      const session = await boundSession();
      const reference = references.get(metadata.id);
      if (!reference || canonicalJson(reference.metadata) !== canonicalJson(metadata)) throw new Error('resource-descriptor-changed');
      let failure: unknown = new Error('resource-unavailable');
      for (const blobId of reference.blobIds) {
        try {
          const bytes = await session.sharedResource(await namespace, metadata, blobId);
          await session.assertCurrent();
          return { metadata, bytes };
        }
        catch (error) { failure = error; }
      }
      throw failure;
    },
  };
}
