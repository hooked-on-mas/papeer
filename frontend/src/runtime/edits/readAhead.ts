/**
 * How many downloads may be under way at once, and the most bytes they may hold together (one item may exceed it alone).
 * The weight counts a resource once, but a downloaded one is held about 2-3 times over (Blob, its arrayBuffer copy, the
 * IndexedDB write), so the budget stays low to keep iPad Safari within its memory limit.
 */
export const READ_AHEAD_COUNT = 3;
export const READ_AHEAD_BYTES = 32 * 1024 * 1024;

/**
 * Starts the loads a few items ahead of the one being consumed, so a slow link is waited on once rather than once per
 * item, and hands the results to `consume` strictly in input order. Nothing starts while the byte budget is used up.
 * A failed load surfaces when its turn comes; loads already started after it are awaited (not abandoned) before it is rethrown.
 */
export async function consumeInOrder<T, R>(items: readonly T[], load: (item: T, index: number) => Promise<R>,
  consume: (item: T, result: R, index: number) => Promise<void> | void,
  { ahead = READ_AHEAD_COUNT, budget = READ_AHEAD_BYTES, weight = () => 0 }: { ahead?: number; budget?: number; weight?: (item: T) => number } = {}): Promise<void> {
  const started = new Map<number, { result: Promise<R>; weight: number }>();
  let next = 0, held = 0;
  const fill = () => {
    while (next < items.length && started.size < ahead && (started.size === 0 || held + weight(items[next]) <= budget)) {
      const index = next++, size = weight(items[index]);
      const result = load(items[index], index);
      result.catch(() => undefined); // The failure is raised where this item is consumed.
      started.set(index, { result, weight: size }); held += size;
    }
  };
  try {
    fill();
    for (let index = 0; index < items.length; index++) {
      const entry = started.get(index);
      if (!entry) throw new Error('read-ahead-order');
      const result = await entry.result;
      await consume(items[index], result, index);
      started.delete(index); held -= entry.weight;
      fill();
    }
  } finally {
    // On failure, nothing new starts, and the caller's pass does not end while the loads already started are still running.
    await Promise.allSettled([...started.values()].map(entry => entry.result));
  }
}
