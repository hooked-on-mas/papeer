/** Something that took a while to open. */
export interface Opened {
  readonly byteLength: number;
  /** It turned out to be unusable, so it is not worth keeping. */ readonly broken: boolean;
  /** Nobody uses it for now: let go of what is quickly made again. */ rest(): void;
  close(): void;
}
/** `value` is there at once for what was open already. What is released as `spare` was only opened ahead: it is the first to be closed. */
export type Lease<V> = { readonly value: V | null; readonly opened: Promise<V>; release(spare?: boolean): void };
type Entry<V> = { owner: object; key: string; opened: Promise<V>; value: V | null; users: number; resting: boolean; forgotten: boolean };

/**
 * What is open, and the last few things that were, so that going back to one does not open it anew. They are kept only
 * for an owner (a library) that is itself in use, and only within the limits.
 */
export class KeptOpen<V extends Opened> {
  private entries: Entry<V>[] = [];
  private readonly owners = new Map<object, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly limits: { count: number; bytes: number; settleMs: number };

  constructor(limits: { count: number; bytes: number; /** What is taken up again within this time was never let go. */ settleMs: number }) { this.limits = limits; }

  /** Things of `owner` may stay open unused until the returned function is called. */
  keepFor(owner: object): () => void {
    this.owners.set(owner, (this.owners.get(owner) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return; held = false;
      const left = this.owners.get(owner)! - 1;
      if (left) this.owners.set(owner, left); else this.owners.delete(owner);
      this.settleSoon();
    };
  }

  take(owner: object, key: string, open: () => Promise<V>): Lease<V> {
    const entry = this.find(owner, key) ?? this.add(owner, key, open());
    entry.users++; entry.resting = false;
    let held = true;
    return { value: entry.value, opened: entry.opened, release: spare => {
      if (!held) return; held = false;
      if (--entry.users || !this.entries.includes(entry)) return;
      const others = this.entries.filter(value => value !== entry);
      this.entries = spare ? [entry, ...others] : [...others, entry];
      this.settleSoon();
    } };
  }

  /** The next one to ask gets it opened anew. */
  forget(owner: object, key: string): void {
    const entry = this.find(owner, key); if (entry) { entry.forgotten = true; this.settleSoon(); }
  }

  private find(owner: object, key: string) { return this.entries.find(entry => entry.owner === owner && entry.key === key && !entry.forgotten); }
  private add(owner: object, key: string, opened: Promise<V>) {
    const entry: Entry<V> = { owner, key, opened, value: null, users: 0, resting: false, forgotten: false };
    this.entries.push(entry);
    opened.then(value => { entry.value = value; if (!entry.users) this.settleSoon(); },
      () => { this.entries = this.entries.filter(value => value !== entry); });
    return entry;
  }

  private settleSoon() { clearTimeout(this.timer); this.timer = setTimeout(() => this.settle(), this.limits.settleMs); }
  /** Of what nobody uses, the latest stay within the limits; the rest is closed. */
  private settle() {
    let count = 0, bytes = 0;
    for (const entry of [...this.entries].reverse()) {
      const { value } = entry; if (entry.users || !value) continue;
      if (!entry.forgotten && !value.broken && this.owners.has(entry.owner) && count < this.limits.count && bytes + value.byteLength <= this.limits.bytes) {
        count++; bytes += value.byteLength;
        if (!entry.resting) { entry.resting = true; value.rest(); }
      } else { this.entries = this.entries.filter(other => other !== entry); value.close(); }
    }
  }
}
