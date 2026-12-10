import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import {
  countCardsInProgress,
  getCard,
  getSymbolByLogical,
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

/**
 * from-status → legal to-statuses (§6.2 verbatim) + PR1 #20's single
 * documented addition: `ready→blocked`, driven ONLY by
 * {@link demoteInconsistentReadyCards} (import-reconcile: a later binary
 * import adds an unapproved outside-SCC callee to a card seeded `ready`
 * against an incomplete graph). Spec §6.2 text updated in lockstep.
 */
export const LEGAL_TRANSITIONS: Readonly<Record<CardStatus, readonly CardStatus[]>> = {
  blocked: ["ready"],
  ready: ["in_progress", "blocked"],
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
  /**
   * PR1 #24: expected current status, checked INSIDE the transition
   * transaction. The reject endpoint (W4/routes) passes
   * `expectedFrom: "in_review"` so a card that moved meanwhile cannot be
   * rejected blind (the old flow read `from` outside the txn, discarded
   * the note semantics when the card was actually `blocked`, and
   * reported a fabricated `from`). Omitting it preserves the scheduler's
   * own optimistic transitions (blocked→ready etc. read `from` in-txn).
   */
  expectedFrom?: CardStatus;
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
  return withTx(reaDb, () => transitionCardInner(reaDb, cardId, to, opts));
}

/**
 * The transition body (caller holds the transaction — see
 * {@link transitionCard}/{@link claimCard}). PR1 #23/#24.
 */
function transitionCardInner(
  reaDb: ReaDb,
  cardId: string,
  to: CardStatus,
  opts: TransitionOptions,
): SchedulerCardRow {
  {
    const card = getCard(reaDb, cardId);
    if (card === null) {
      throw new Error(`Cannot transition unknown card: ${cardId}`);
    }
    const from = card.status as CardStatus;
    // PR1 #24: expected-source check inside the same transaction.
    if (opts.expectedFrom !== undefined && from !== opts.expectedFrom) {
      throw new Error(
        `Illegal card transition: ${from} -> ${to} (expected from ${opts.expectedFrom}, card is ${from})`,
      );
    }
    if (!isLegalTransition(from, to)) {
      throw new Error(`Illegal card transition: ${from} -> ${to}`);
    }
    // PR1 #22: Stage 2 may only claim/start once its Stage 1 is
    // `approved` (D9) — enforced HERE so every claim path through
    // transitionCard (present and future dispatchers) is guarded.
    // (`ready→blocked` demotion is #20's import-reconcile edge, not a
    // start; it never touches in_progress.)
    if (to === "in_progress" && card.stage === 2) {
      const stage1 = listCardsByProject(reaDb, card.project_id).find(
        (c) => c.logical_function_id === card.logical_function_id && c.stage === 1,
      );
      if (stage1 === undefined || stage1.status !== "approved") {
        throw new Error(
          `Illegal card transition: ${from} -> ${to} (stage 2 requires stage 1 approved, stage1 is ${stage1?.status ?? "missing"})`,
        );
      }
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
  }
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

/** Outcome of a transactional claim ({@link claimCard}). */
export type ClaimOutcome =
  | { claimed: true; card: SchedulerCardRow }
  | { claimed: false; reason: "at_capacity"; inProgress: number; maxConcurrency: number };

/**
 * Transactional claim (PR1 #23): capacity check + `ready→in_progress`
 * (or `gate_failed→in_progress`, `stale→ready→in_progress`) inside ONE
 * `BEGIN IMMEDIATE` — eliminating the check-then-act race where two
 * dispatchers both pass `canStart` and both claim past the cap.
 * Capacity-full returns a typed outcome (never throws). W2 CONTRACT:
 * dispatch (`runner.ts`) must replace its `canStart` + `transitionCard`
 * claim pair with this; until then the old pair remains racy (documented
 * in NOTES PR1/W3 cross-lane notes).
 */
export function claimCard(
  reaDb: ReaDb,
  cardId: string,
  opts: { maxConcurrency: number; now?: string },
): ClaimOutcome {
  if (!Number.isInteger(opts.maxConcurrency) || opts.maxConcurrency <= 0) {
    throw new Error(
      `claimCard: maxConcurrency must be a positive integer, got ${opts.maxConcurrency}`,
    );
  }
  return reaDb.immediateTransaction((): ClaimOutcome => {
    const card = getCard(reaDb, cardId);
    if (card === null) {
      throw new Error(`Cannot claim unknown card: ${cardId}`);
    }
    const inProgress = countCardsInProgress(reaDb, card.project_id);
    if (inProgress >= opts.maxConcurrency) {
      return {
        claimed: false,
        reason: "at_capacity",
        inProgress,
        maxConcurrency: opts.maxConcurrency,
      };
    }
    const from = card.status as CardStatus;
    if (from === "stale") {
      // stale→ready is a real edge; land on ready first, then claim —
      // still inside this transaction, so no other writer interleaves.
      const now = opts.now ?? new Date().toISOString();
      updateCardStatus(reaDb, cardId, "ready", now);
    }
    const claimed = transitionCardInner(reaDb, cardId, "in_progress", {
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    return { claimed: true, card: claimed };
  });
}

// ---------------------------------------------------------------------------
// Internal graph load (single pass; status changes never alter topology)
// ---------------------------------------------------------------------------

interface LoadedGraph {
  /** Logical id → canonical key (sorted-lookup order preserved). */
  logicalKeyOf: Map<string, string>;
  /** own logical ids (cards are seeded for these only, D6/D22). */
  ownIds: string[];
  /**
   * Non-own logical ids LACKING a prepass symbol (PR1 #19): they need
   * review, so they are carded too — otherwise an own caller depending
   * on them deadlocks forever (no card can ever approve them, and they
   * never count approved). Non-own WITH prepass stays cardless (D22).
   */
  cardedNonOwnIds: string[];
  /** origin per logical id (seed depth/classification decisions). */
  originOf: Map<string, string>;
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
  /**
   * logicalKey → ALL direct internal logical callees (incl. intra-SCC;
   * PR1 #26 stale-cascade edges). Sorted, deduped.
   */
  directCallees: Map<string, string[]>;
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
  // PR1 #25: ONE shared peers array + key set per sccId (the old code
  // copied both per node — O(n²) memory on large SCCs). All members of
  // an SCC share the same frozen-by-convention instances.
  const sccPeersByLogicalId = new Map<string, string[]>();
  const sccKeySetByLogicalId = new Map<string, Set<string>>();
  const peersBySccId = new Map<number, string[]>();
  const keySetBySccId = new Map<number, Set<string>>();
  for (const [node, info] of Object.entries(waveByNode)) {
    void node;
    if (!peersBySccId.has(info.sccId)) {
      const peers = info.sccMembers.map((m) => keyOfNode.get(m) as string).sort();
      peersBySccId.set(info.sccId, peers);
      keySetBySccId.set(info.sccId, new Set(peers));
    }
  }
  for (const [logicalId, key] of logicalKeyOf) {
    const sccId = nodeWave.get(nodeKeyOf.get(key) as string)?.sccId;
    if (sccId === undefined) continue;
    const peers = peersBySccId.get(sccId);
    const keySet = keySetBySccId.get(sccId);
    if (peers !== undefined) sccPeersByLogicalId.set(logicalId, peers);
    if (keySet !== undefined) sccKeySetByLogicalId.set(key, keySet);
  }

  // Outside-SCC callees (per logical key) + fan-in (distinct callers).
  // PR1 #17: ONE grouped pass over pairs (group by caller, keep callees
  // whose SCC differs) instead of rescanning all pairs per logical
  // (O(logicals × pairs)). Adjacency stays sorted.
  const outsideCallees = new Map<string, string[]>();
  const fanIn = new Map<string, number>();
  const callerSets = new Map<string, Set<string>>();
  const calleesByCaller = new Map<string, Set<string>>();
  for (const p of pairs) {
    const callers = callerSets.get(p.calleeKey) ?? new Set<string>();
    callers.add(p.callerKey);
    callerSets.set(p.calleeKey, callers);
    const callees = calleesByCaller.get(p.callerKey) ?? new Set<string>();
    callees.add(p.calleeKey);
    calleesByCaller.set(p.callerKey, callees);
  }
  for (const [calleeKey, callers] of callerSets) fanIn.set(calleeKey, callers.size);
  const directCallees = new Map<string, string[]>();
  for (const k of keyList) {
    const ownScc = sccKeySetByLogicalId.get(k);
    const all = calleesByCaller.get(k) ?? new Set<string>();
    directCallees.set(k, [...all].sort());
    const out = [...all].filter((calleeKey) => ownScc === undefined || !ownScc.has(calleeKey));
    out.sort();
    outsideCallees.set(k, out);
  }

  const prepassIds = new Set(listPrepassApprovedLogicalIds(reaDb, projectId));
  const originOf = new Map<string, string>();
  for (const l of logicals) originOf.set(l.id, l.origin);

  return {
    logicalKeyOf,
    ownIds: logicals.filter((l) => l.origin === "own").map((l) => l.id),
    cardedNonOwnIds: logicals
      .filter((l) => l.origin !== "own" && !prepassIds.has(l.id))
      .map((l) => l.id),
    originOf,
    prepassIds,
    waves,
    waveByLogicalId,
    outsideCallees,
    directCallees,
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
 * Seed both stage cards for every `own` logical of a project (D6/D22)
 * plus every NON-own logical lacking a prepass symbol (PR1 #19 — those
 * need review; recovered prepass logicals stay cardless per D22):
 * Tarjan metadata persisted on `logical_functions`; Stage 1 `ready` iff
 * every outside-SCC callee of the whole SCC is satisfied by the SAME
 * predicate {@link recomputeUnblockedCards} uses (PR1 #21: prepass OR
 * same-stage approved card) — SCC peers never block each other, but the
 * unit waits together (D9); Stage 2 always `blocked` (D9);
 * `report_depth` `deep` for SCC members or fan-in ≥
 * `config.reportDepthFanInThreshold` (D2), else `full`. Idempotent:
 * existing cards are left untouched and re-seeding returns the same
 * counts via the existing-card scan.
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

    const existingCards = listCardsByProject(reaDb, projectId);
    const existing = new Set(existingCards.map((c) => c.id));
    const keyOfId = (id: string): string => g.logicalKeyOf.get(id) as string;
    const idOfKey = new Map<string, string>();
    for (const [id, key] of g.logicalKeyOf) idOfKey.set(key, id);
    // PR1 #21: the seed predicate mirrors recomputeUnblockedCards —
    // prepass-approved OR an approved same-stage card counts. (The old
    // seed credited prepass only, so a NEW caller C importing a call to
    // an already-approved B stayed blocked forever.)
    const existingByLogicalStage = new Map<string, SchedulerCardRow>();
    for (const c of existingCards) {
      existingByLogicalStage.set(`${c.logical_function_id}:${c.stage}`, c);
    }
    const seedApprovedFor = (logicalId: string, stage: number): boolean => {
      if (g.prepassIds.has(logicalId)) return true;
      const card = existingByLogicalStage.get(`${logicalId}:${stage}`);
      return card !== undefined && card.status === "approved";
    };

    const cardedIds = [...g.ownIds, ...g.cardedNonOwnIds].sort();
    let stage1Ready = 0;
    let stage1Blocked = 0;
    let stage2Blocked = 0;
    for (const id of cardedIds) {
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
        return calleeId === undefined || !seedApprovedFor(calleeId, 1);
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
    return { logicals: cardedIds.length, stage1Ready, stage1Blocked, stage2Blocked };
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
// Import reconcile (PR1 #20) + Stage-1 gate (PR1 #22) + snapshots (PR1 #18)
// ---------------------------------------------------------------------------

/**
 * Demote `ready` cards whose outside-SCC callees are no longer all
 * satisfied (PR1 #20): a LATER binary import can add an unapproved
 * callee to a card seeded `ready` against an incomplete graph. Uses the
 * documented `ready→blocked` edge — this function is its ONLY driver.
 * Runs at the end of every import (importer seed path) inside the same
 * transaction as seeding. In-flight (`in_progress`+) cards are never
 * demoted — they finish their attempt and the unlock math re-evaluates
 * on recompute. Returns the number demoted. Idempotent.
 */
export function demoteInconsistentReadyCards(reaDb: ReaDb, projectId: string): number {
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
    let demoted = 0;
    for (const card of cards) {
      if (card.status !== "ready") continue;
      const key = g.logicalKeyOf.get(card.logical_function_id);
      if (key === undefined) continue;
      const peers = g.sccPeersByLogicalId.get(card.logical_function_id) ?? [key];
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
      if (card.stage === 2 && satisfied) {
        const s1 = cardByLogicalStage.get(`${card.logical_function_id}:1`);
        if (s1 === undefined || s1.status !== "approved") satisfied = false;
      }
      if (!satisfied) {
        updateCardStatus(reaDb, card.id, "blocked", now);
        card.status = "blocked";
        demoted++;
      }
    }
    return demoted;
  });
}

/**
 * True when the card's Stage-1 sibling exists and is `approved`
 * (PR1 #22). Exported for dispatch/route guards; `transitionCard`
 * already enforces this for `→in_progress` claims.
 */
export function stage1Approved(reaDb: ReaDb, stage2Card: SchedulerCardRow): boolean {
  const s1 = listCardsByProject(reaDb, stage2Card.project_id).find(
    (c) => c.logical_function_id === stage2Card.logical_function_id && c.stage === 1,
  );
  return s1 !== undefined && s1.status === "approved";
}

/** One outside-SCC callee's approved name/signature at snapshot time. */
export interface CalleeSignatureSnapshot {
  logicalId: string;
  canonicalKey: string;
  name: string;
  signature: string;
}

/**
 * Snapshot every outside-SCC callee's approved name/signature for a card
 * (PR1 #18): capture at `run→in_review` time (W2 dispatch hook — see
 * NOTES PR1/W3) and compare at approval with
 * {@link calleeSignaturesChangedSince}. Without the snapshot, a caller
 * approved against a callee's OLD signature silently passes after the
 * callee is renamed/re-signed (the stale cascade only fires on the
 * rename path itself, and `in_review` skips it). Read-only.
 */
export function snapshotCalleeSignatures(reaDb: ReaDb, cardId: string): CalleeSignatureSnapshot[] {
  const card = getCard(reaDb, cardId);
  if (card === null) throw new Error(`Cannot snapshot unknown card: ${cardId}`);
  return withTx(reaDb, () => {
    const g = loadGraph(reaDb, card.project_id);
    const key = g.logicalKeyOf.get(card.logical_function_id);
    if (key === undefined) return [];
    const peers = g.sccPeersByLogicalId.get(card.logical_function_id) ?? [key];
    const needed = new Set<string>();
    for (const peerKey of peers) {
      for (const calleeKey of g.outsideCallees.get(peerKey) ?? []) needed.add(calleeKey);
    }
    const idOfKey = new Map<string, string>();
    for (const [id, k] of g.logicalKeyOf) idOfKey.set(k, id);
    const out: CalleeSignatureSnapshot[] = [];
    for (const calleeKey of [...needed].sort()) {
      const calleeId = idOfKey.get(calleeKey);
      if (calleeId === undefined) continue;
      const sym = getSymbolByLogical(reaDb, card.project_id, calleeId);
      out.push({
        logicalId: calleeId,
        canonicalKey: calleeKey,
        name: sym?.canonical_name ?? "",
        signature: sym?.c_signature ?? "",
      });
    }
    return out;
  });
}

/**
 * Approval-side check (PR1 #18): true when any snapshotted callee's
 * CURRENT approved name/signature differs from the snapshot (or the
 * callee lost its symbol). W1/routes contract: call before
 * `in_review→approved`; on `true`, stale the caller instead of
 * approving (D13 semantics). Read-only.
 */
export function calleeSignaturesChangedSince(
  reaDb: ReaDb,
  snapshot: readonly CalleeSignatureSnapshot[],
): boolean {
  return withTx(reaDb, () => {
    for (const entry of snapshot) {
      const sym = getSymbolByLogical(
        reaDb,
        currentProjectOfLogical(reaDb, entry.logicalId),
        entry.logicalId,
      );
      const name = sym?.canonical_name ?? "";
      const signature = sym?.c_signature ?? "";
      if (name !== entry.name || signature !== entry.signature) return true;
    }
    return false;
  });
}

/** Project owning a logical (schema: logicals carry project_id). */
function currentProjectOfLogical(reaDb: ReaDb, logicalId: string): string {
  const row = reaDb.db
    .prepare("SELECT project_id FROM logical_functions WHERE id = ?")
    .get(logicalId) as { project_id: string } | null;
  if (row === null) throw new Error(`Unknown logical: ${logicalId}`);
  return row.project_id;
}

// ---------------------------------------------------------------------------
// Stale cascade (D13)
// ---------------------------------------------------------------------------

/**
 * Cascade a callee change to its approved callers (D13): every card
 * (either stage) whose logical DIRECTLY calls `calleeLogicalId` and
 * whose card is `approved` moves to `stale` (only the legal
 * `approved→stale` edge fires; others are untouched). PR1 #26: direct
 * reverse edges only — the old code also staled every SCC peer of the
 * callee, invalidating cards that never called it. Returns the number
 * of cards staled. Idempotent.
 */
export function markCallersStale(reaDb: ReaDb, projectId: string, calleeLogicalId: string): number {
  return withTx(reaDb, () => {
    const g = loadGraph(reaDb, projectId);
    const calleeKey = g.logicalKeyOf.get(calleeLogicalId);
    if (calleeKey === undefined) return 0;
    // Direct reverse edges only (PR1 #26): every key that directly
    // calls the callee — including intra-SCC peers that call it, and
    // never SCC peers that don't.
    const callerKeys = new Set<string>();
    for (const [callerKey, callees] of g.directCallees) {
      if (callees.includes(calleeKey)) callerKeys.add(callerKey);
    }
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
