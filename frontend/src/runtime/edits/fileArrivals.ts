import type { ResourceMetadata } from './contracts.ts';
import { READ_AHEAD_BYTES, READ_AHEAD_COUNT } from './readAhead.ts';

export type ArrivalsState = Readonly<{
  /** Known of, but its bytes are not on this device yet. By resource id. */
  missing: ReadonlyMap<string, ResourceMetadata>;
  /** Being received now. */
  active: ReadonlySet<string>;
  /** How many of the missing were chosen to come first. */
  chosen: number;
  /** There is somewhere to receive them from. */
  online: boolean;
  /** Only what is opened or asked for is received; the rest waits until then. */
  paused: boolean;
  /** This device had no room for one. Nothing but what is opened is received until the reader says to go on. */
  full: boolean;
}>;
export interface ArrivalsPreference { read(): boolean; write(paused: boolean): void }
/** The file is known of, but its bytes are not on this device. */
export const isResourceBytesMissing = (error: unknown) => error instanceof Error && error.message === 'resource-bytes-missing';
/** The browser refused to store more. */
export const isStorageFull = (error: unknown) => error instanceof Error && error.name === 'QuotaExceededError';
/** Files asked for by an open screen that may be received at once, besides what was already on its way. */
const WANTED_AT_ONCE = 2;
/** After this many failures in a row the trouble is the connection, not the file: all but what is opened rests a while. */
const REST_AFTER = 3;
/** Milliseconds until the next try, longer each time. */
const backOff = (times: number) => Math.min(300_000, 10_000 * 2 ** times);

/**
 * The files a synced library names but this device does not hold yet, and the order in which they come. A list and its
 * notes need none of them, so they arrive after it, and what the reader opens goes first. One per scope: it outlives a
 * login, while whoever receives (`attach`, `run`) belongs to one.
 */
export class FileArrivals {
  private state: ArrivalsState;
  private readonly listeners = new Set<() => void>();
  private readonly preference?: ArrivalsPreference;
  private readonly waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>();
  private readonly retry = new Map<string, { failures: number; at: number }>();
  private failures = 0;
  private rest = { times: 0, until: 0 };
  private preferred: readonly string[] = [];
  private order: readonly string[] = [];
  private receiver?: { start(): void };
  private refill?: () => void;
  constructor(preference?: ArrivalsPreference) {
    this.preference = preference;
    let paused = false; try { paused = preference?.read() === true; } catch { /* The usual way: everything is received. */ }
    this.state = { missing: new Map(), active: new Set(), chosen: 0, online: false, paused, full: false };
  }
  getSnapshot = () => this.state;
  /** A `run` is under way and takes up whatever comes in. */
  get busy() { return !!this.refill; }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(fields: Partial<ArrivalsState>) { this.state = { ...this.state, ...fields }; this.listeners.forEach(listener => listener()); }
  private kick() { if (this.refill) this.refill(); else this.receiver?.start(); }
  private settle(id: string, error?: Error) {
    const waiting = this.waiting.get(id); this.waiting.delete(id);
    waiting?.forEach(entry => { if (error) entry.reject(error); else entry.resolve(); });
  }

  private changed(missing: ArrivalsState['missing']) {
    this.preferred = this.preferred.filter(id => missing.has(id)); this.update({ missing, chosen: this.preferred.length });
  }

  /** What storage says is still missing. */
  setMissing(list: readonly ResourceMetadata[]) {
    const missing = new Map(list.map(metadata => [metadata.id, metadata]));
    if (missing.size || this.state.missing.size) this.changed(missing);
    for (const id of [...this.waiting.keys()]) if (!missing.has(id)) this.settle(id);
  }
  /** Bytes are held by content, so one file can complete several. */
  arrived(sha256: string) {
    const here = [...this.state.missing.values()].filter(metadata => metadata.sha256 === sha256).map(metadata => metadata.id);
    if (!here.length) return;
    const missing = new Map(this.state.missing); for (const id of here) { missing.delete(id); this.retry.delete(id); }
    this.changed(missing); here.forEach(id => this.settle(id));
  }
  /** Resolves once the file is here. Without a connection it fails at once; ask again when `online` says so. */
  want(id: string): Promise<void> {
    if (!this.state.online) return Promise.reject(new Error('file-not-here'));
    if (!this.state.missing.has(id)) return Promise.resolve();
    const result = new Promise<void>((resolve, reject) => {
      const entries = this.waiting.get(id) ?? []; this.waiting.delete(id); // Asked for last, received first.
      this.waiting.set(id, [...entries, { resolve, reject }]);
    });
    this.retry.delete(id); this.kick(); return result;
  }
  /** Chosen by the reader to come before the rest, also while the rest is held back. */
  prefer(ids: readonly string[]) {
    const chosen = ids.filter(id => this.state.missing.has(id)); if (!chosen.length) return;
    this.preferred = [...new Set([...chosen, ...this.preferred])]; this.changed(this.state.missing); this.goOn();
  }
  /** The reader says to go on: whatever failed, or found no room, is tried again now. */
  goOn() { this.retry.clear(); this.rested(); if (this.state.full) this.update({ full: false }); this.kick(); }
  private rested() { this.failures = 0; this.rest = { times: 0, until: 0 }; }
  /** The order of the rest. Anything not named comes last. */
  setOrder(ids: readonly string[]) { this.order = ids; }
  setPaused(paused: boolean) {
    if (paused === this.state.paused) return;
    try { this.preference?.write(paused); } catch { /* It holds for this visit. */ }
    this.update({ paused }); if (!paused) this.kick();
  }

  /** A login offers to receive: `start` is called whenever there is something to do and no `run` is under way. */
  attach(receiver: { start(): void }) { this.receiver = receiver; if (!this.state.online) { this.rested(); this.update({ online: true }); } }
  detach(receiver: { start(): void }) {
    if (this.receiver !== receiver) return;
    this.receiver = undefined; this.update({ online: false });
    for (const id of [...this.waiting.keys()]) this.settle(id, new Error('file-not-here'));
  }

  /** What the reader has open comes first, then what they chose, then pictures in notes (small), then the given order. */
  private *candidates(): Generator<{ metadata: ResourceMetadata; wanted: boolean }> {
    const { missing, paused } = this.state, now = Date.now();
    const ready = (id: string) => { const metadata = missing.get(id); return metadata && (this.retry.get(id)?.at ?? 0) <= now ? metadata : undefined; };
    for (const id of [...this.waiting.keys()].reverse()) { const metadata = missing.get(id); if (metadata) yield { metadata, wanted: true }; }
    if (this.state.full || now < this.rest.until) return;
    for (const id of this.preferred) { const metadata = ready(id); if (metadata) yield { metadata, wanted: false }; }
    if (paused) return;
    for (const { id, mediaType } of missing.values()) if (mediaType.startsWith('image/')) { const metadata = ready(id); if (metadata) yield { metadata, wanted: false }; }
    for (const id of this.order) { const metadata = ready(id); if (metadata) yield { metadata, wanted: false }; }
    for (const { id } of [...missing.values()].sort((a, b) => a.byteLength - b.byteLength)) { const metadata = ready(id); if (metadata) yield { metadata, wanted: false }; }
  }

  /** Receives until nothing is left to do, a few at a time. One file that cannot be had does not hold up the others. */
  run(receive: (metadata: ResourceMetadata) => Promise<void>, signal: AbortSignal): Promise<void> {
    if (this.refill) return Promise.resolve();
    const active = new Map<string, ResourceMetadata>();
    return new Promise(resolve => {
      const next = () => {
        const busy = [...active.values()];
        for (const { metadata, wanted } of this.candidates()) {
          if (busy.some(entry => entry.sha256 === metadata.sha256)) continue;
          const asked = busy.filter(entry => this.waiting.has(entry.id)).length;
          if (wanted) return asked < WANTED_AT_ONCE ? metadata : undefined;
          // While an open screen waits, the line is left to it.
          if (asked) return undefined;
          const held = busy.reduce((sum, entry) => sum + entry.byteLength, 0);
          return !busy.length || busy.length < READ_AHEAD_COUNT && held + metadata.byteLength <= READ_AHEAD_BYTES ? metadata : undefined;
        }
        return undefined;
      };
      const fill = () => {
        let started = false;
        while (!signal.aborted) {
          const metadata = next(); if (!metadata) break;
          const { id } = metadata; active.set(id, metadata); started = true;
          void Promise.resolve().then(() => receive(metadata)).then(() => { this.rested(); active.delete(id); this.arrived(metadata.sha256); },
            (error: unknown) => {
              active.delete(id); if (signal.aborted) return;
              if (isStorageFull(error)) this.update({ full: true });
              else {
                const now = Date.now(), past = this.retry.get(id)?.failures ?? 0;
                this.retry.set(id, { failures: past + 1, at: now + backOff(past) });
                if (++this.failures >= REST_AFTER && now >= this.rest.until) this.rest = { times: this.rest.times + 1, until: now + backOff(this.rest.times) };
              }
              this.settle(id, error instanceof Error ? error : new Error(String(error)));
            }).then(() => { this.update({ active: new Set(active.keys()) }); fill(); });
        }
        if (started) this.update({ active: new Set(active.keys()) });
        if (!active.size && this.refill === fill) {
          this.refill = undefined; resolve();
          if (signal.aborted) this.receiver?.start(); // A newer login may have found this one still winding down.
        }
      };
      this.refill = fill; fill();
    });
  }
}
