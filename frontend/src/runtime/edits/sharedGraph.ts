import { EditGraph, type GraphCheckpoint } from './editGraph.ts';

type Kept = { root: string; batches: Map<string, string>; graph: EditGraph };
const kept = new WeakMap<object, Kept>();

/**
 * The graph of a library as just read. Its list, the paper being opened and the history all need it, and a library that has grown
 * by one change is otherwise put together from its beginning each time. What was read last from the same repository is used again as
 * far as it is the same, part by part; only what is new is added to it. Nobody may call receive() on the result.
 */
export function sharedGraph(repository: object, checkpoint: GraphCheckpoint): EditGraph {
  const known = kept.get(repository);
  const root = JSON.stringify([checkpoint.version, checkpoint.libraryId, checkpoint.root]);
  const batches = new Map(checkpoint.batches.map(batch => [batch.id, JSON.stringify(batch)]));
  let graph: EditGraph | undefined;
  if (known?.root === root && batches.size === checkpoint.batches.length && [...known.batches].every(([id, text]) => batches.get(id) === text)) {
    if (known.batches.size === batches.size) return known.graph;
    graph = known.graph.extended(checkpoint.batches.filter(batch => !known.batches.has(batch.id)));
  }
  graph ??= new EditGraph(checkpoint);
  if (batches.size === checkpoint.batches.length) kept.set(repository, { root, batches, graph });
  return graph;
}
