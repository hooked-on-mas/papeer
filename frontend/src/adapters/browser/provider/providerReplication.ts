import type { ActiveLibraryProof, HostLease } from '../../../features/bootstrap/bootstrapPorts.ts';
import type { ResourceInspectionPort } from '../../../runtime/edits/ports.ts';
import { EditReplication, type EditTransferPort } from '../../../runtime/edits/replication.ts';
import { createPlanEvidence, fingerprintPlanInput } from '../../../runtime/edits/repositoryExecution.ts';
import { createPlannedRepositoryDraft } from '../../../runtime/edits/repositoryFacadeDraft.ts';
import type { ResourceMetadata } from '../../../runtime/edits/contracts.ts';
import { canonicalJson } from '../../../runtime/edits/editModel.ts';
import { IndexedDbPlan } from '../indexedDbPlan.ts';
import { readMissingResources } from '../repository/missingResources.ts';
import { scopeArrivals } from '../scopeArrivals.ts';
import type { LocalHostAuthority } from '../localHostAuthority.ts';

/** Within a pass, how many milliseconds Google's answer about the library file stands before it is asked again (as on the PC). */
export const VERIFY_INTERVAL = 10_000;

/** The privileged repository remains host-private. Product views receive only the sync surface. */
export function createProviderReplication(authority: LocalHostAuthority, lease: HostLease, proof: ActiveLibraryProof,
  transfer: EditTransferPort, io: { signal(): AbortSignal; cancel(): void; renew(): void }, inspection?: ResourceInspectionPort, readMissing = readMissingResources) {
  // One look at the library file (its identity, its folder, our right to write) takes about eight requests. Around every
  // single file that is most of the traffic and nearly all of the time, so within a pass the last answer stands for a while.
  // What is known on this device (the login, the lease, an invalidation, a stop) is still checked at every step.
  let steady: { assertCurrent(): void; asked: number; asking?: Promise<void> } | undefined, lastAsked = -Infinity;
  const ask = async (pass = steady) => {
    const asked = Date.now(); await authority.refreshProvider(proof, io.signal());
    lastAsked = asked; if (pass) pass.asked = asked;
  };
  const fresh = async () => {
    const pass = steady;
    if (pass) {
      if (io.signal().aborted) throw new DOMException('Cancelled', 'AbortError');
      pass.assertCurrent();
      const age = Date.now() - pass.asked; // Counted from the question. A clock set back asks again.
      if (age >= 0 && age < VERIFY_INTERVAL) return;
      // Several files are under way at once: one question does for all of them.
      await (pass.asking ??= ask(pass).finally(() => { pass.asking = undefined; })); return;
    }
    await ask(pass);
  };
  const remote = async <T>(action: () => Promise<T>): Promise<T> => { await fresh(); const value = await action(); await fresh(); return value; };
  const guarded: EditTransferPort = {
    // Listing and reading can take long, and all that a pass stores and sends follows from it: always asked once after it.
    pull: async options => { await fresh(); const value = await transfer.pull(options); await ask(); return value; },
    upload: record => remote(() => transfer.upload(record)),
    uploadResource: resource => remote(() => transfer.uploadResource(resource)), downloadResource: metadata => remote(() => transfer.downloadResource(metadata)),
    ...(transfer.holdsResource ? { holdsResource: (id: string) => transfer.holdsResource!(id) } : {}),
    ...(transfer.acknowledgePull ? { acknowledgePull: (batches: string[], receipts: string[], resources: string[]) => transfer.acknowledgePull!(batches, receipts, resources) } : {}),
  };
  const repository = createPlannedRepositoryDraft(proof.scope, {
    createEvidence: (operation, fixed) => createPlanEvidence(fingerprintPlanInput(operation, fixed)),
    run: async (_operation, evidence, action) => {
      const host = authority.captureProviderReplication(lease, proof, io.signal());
      return authority.withOperationDatabase(host, () => action(new IndexedDbPlan(authority, host, proof.scope, evidence.bind(host))));
    },
  }, inspection);
  // The files themselves come beside the passes, not in them: a pass stays short, so that what is written meanwhile is sent.
  const arrivals = scopeArrivals(authority, proof.scope);
  let asking: Promise<void> | undefined;
  const freshFile = async () => {
    authority.captureProviderReplication(lease, proof, io.signal()); // This device's side: the login, the lease, a stop.
    const age = Date.now() - lastAsked; if (age >= 0 && age < VERIFY_INTERVAL) return;
    await (asking ??= ask(undefined).finally(() => { asking = undefined; }));
  };
  const receive = async (metadata: ResourceMetadata) => {
    await freshFile(); const resource = await transfer.downloadResource(metadata); await freshFile();
    if (canonicalJson(resource.metadata) !== canonicalJson(metadata)) throw new Error('resource-descriptor-changed');
    await repository.storeResource({ id: metadata.id, sha256: metadata.sha256, mediaType: metadata.mediaType, bytes: resource.bytes, expected: metadata });
  };
  let receiving: Promise<void> | undefined;
  const receiver = { start: () => { if (autoEnabled && !arrivals.busy && !io.signal().aborted) receiving = arrivals.run(receive, io.signal()); } };
  const replication = new EditReplication(repository, guarded, authority.admittedPeerId(proof), {
    look: async () => arrivals.setMissing(await readMissing(authority, authority.captureProviderReplication(lease, proof, io.signal()), proof.scope)),
    open: () => { if (autoEnabled) { arrivals.attach(receiver); receiver.start(); } },
  });
  replication.suspend();
  let timer: ReturnType<typeof setTimeout> | undefined, flight: Promise<void> | undefined, stopEpoch = 0, autoEnabled = false;
  let delay = 5000;
  const pass = (resume: boolean, automatic = false): Promise<void> => {
    if (!automatic) delay = 5000;
    if (flight) return flight;
    if (!resume && replication.getSnapshot().suspended) return Promise.resolve();
    clearTimeout(timer); timer = undefined;
    const requestedEpoch = stopEpoch, signal = io.signal();
    if (resume) replication.setStarting(true);
    const current = (async () => {
      const asked = Date.now(), selected = await authority.beginProviderSync(proof, signal);
      try {
        selected.assertCurrent(); steady = { assertCurrent: () => selected.assertCurrent(), asked }; lastAsked = asked;
        if (resume) await replication.resume(); else await replication.flush();
        if (!signal.aborted) { await fresh(); selected.assertCurrent(); }
      } finally { steady = undefined; selected.release(); }
    })().finally(() => {
      if (flight !== current) return;
      flight = undefined; replication.setStarting(false);
      if (autoEnabled && requestedEpoch === stopEpoch && !replication.getSnapshot().suspended) {
        if (replication.getSnapshot().error) delay = 5000;
        else if (automatic) delay = Math.min(delay * 2, 30000);
        const next = setTimeout(() => {
          if (timer !== next) return;
          timer = undefined;
          if (autoEnabled && requestedEpoch === stopEpoch) void pass(false, true).catch(() => undefined);
        }, delay);
        timer = next;
      }
    });
    flight = current; return current;
  };
  let reading: Promise<string[]> | undefined;
  const exchangeReading = (device: string, payload: string | null) => {
    if (!autoEnabled || !transfer.exchangeReading || reading) return Promise.reject(new Error('reading-unavailable'));
    const signal = io.signal(), exchange = transfer.exchangeReading;
    reading = (async () => {
      await flight; signal.throwIfAborted();
      await freshFile(); signal.throwIfAborted();
      const result = await exchange(device, payload);
      signal.throwIfAborted(); authority.captureProviderReplication(lease, proof, signal);
      return result;
    })().finally(() => { reading = undefined; });
    return reading;
  };
  const flush = () => pass(false);
  const suspend = () => { autoEnabled = false; stopEpoch++; clearTimeout(timer); timer = undefined; replication.suspend(); io.cancel(); arrivals.detach(receiver); };
  return Object.freeze({ scope: replication.scope, getSnapshot: replication.getSnapshot, subscribe: replication.subscribe,
    flush, suspend, exchangeReading,
    suspendAndWait: async () => { suspend(); await flight?.catch(() => undefined); await replication.suspendAndWait(); await receiving; await reading?.catch(() => undefined); },
    resume: async () => {
      const requestedEpoch = stopEpoch;
      await flight?.catch(() => undefined);
      if (requestedEpoch !== stopEpoch) return;
      io.renew();
      autoEnabled = true;
      await pass(true);
    },
  });
}
