import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import {
  countCardsInProgress,
  getCard,
  insertCard,
  listAllCallEdges,
  listCardsByProject,
  listInstancesByProject,
  listLogicalsByProject,
  listPrepassApprovedLogicalIds,
  type SchedulerCardRow,
  updateCardStatus,
  updateCardStatusResetInfra,
  updateCardStatusWithNote,
  updateLogicalWaveMetadata,
} from "../db/queries";
import { computeBottomUpWaves, type GraphEdge, type GraphFunction } from "./graph";

/**
 * Per-card state machine + seeding/unlock/cascade (spec §4 D8/D9/D10/D13,
 * §6.2 legal transitions, §7 M4).
 *
 * Scheduling model (locked decisions):
 * - D8: per-card unlock — a card becomes `ready` when its direct callees
 *   OUTSIDE its SCC are `approved` for the same stage. No wave barriers.
 * - D9: Stage 2 additionally requires its own Stage 1 `approved`; SCC
 *   cycles unlock AS A UNIT once outside-SCC callees are approved.
 * - D10: max-concurrency guard + infra-retry lifecycle (`parked→ready`
 *   clears `infra_retry_count`).
 * - D13: approved callers of a renamed callee cascade to `stale`.
 * - D22: prepass auto-resolved logicals (no cards) count as approved for
 *   unlock math; there is exactly ONE definition of that
 *   ({@link listPrepassApprovedLogicalIds}).
 *
 * Wave/SCC metadata is computed over the LOGICAL graph by
 * {@link computeBottomUpWaves} via synthetic node keys (`n:<n>` /
 * `e:<n>` + per-instance `i:<n>`) — the pure graph function lowercases
 * keys, so logical/instance ids (which may carry case, e.g.
 * `lf:Foo.Bar`) are never fed in raw. The instance-level graph includes
 * every internal instance (external/thunk excluded) so cross-binary
 * merged logicals keep their per-binary edges for unlock math;
 * fan-in counts DISTINCT logical callers.
 *
 * All multi-row writes run inside `immediateTransaction` (the M2
 * `BEGIN IMMEDIATE` wrapper). When the caller already holds a
 * transaction (the importer wraps `seedCards`), the work joins that
 * transaction instead of nesting — `db.inTransaction` decides.
 */

// ---------------------------------------------------------------------------
// Legal transitions (spec §6.2)
// ---------------------------------------------------------------------------

/** All card statuses of the §6.2 schema. */
export const CARD_STATUSES = [
  "blocked",
  "ready",
  "in_progress",
  "gate_failed",
  "in_review",
  "approved",
  "stale",
  "parked",
] as const;

export type CardStatus = (typeof CARD_STATUSES)[number];
export type CardStage = 1 | 2;

/** from-status → legal to-statuses (§6.2 verbatim). */
export const LEGAL_TRANSITIONS: Readonly<Record<CardStatus, readonly CardStatus[]>> = {
  blocked: ["ready"],
  ready: ["in_progress"],
  in_progress: ["gate_failed", "ready", "parked", "in_review"],
  gate_failed: ["in_progress"],
  in_review: ["approved", "ready"],
  approved: ["stale"],
  stale: ["ready"],
  parked: ["ready"],
} as const;

/** Whether `from → to` is a legal card transition (§6.2). */
export function isLegalTransition(from: CardStatus, to: CardStatus): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

/** Options for {@link transitionCard}. */
export interface TransitionOptions {
  /** Required for `in_review→ready` (reject note, §6.2/D14). */
  reviewerNote?: string;
  /** `updated_at` override (tests); defaults to the current ISO time. */
  now?: string;
}

/**
 * Transition one card, enforcing the §6.2 legal map. Throws
 * `Error("Illegal card transition: <from> -> <to>")` on illegal moves,
 * when the card does not exist, or when a reject lacks its note.
 * `parked→ready` clears `infra_retry_count` (§6.2 human reset);
 * `in_review→ready` persists the reviewer note (D14).
 */
export function transitionCard(
  reaDb: ReaDb,
  cardId: string,
  to: CardStatus,
  opts: TransitionOptions = {},
): SchedulerCardRow {
  return withTx(reaDb, () => {
    const card = getCard(reaDb, cardId);
    if (card === null) {
      throw new Error(`Cannot transition unknown card: ${cardId}`);
    }
    const from = card.status as CardStatus;
    if (!isLegalTransition(from, to)) {
      throw new Error(`Illegal card transition: ${from} -> ${to}`);
    }
    const now = opts.now ?? new Date().toISOString();
    if (from === "in_review" && to === "ready") {
      const note = opts.reviewerNote;
      if (note === undefined || note.length === 0) {
        throw new Error("Illegal card transition: in_review -> ready requires a reviewer note");
      }
      updateCardStatusWithNote(reaDb, cardId, to, note, now);
    } else if (from === "parked" && to === "ready") {
      updateCardStatusResetInfra(reaDb, cardId, to, now);
    } else {
      updateCardStatus(reaDb, cardId, to, now);
    }
    const after = getCard(reaDb, cardId);
    if (after === null) {
      throw new Error(`Card vanished during transition: ${cardId}`);
    }
    return {
      id: after.id,
      project_id: after.project_id,
      logical_function_id: after.logical_function_id,
      stage: after.stage,
      status: after.status,
      infra_retry_count: after.infra_retry_count,
    };
  });
}

// ---------------------------------------------------------------------------
// Concurrency guard (D10)
// ---------------------------------------------------------------------------

/** Number of `in_progress` cards in a project. */
export function countInProgress(reaDb: ReaDb, projectId: string): number {
  return countCardsInProgress(reaDb, projectId);
}

/** True when another session may start: `in_progress < maxConcurrency`. */
export function canStart(reaDb: ReaDb, projectId: string, maxConcurrency: number): boolean {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0) {
    throw new Error(`canStart: maxConcurrency must be a positive integer, got ${maxConcurrency}`);
  }
  return countInProgress(reaDb, projectId) < maxConcurrency;
}

// ---------------------------------------------------------------------------
// Internal graph load (single pass; status changes never alter topology)
// ---------------------------------------------------------------------------

interface LoadedGraph {
  /** Logical id → canonical key (sorted-lookup order preserved). */
  logicalKeyOf: Map<string, string>;
  /** own logical ids (cards are seeded for these only, D6/D22). */
  ownIds: string[];
  /** D22 auto-resolved logical ids (count as approved, own no cards). */
  prepassIds: Set<string>;
  /** nodeKey(logical) → WaveInfo over the logical graph. */
  waves: Map<string, { sccId: number; wave: number; isCycle: boolean }>;
  /** logicalKey → {sccId, wave, isCycle} (same metadata, keyed directly). */
  waveByLogicalId: Map<string, { sccId: number; wave: number; isCycle: boolean }>;
  /**
   * logicalKey → internal logical callees OUTSIDE its own SCC
   * (self-loops/multi-instance edges collapsed; sorted, deduped).
   */
  outsideCallees: Map<string, string[]>;
  /** logicalKey → distinct internal logical callers (fan-in, D2). */
  fanIn: Map<string, number>;
  /** logicalKey → sorted SCC peer logical keys (includes self). */
  sccPeersByLogicalId: Map<string, string[]>;
  /** logicalKey → set of logical keys in its SCC (for unit-unlock). */
  sccKeySetByLogicalId: Map<string, Set<string>>;
}

function withTx<T>(reaDb: ReaDb, fn: () => T): T {
  // Join an ambient transaction (importer wraps seedCards atomically);
  // otherwise take the immediate write lock (spec §8.11).
  return reaDb.db.inTransaction ? fn() : reaDb.immediateTransaction(fn);
}

function loadGraph(reaDb: ReaDb, projectId: string): LoadedGraph {
  const logicals = listLogicalsByProject(reaDb, projectId);
  const logicalKeyOf = new Map<string, string>();
  for (const l of logicals) logicalKeyOf.set(l.id, l.canonical_key);

  const instances = listInstancesByProject(reaDb, projectId);
  // Instance node set: (binary_id, address) → logical id. External/thunk
  // instances are EXCLUDED from caller/callee nodes entirely (spec §8.12).
  const internalByInstance = new Map<string, string>();
  const logicalOfInternalInstance = new Map<string, string>();
  for (const inst of instances) {
    const key = `${inst.binary_id}|${inst.address}`;
    if (inst.is_external === 0 && inst.is_thunk === 0) {
      internalByInstance.set(key, inst.logical_function_id);
      logicalOfInternalInstance.set(key, inst.logical_function_id);
    }
  }

  const edges = listAllCallEdges(reaDb);
  // Logical caller→callee pairs (set-collapsed, sorted for determinism).
  const pairSet = new Set<string>();
  for (const e of edges) {
    const caller = internalByInstance.get(`${e.binary_id}|${e.caller_address}`);
    const callee = internalByInstance.get(`${e.binary_id}|${e.callee_address}`);
    if (caller === undefined || callee === undefined) continue;
    // Self-loops and intra-logical edges (cross-binary instances of the
    // same logical) carry no scheduling information.
    if (caller === callee) continue;
    const ck = logicalKeyOf.get(caller);
    const ek = logicalKeyOf.get(callee);
    if (ck === undefined || ek === undefined) continue;
    pairSet.add(`${ck}\0${ek}`);
  }
  const pairs: Array<{ callerKey: string; calleeKey: string }> = [...pairSet]
    .map((s) => {
      const [callerKey, calleeKey] = s.split("\0") as [string, string];
      return { callerKey, calleeKey };
    })
    .sort((a, b) =>
      a.callerKey === b.callerKey
        ? a.calleeKey.localeCompare(b.calleeKey)
        : a.callerKey.localeCompare(b.callerKey),
    );

  // Logical-level graph → wave metadata + SCC membership.
  const keyList = [...logicalKeyOf.values()].sort();
  const nodeKeyOf = new Map<string, string>();
  for (const [i, k] of keyList.entries()) {
    nodeKeyOf.set(k, `n:${i}`);
  }
  const logicalFns: GraphFunction[] = keyList.map((k) => ({
    address: nodeKeyOf.get(k) as string,
  }));
  const logicalEdges: GraphEdge[] = pairs.map((p) => ({
    caller: nodeKeyOf.get(p.callerKey) as string,
    callee: nodeKeyOf.get(p.calleeKey) as string,
  }));
  const waveByNode = computeBottomUpWaves(logicalFns, logicalEdges);
  const keyOfNode = new Map<string, string>();
  for (const [k, nk] of nodeKeyOf) keyOfNode.set(nk, k);

  const waves = new Map<string, { sccId: number; wave: number; isCycle: boolean }>();
  const waveByLogicalId = new Map<string, { sccId: number; wave: number; isCycle: boolean }>();
  // nodeKey → WaveInfo covers every node; SCC peers resolved through it.
  const nodeWave = new Map<string, { sccId: number; wave: number; isCycle: boolean }>();
  for (const [node, info] of Object.entries(waveByNode)) {
    nodeWave.set(node, { sccId: info.sccId, wave: info.wave, isCycle: info.isCycle });
  }
  for (const [logicalId, key] of logicalKeyOf) {
    const info = nodeWave.get(nodeKeyOf.get(key) as string);
    if (info !== undefined) {
      waveByLogicalId.set(logicalId, info);
      waves.set(key, info);
    }
  }

  // SCC peers/membership keyed by logical id (unit-unlock sets).
  const sccPeersByLogicalId = new Map<string, string[]>();
  const sccKeySetByLogicalId = new Map<string, Set<string>>();
  const peersByNode = new Map<string, string[]>();
  for (const [node, info] of Object.entries(waveByNode)) {
    const peers = info.sccMembers.map((m) => keyOfNode.get(m) as string).sort();
    peersByNode.set(node, peers);
    const ownerKey = keyOfNode.get(node) as string;
    sccKeySetByLogicalId.set(ownerKey, new Set(peers));
    void ownerKey;
  }
  for (const [logicalId, key] of logicalKeyOf) {
    const peers = peersByNode.get(nodeKeyOf.get(key) as string);
    if (peers !== undefined) sccPeersByLogicalId.set(logicalId, peers);
  }

  // Outside-SCC callees (per logical key) + fan-in (distinct callers).
  const outsideCallees = new Map<string, string[]>();
  const fanIn = new Map<string, number>();
  const callerSets = new Map<string, Set<string>>();
  for (const p of pairs) {
    const callers = callerSets.get(p.calleeKey) ?? new Set<string>();
    callers.add(p.callerKey);
    callerSets.set(p.calleeKey, callers);
  }
  for (const [calleeKey, callers] of callerSets) fanIn.set(calleeKey, callers.size);
  for (const k of keyList) {
    const ownScc = sccKeySetByLogicalId.get(k) ?? new Set<string>([k]);
    const out = new Set<string>();
    for (const p of pairs) {
      if (p.callerKey !== k) continue;
      if (!ownScc.has(p.calleeKey)) out.add(p.calleeKey);
    }
    outsideCallees.set(k, [...out].sort());
  }

  return {
    logicalKeyOf,
    ownIds: logicals.filter((l) => l.origin === "own").map((l) => l.id),
    prepassIds: new Set(listPrepassApprovedLogicalIds(reaDb, projectId)),
    waves,
    waveByLogicalId,
    outsideCallees,
    fanIn,
    sccPeersByLogicalId,
    sccKeySetByLogicalId,
  };
}

// ---------------------------------------------------------------------------
// Seeding (replaces the M3 placeholder behind the importer seam)
// ---------------------------------------------------------------------------

/** Counts returned by {@link seedInitialCards}. */
export interface SeedCounts {
  /** Logicals carded (own only): each gets one Stage-1 and one Stage-2 card. */
  logicals: number;
  /** Stage-1 cards seeded `ready` (no unapproved outside-SCC callees). */
  stage1Ready: number;
  /** Stage-1 cards seeded `blocked`. */
  stage1Blocked: number;
  /** Stage-2 cards seeded (always `blocked` at seed: D9). */
  stage2Blocked: number;
}

/**
 * Seed both stage cards for every `own` logical of a project (D6/D22):
 * Tarjan metadata persisted on `logical_functions`; Stage 1 `ready` iff
 * every outside-SCC callee of the whole SCC is prepass-approved (D22) —
 * SCC peers never block each other, but the unit waits together (D9);
 * Stage 2 always `blocked` (D9); `report_depth`
 * `deep` for SCC members or fan-in ≥ `config.reportDepthFanInThreshold`
 * (D2), else `full`. Idempotent: existing cards are left untouched and
 * re-seeding returns the same counts via the existing-card scan.
 *
 * This is the M4 implementation behind the importer's `seedCards` seam
 * (`src/rea/importer.ts` delegates here; call sites unchanged).
 */
export function seedInitialCards(reaDb: ReaDb, projectId: string, config: ReaConfig): SeedCounts {
  return withTx(reaDb, () => {
    const g = loadGraph(reaDb, projectId);
    const now = new Date().toISOString();
    const threshold = config.reportDepthFanInThreshold;

    // Persist Tarjan metadata (D8 display/filter metadata).
    for (const id of [...g.waveByLogicalId.keys()].sort()) {
      const w = g.waveByLogicalId.get(id);
      if (w === undefined) continue;
      updateLogicalWaveMetadata(reaDb, id, w.sccId, w.wave, w.isCycle ? 1 : 0);
    }

    const existing = new Set(listCardsByProject(reaDb, projectId).map((c) => c.id));
    const keyOfId = (id: string): string => g.logicalKeyOf.get(id) as string;
    const idOfKey = new Map<string, string>();
    for (const [id, key] of g.logicalKeyOf) idOfKey.set(key, id);

    let stage1Ready = 0;
    let stage1Blocked = 0;
    let stage2Blocked = 0;
    for (const id of g.ownIds) {
      const key = keyOfId(id);
      // SCC unit-unlock (D9) applies at seed too: a peer whose own callees
      // are all inside the SCC still waits for the SCC's outside callees.
      const peers = g.sccPeersByLogicalId.get(id) ?? [key];
      const needed = new Set<string>();
      for (const peerKey of peers) {
        for (const calleeKey of g.outsideCallees.get(peerKey) ?? []) needed.add(calleeKey);
      }
      const blocked = [...needed].some((calleeKey) => {
        const calleeId = idOfKey.get(calleeKey);
        return calleeId === undefined || !g.prepassIds.has(calleeId);
      });
      const wave = g.waveByLogicalId.get(id);
      const depth =
        wave?.isCycle === true || (g.fanIn.get(key) ?? 0) >= threshold ? "deep" : "full";
      const s1 = blocked ? "blocked" : "ready";
      if (s1 === "ready") stage1Ready++;
      else stage1Blocked++;
      stage2Blocked++;
      insertIfAbsent(reaDb, existing, {
        id: `${id}:s1`,
        project_id: projectId,
        logical_function_id: id,
        stage: 1,
        status: s1,
        report_depth: depth,
        retry_limit: config.retryLimit,
        updated_at: now,
      });
      insertIfAbsent(reaDb, existing, {
        id: `${id}:s2`,
        project_id: projectId,
        logical_function_id: id,
        stage: 2,
        status: "blocked",
        report_depth: depth,
        retry_limit: config.retryLimit,
        updated_at: now,
      });
    }
    return { logicals: g.ownIds.length, stage1Ready, stage1Blocked, stage2Blocked };
  });
}

function insertIfAbsent(
  reaDb: ReaDb,
  existing: Set<string>,
  card: Parameters<typeof insertCard>[1],
): void {
  if (existing.has(card.id)) return;
  existing.add(card.id);
  insertCard(reaDb, card);
}

// ---------------------------------------------------------------------------
// Per-card unlock recompute (D8/D9) — idempotent
// ---------------------------------------------------------------------------

/**
 * Promote every `blocked` card whose callees are now satisfied:
 * - same-stage: every outside-SCC internal callee is `approved`
 *   (prepass-approved logicals count; per-card — no wave barrier, D8);
 * - Stage 2 additionally: own Stage 1 `approved` (D9);
 * - SCC members unlock as a unit (D9): satisfaction is evaluated over
 *   the union of outside-SCC callees of all SCC peers for the stage.
 * Only legal `blocked→ready` transitions fire. Idempotent: a second
 * call with no intervening approvals transitions nothing and returns 0.
 * Returns the number of cards promoted.
 */
export function recomputeUnblockedCards(reaDb: ReaDb, projectId: string): number {
  return withTx(reaDb, () => {
    const g = loadGraph(reaDb, projectId);
    const cards = listCardsByProject(reaDb, projectId);
    const now = new Date().toISOString();
    const idOfKey = new Map<string, string>();
    for (const [id, key] of g.logicalKeyOf) idOfKey.set(key, id);
    const cardByLogicalStage = new Map<string, SchedulerCardRow>();
    for (const c of cards) cardByLogicalStage.set(`${c.logical_function_id}:${c.stage}`, c);

    const approvedFor = (logicalId: string, stage: number): boolean => {
      if (g.prepassIds.has(logicalId)) return true;
      const card = cardByLogicalStage.get(`${logicalId}:${stage}`);
      return card !== undefined && card.status === "approved";
    };

    let promoted = 0;
    for (const card of cards) {
      if (card.status !== "blocked") continue;
      const key = g.logicalKeyOf.get(card.logical_function_id);
      if (key === undefined) continue;
      const peers = g.sccPeersByLogicalId.get(card.logical_function_id) ?? [key];
      // Union of outside-SCC callees across the SCC unit (D9).
      const needed = new Set<string>();
      for (const peerKey of peers) {
        for (const calleeKey of g.outsideCallees.get(peerKey) ?? []) needed.add(calleeKey);
      }
      let satisfied = true;
      for (const calleeKey of needed) {
        const calleeId = idOfKey.get(calleeKey);
        if (calleeId === undefined || !approvedFor(calleeId, card.stage)) {
          satisfied = false;
          break;
        }
      }
      if (!satisfied) continue;
      if (card.stage === 2) {
        const s1 = cardByLogicalStage.get(`${card.logical_function_id}:1`);
        if (s1 === undefined || s1.status !== "approved") continue;
      }
      updateCardStatus(reaDb, card.id, "ready", now);
      card.status = "ready";
      promoted++;
    }
    return promoted;
  });
}

// ---------------------------------------------------------------------------
// Stale cascade (D13)
// ---------------------------------------------------------------------------

/**
 * Cascade a callee change to its approved callers (D13): every card
 * (either stage) whose logical calls `calleeLogicalId` through the
 * logical call graph and whose card is `approved` moves to `stale`
 * (only the legal `approved→stale` edge fires; others are untouched).
 * Returns the number of cards staled. Idempotent.
 */
export function markCallersStale(reaDb: ReaDb, projectId: string, calleeLogicalId: string): number {
  return withTx(reaDb, () => {
    const g = loadGraph(reaDb, projectId);
    const calleeKey = g.logicalKeyOf.get(calleeLogicalId);
    if (calleeKey === undefined) return 0;
    const callerKeys = new Set<string>();
    for (const [callerKey, callees] of g.outsideCallees) {
      if (callees.includes(calleeKey)) callerKeys.add(callerKey);
    }
    // Include intra-SCC callers: an SCC peer calling the callee also
    // goes stale (peer stubs change under it).
    const peerKeys = g.sccPeersByLogicalId.get(calleeLogicalId) ?? [];
    for (const pk of peerKeys) callerKeys.add(pk);
    const now = new Date().toISOString();
    let staled = 0;
    for (const card of listCardsByProject(reaDb, projectId)) {
      const key = g.logicalKeyOf.get(card.logical_function_id);
      if (key === undefined || !callerKeys.has(key)) continue;
      if (card.logical_function_id === calleeLogicalId) continue;
      if (card.status !== "approved") continue;
      updateCardStatus(reaDb, card.id, "stale", now);
      staled++;
    }
    return staled;
  });
}
