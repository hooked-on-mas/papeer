import type { DatasetManifest, EditRecord, ResourceMetadata, RepositoryCheckpoint } from './contracts.ts';
import { assertBatch, canonicalJson } from './editModel.ts';
import type { ContentRepository, StoredResource } from './ports.ts';
import { batchResourceIds, publicationItem, publicationResourceIds } from './contentPublication.ts';
import { assertEditRecord } from './editRecord.ts';
import { assertDatasetAccess, datasetAccess } from './datasetControl.ts';
import { consumeInOrder } from './readAhead.ts';
import { isResourceBytesMissing } from './fileArrivals.ts';

const SUSPENDED = new Error('replication-suspended');

export interface EditTransferPort {
  exchangeReading?(device: string, payload: string | null): Promise<string[]>;
  /** With `dataset`, the published snapshots and what they name; the edits since then only as far as they came along.
   * `progress` hears how many of the files this pull has to read have been read. */
  pull(options?: { dataset?: boolean; progress?: (done: number, total: number) => void }): Promise<{ edits: EditRecord[]; imports: { batchId: string; peerId: string }[]; resources?: ResourceMetadata[]; checkpoints?: RepositoryCheckpoint[]; manifests?: DatasetManifest[] }>;
  acknowledgePull?(batchIds: string[], receipts: string[], resourceIds: string[]): Promise<void>;
  upload(record: EditRecord): Promise<void>;
  uploadResource(resource: StoredResource): Promise<void>;
  downloadResource(metadata: ResourceMetadata): Promise<StoredResource>;
  /** This file has been seen there, so it need not be sent. */
  holdsResource?(id: string): boolean;
}
/** Files that arrive apart from the records: `look` after new ones were noted, `open` once the records naming them are stored. */
export interface FileReceiver { look(): Promise<void>; open(): void }
export type ReplicationState = { running: boolean; suspended: boolean; error: string;
  /** How far the running pass has read the records, for a screen that waits for them. */
  receiving?: { done: number; total: number } | null;
  /** Grows whenever received records have been stored. The pass goes on after that, confirming and sending. */
  received?: number;
  /** Suspended still, but a resume has been asked for and waits for its access check. */
  starting?: boolean };
const PROGRESS_INTERVAL = 200;
/** One transaction each. */
const EXPECTED_AT_ONCE = 100;
/** A first receive notes hundreds of edits as imported here, in groups. */
const IMPORT_GROUP = 50;
/** Records that name no file, such as every stroke of the pen, stand for themselves: whoever receives one before its parent keeps it waiting. */
const RECORDS_AT_ONCE = 6;
const namedResources = (record: EditRecord) => record.publication ? publicationResourceIds(record.publication) : batchResourceIds(record.batch);

/** A scope's sender outlives its views. Suspend on logout; resume only with that scope's credentials. */
export class EditReplication {
  private readonly repository: ContentRepository;
  private readonly transfer: EditTransferPort;
  private readonly peerId: string;
  private readonly files?: FileReceiver;
  private looked = false;
  private flight?: Promise<void>;
  private state: ReplicationState = { running: false, suspended: false, error: '' };
  private listeners = new Set<() => void>();
  constructor(repository: ContentRepository, transfer: EditTransferPort, peerId: string, files?: FileReceiver) {
    this.repository = repository; this.transfer = transfer; this.peerId = peerId; this.files = files;
  }
  getSnapshot = () => this.state;
  get scope() { return this.repository.scope; }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(fields: Partial<ReplicationState>) { this.state = { ...this.state, ...fields }; this.listeners.forEach(listener => listener()); }
  private progressAt = 0;
  private progress(done: number, total: number) {
    if (!total || (done > 0 && done < total && Math.abs(Date.now() - this.progressAt) < PROGRESS_INTERVAL)) return;
    this.progressAt = Date.now(); this.update({ receiving: { done, total } });
  }
  private async acknowledgeImports(receipts: { batchId: string; peerId: string }[]) {
    if (receipts.length > 1 && this.repository.acknowledgeImports) await this.repository.acknowledgeImports(receipts);
    else for (const { batchId, peerId } of receipts) await this.repository.acknowledgeImport(batchId, peerId);
  }
  setStarting = (starting: boolean) => { if (!!this.state.starting !== starting) this.update({ starting }); };
  suspend = () => this.update({ suspended: true, ...(this.state.starting ? { starting: false } : {}) });
  suspendAndWait = async () => { this.suspend(); await this.flight?.catch(() => undefined); };
  resume = () => { this.update({ suspended: false, ...(this.state.starting ? { starting: false } : {}) }); return this.flush(); };
  flush = (): Promise<void> => {
    if (this.flight) return this.flight;
    if (this.state.suspended) return Promise.resolve();
    this.flight = Promise.resolve().then(async () => {
      this.update({ running: true, error: '' });
      try {
        const control = await this.repository.datasetControl();
        if (control) assertDatasetAccess(datasetAccess(control), this.repository.scope, 'edit');
        if (this.state.suspended) return;
        const incoming = await this.transfer.pull({ progress: (done, total) => this.progress(done, total) });
        if (this.state.suspended) return;
        incoming.edits.forEach(assertEditRecord);
        // Initial content is imported explicitly through its completed dataset manifest.
        // A checkpoint listed before publication completes must not expose a catalog.
        const arrivals = incoming.edits.map(edit => edit.batch);
        arrivals.forEach(batch => {
          assertBatch(batch);
          if (batch.libraryId !== this.repository.scope.libraryId) throw new Error('batch-scope');
        });
        const named = incoming.resources ?? [], missing: ResourceMetadata[] = [];
        if (this.files && this.repository.expectResources) {
          // A list and its notes need no PDF. The files are noted here, and follow on their own once the records are stored.
          for (let index = 0; index < named.length; index += EXPECTED_AT_ONCE) {
            if (this.state.suspended) return;
            await this.repository.expectResources(named.slice(index, index + EXPECTED_AT_ONCE));
          }
          // The first pass looks even if it names none: files noted at an earlier launch may be missing still.
          if (named.length || !this.looked) { await this.files.look(); this.looked = true; }
        } else for (const metadata of named) {
          if (this.state.suspended) return;
          const stored = await this.repository.resourceMetadata(metadata.id);
          if (stored) {
            if (canonicalJson(stored) !== canonicalJson(metadata)) throw new Error('resource-id-reused');
            continue;
          }
          missing.push(metadata);
        }
        // Downloads run a few ahead of the store; each one is checked and stored in listing order, as before.
        try {
          await consumeInOrder(missing, metadata => this.transfer.downloadResource(metadata), async (metadata, resource) => {
            if (this.state.suspended) throw SUSPENDED;
            if (canonicalJson(resource.metadata) !== canonicalJson(metadata)) throw new Error('resource-descriptor-changed');
            await this.repository.storeResource({ id: metadata.id, sha256: metadata.sha256, mediaType: metadata.mediaType,
              bytes: resource.bytes, expected: metadata });
          }, { weight: metadata => metadata.byteLength });
        } catch (error) { if (error === SUSPENDED) return; throw error; }
        if (this.state.suspended) return;
        await this.repository.receiveRecords(incoming.edits);
        // A screen can show what has arrived without waiting for the rest of the pass.
        if (incoming.edits.length) this.update({ receiving: null, received: (this.state.received ?? 0) + 1 });
        this.files?.open();
        const unconfirmed: string[] = [];
        for (const id of new Set(arrivals.map(batch => batch.id))) {
          if (this.state.suspended) return;
          if (!(await this.repository.receipt(id))?.importedBy.includes(this.peerId)) unconfirmed.push(id);
        }
        // This says durable import, including parent-waiting data. It does not claim adoption/conflict resolution. It stays on
        // this device: none asks which of the others have an edit, and one more file on Drive for each would be read by them all.
        for (let index = 0; index < unconfirmed.length; index += IMPORT_GROUP) {
          if (this.state.suspended) return;
          await this.acknowledgeImports(unconfirmed.slice(index, index + IMPORT_GROUP).map(batchId => ({ batchId, peerId: this.peerId })));
        }
        if (this.state.suspended) return;
        const receivedReceipts: string[] = [], unrecorded: { batchId: string; peerId: string }[] = [];
        for (const receipt of incoming.imports) {
          const local = await this.repository.receipt(receipt.batchId);
          if (local) {
            if (!local.importedBy.includes(receipt.peerId)) unrecorded.push(receipt);
            receivedReceipts.push(`${receipt.batchId}:${receipt.peerId}`);
          }
        }
        await this.acknowledgeImports(unrecorded);
        await this.transfer.acknowledgePull?.(arrivals.map(batch => batch.id), receivedReceipts,
          named.map(resource => resource.id));
        const uploadedResources = new Set<string>();
        const uploadResources = async (ids: string[]) => {
          for (const id of ids) {
            if (this.state.suspended) return;
            if (uploadedResources.has(id)) continue;
            let resource: StoredResource | undefined;
            try { resource = await this.repository.readResource(id); }
            catch (error) {
              // An edit of a paper whose file has not arrived here: the file is where it would be sent.
              if (!isResourceBytesMissing(error) || !this.transfer.holdsResource?.(id)) throw error;
              uploadedResources.add(id); continue;
            }
            if (!resource) throw new Error('missing-resource');
            if (this.state.suspended) return;
            await this.transfer.uploadResource(resource); uploadedResources.add(id);
          }
        };
        const records = (await this.repository.pendingRecords()).sort((a, b) => Number(!!b.publication) - Number(!!a.publication));
        const alone: EditRecord[] = [];
        // New items first, then what else names files: one after another, each behind the files it names.
        for (const record of records) {
          assertEditRecord(record);
          if (record.publication) publicationItem(record.publication);
          const resources = namedResources(record);
          if (!record.publication && !resources.length) { alone.push(record); continue; }
          await uploadResources(resources);
          if (this.state.suspended) return;
          await this.transfer.upload(record);
          await this.repository.acknowledgeUpload(record.batch.id);
        }
        const sent = new Set<string>(), note = async (id: string) => { await this.repository.acknowledgeUpload(id); sent.delete(id); };
        try {
          await consumeInOrder(alone, async record => { if (this.state.suspended) throw SUSPENDED; await this.transfer.upload(record); sent.add(record.batch.id); },
            record => note(record.batch.id), { ahead: RECORDS_AT_ONCE });
        } catch (error) { if (error === SUSPENDED) return; throw error; }
        // What went out beside a failed one is noted too: sent again, it would be one more file on Drive every time.
        finally { for (const id of [...sent]) await note(id).catch(() => undefined); }
      } catch (error) { this.update({ error: String(error) }); throw error; }
      finally { this.update({ running: false, ...(this.state.receiving ? { receiving: null } : {}) }); this.flight = undefined; }
    });
    return this.flight;
  };
}
