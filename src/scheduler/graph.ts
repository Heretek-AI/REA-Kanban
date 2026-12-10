/**
 * Tarjan SCC + bottom-up wave metadata (spec §5.2/§7 M4, D8).
 *
 * This is Gemini's verified `computeBottomUpWaves` (carried from the
 * original draft §5.3 into the spec as the M4 starting point): internal
 * nodes only (external/thunk excluded BEFORE edges are considered),
 * deterministic sorted traversal, SCC ids renumbered by each component's
 * sorted first member, and wave = 1 + max callee-SCC wave (0 for leaves).
 * Waves are filter/display metadata only (D8) — scheduling is per-card.
 *
 * Implementation note: the traversal is iterative (explicit frames)
 * instead of recursive so magpie-scale graphs (38k+ logicals, possibly
 * deep call chains) cannot overflow the JS call stack. Outputs are
 * identical to the recursive form: the SCC partition is unique, ids are
 * renumbered by sorted first member after collection, waves derive from
 * the condensation DAG, and `sccMembers` are sorted.
 *
 * Node keys are normalized with `toLowerCase()` exactly as in the
 * verified implementation (addresses are canonical lowercase per §6.2).
 * Callers passing non-address ids (the scheduler maps logical ids
 * through synthetic keys) must account for that normalization.
 */

/** One graph node. `address` is the node key (canonical lowercase `0x…`). */
export interface GraphFunction {
  address: string;
  isExternal?: boolean;
  isThunk?: boolean;
}

/** One directed caller→callee edge (node keys as in {@link GraphFunction}). */
export interface GraphEdge {
  caller: string;
  callee: string;
}

/** Tarjan/wave metadata for one internal node. */
export interface WaveInfo {
  sccId: number;
  wave: number;
  isCycle: boolean;
  sccMembers: string[];
}

/**
 * Compute SCC ids, bottom-up waves, cycle flags, and SCC membership for
 * every internal node. External/thunk functions never appear in the
 * result and never contribute edges. Pure and deterministic: identical
 * inputs always yield identical output (all orderings sorted).
 */
export function computeBottomUpWaves(
  functions: GraphFunction[],
  edges: GraphEdge[],
): Record<string, WaveInfo> {
  const internalNodes = [
    ...new Set(
      functions.filter((f) => !f.isExternal && !f.isThunk).map((f) => f.address.toLowerCase()),
    ),
  ].sort();
  const internalSet = new Set(internalNodes);

  const adj = new Map<string, string[]>();
  for (const addr of internalNodes) adj.set(addr, []);
  for (const { caller, callee } of edges) {
    const u = caller.toLowerCase();
    const v = callee.toLowerCase();
    if (internalSet.has(u) && internalSet.has(v)) {
      adj.get(u)?.push(v);
    }
  }
  for (const list of adj.values()) list.sort();

  // Iterative Tarjan: explicit {node, nextNeighbor} frames reproduce the
  // recursive strongConnect lowlink propagation exactly.
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  interface Frame {
    v: string;
    next: number;
  }

  function strongConnect(root: string): void {
    indices.set(root, index);
    lowlink.set(root, index);
    index++;
    stack.push(root);
    onStack.add(root);
    const frames: Frame[] = [{ v: root, next: 0 }];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame === undefined) break;
      const v = frame.v;
      const neighbors = adj.get(v) ?? [];
      if (frame.next < neighbors.length) {
        const w = neighbors[frame.next] ?? v;
        frame.next++;
        if (!indices.has(w)) {
          indices.set(w, index);
          lowlink.set(w, index);
          index++;
          stack.push(w);
          onStack.add(w);
          frames.push({ v: w, next: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
        }
      } else {
        frames.pop();
        const parent = frames[frames.length - 1];
        if (parent !== undefined) {
          lowlink.set(parent.v, Math.min(lowlink.get(parent.v) ?? 0, lowlink.get(v) ?? 0));
        }
        if (lowlink.get(v) === indices.get(v)) {
          const comp: string[] = [];
          for (;;) {
            const w = stack.pop();
            if (w === undefined) break;
            onStack.delete(w);
            comp.push(w);
            if (w === v) break;
          }
          comp.sort();
          sccs.push(comp);
        }
      }
    }
  }

  for (const v of internalNodes) {
    if (!indices.has(v)) strongConnect(v);
  }

  sccs.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));

  const nodeToScc = new Map<string, number>();
  sccs.forEach((comp, sccId) => {
    for (const addr of comp) nodeToScc.set(addr, sccId);
  });

  const sccCallees = new Map<number, Set<number>>();
  for (let i = 0; i < sccs.length; i++) sccCallees.set(i, new Set());
  for (const u of internalNodes) {
    const su = nodeToScc.get(u);
    if (su === undefined) continue;
    for (const v of adj.get(u) ?? []) {
      const sv = nodeToScc.get(v);
      if (sv !== undefined && su !== sv) sccCallees.get(su)?.add(sv);
    }
  }

  // Memoized wave computation, iterative (same recurrence as the
  // recursive form: 0 with no callee SCCs, else 1 + max callee wave).
  // PR1 #16: each frame carries a NEIGHBOR CURSOR — the previous form
  // rescanned settled callees from the head on every revisit (O(n²) on
  // wide condensation DAGs). The cursor advances monotonically per
  // frame; wave outputs are identical.
  const sccWave = new Map<number, number>();
  interface WaveFrame {
    scc: number;
    callees: number[];
    next: number;
    max: number;
  }
  function getWave(root: number): number {
    if (sccWave.has(root)) return sccWave.get(root) ?? 0;
    const frames: WaveFrame[] = [
      { scc: root, callees: [...(sccCallees.get(root) ?? [])], next: 0, max: 0 },
    ];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame === undefined) break;
      if (sccWave.has(frame.scc)) {
        frames.pop();
        continue;
      }
      if (frame.next < frame.callees.length) {
        const c = frame.callees[frame.next] ?? frame.scc;
        frame.next++;
        const cw = sccWave.get(c);
        if (cw === undefined) {
          frames.push({
            scc: c,
            callees: [...(sccCallees.get(c) ?? [])],
            next: 0,
            max: 0,
          });
        } else {
          frame.max = Math.max(frame.max, cw + 1);
        }
        continue;
      }
      sccWave.set(frame.scc, frame.callees.length === 0 ? 0 : frame.max);
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent !== undefined) {
        parent.max = Math.max(parent.max, (sccWave.get(frame.scc) ?? 0) + 1);
      }
    }
    return sccWave.get(root) ?? 0;
  }

  const result: Record<string, WaveInfo> = {};
  for (const addr of internalNodes) {
    const sccId = nodeToScc.get(addr) ?? -1;
    const comp = sccs[sccId] ?? [];
    result[addr] = {
      sccId,
      wave: getWave(sccId),
      isCycle: comp.length > 1 || (adj.get(addr)?.includes(addr) ?? false),
      sccMembers: comp,
    };
  }
  return result;
}
