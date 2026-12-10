import type {
  BinaryRow,
  CardRow,
  DiffCommentRow,
  FunctionInstanceRow,
  LogicalFunctionRow,
  LogicalMemberRow,
  ObligationRow,
  ProjectRow,
  ReaDb,
  SymbolProposalRow,
  SymbolRow,
  TaskAttemptRow,
} from "./client";

/**
 * Typed prepared-statement helpers over the §6.2 schema (spec §7 M2).
 *
 * Every statement is prepared once and cached per-database (WeakMap keyed
 * by the `ReaDb` handle), then reused. All values are bound parameters —
 * callers' strings (names, paths, signatures) are never interpolated into
 * SQL. Writes that must be atomic belong inside `immediateTransaction`
 * at the call site; these helpers stay single-statement and composable.
 *
 * Input shapes are `Omit<Row, …>`-style picks of the client.ts row types
 * where a defaulted column may be omitted by the caller.
 */

export type NewProject = Pick<
  ProjectRow,
  "id" | "name" | "target_repo_path" | "target_language" | "created_at"
>;

export type NewBinary = Pick<
  BinaryRow,
  "id" | "project_id" | "platform" | "source_path" | "sha256" | "imported_at"
> &
  Partial<Pick<BinaryRow, "image_base">>;

export type NewFunctionInstance = Pick<
  FunctionInstanceRow,
  "binary_id" | "address" | "ghidra_name"
> &
  Partial<
    Pick<
      FunctionInstanceRow,
      | "go_symbol"
      | "is_external"
      | "is_thunk"
      | "size_bytes"
      | "decompiled_c"
      | "disassembly"
      | "strings_json"
    >
  >;

export type NewLogicalFunction = Pick<
  LogicalFunctionRow,
  "id" | "project_id" | "canonical_key" | "display_name"
> &
  Partial<Pick<LogicalFunctionRow, "origin" | "scc_id" | "topo_wave" | "is_cycle">>;

export type NewCard = Pick<
  CardRow,
  "id" | "project_id" | "logical_function_id" | "stage" | "status" | "updated_at"
> &
  Partial<
    Pick<
      CardRow,
      | "assigned_agent"
      | "worktree_path"
      | "branch_name"
      | "report_depth"
      | "attempt_count"
      | "infra_retry_count"
      | "retry_limit"
      | "last_gate_json"
      | "reviewer_note"
    >
  >;

export type NewSymbol = Pick<
  SymbolRow,
  "project_id" | "logical_function_id" | "kind" | "canonical_name" | "updated_at"
> &
  Partial<
    Pick<
      SymbolRow,
      "c_signature" | "summary" | "confidence" | "source" | "version" | "approved_by_card_id"
    >
  >;

export type NewProposal = Pick<
  SymbolProposalRow,
  "id" | "card_id" | "project_id" | "logical_function_id" | "kind" | "proposed_name" | "created_at"
> &
  Partial<
    Pick<
      SymbolProposalRow,
      | "c_signature"
      | "summary"
      | "algorithm_notes"
      | "types_json"
      | "evidence_json"
      | "confidence"
      | "status"
      | "conflict_reason"
    >
  >;

export type NewAttempt = Pick<
  TaskAttemptRow,
  "id" | "card_id" | "attempt_no" | "agent" | "started_at"
> &
  Partial<
    Pick<TaskAttemptRow, "finished_at" | "exit_code" | "gate_json" | "log_path" | "failure_class">
  >;

export type NewDiffComment = Pick<
  DiffCommentRow,
  "id" | "card_id" | "file_path" | "line_no" | "body" | "created_at"
> &
  Partial<Pick<DiffCommentRow, "attempt_no" | "consumed_at">>;

export type NewObligation = Pick<ObligationRow, "id" | "card_id" | "kind" | "updated_at"> &
  Partial<Pick<ObligationRow, "status" | "detail_json" | "owner_sha256">>;

/** Logical-function row joined with its cross-binary membership count. */
export interface LogicalWithMembers extends LogicalFunctionRow {
  member_count: number;
}

interface PreparedCache {
  insertProject: ReturnType<ReaDb["db"]["prepare"]>;
  getProject: ReturnType<ReaDb["db"]["prepare"]>;
  insertBinary: ReturnType<ReaDb["db"]["prepare"]>;
  getBinaryByPlatform: ReturnType<ReaDb["db"]["prepare"]>;
  upsertFunctionInstance: ReturnType<ReaDb["db"]["prepare"]>;
  upsertLogicalFunction: ReturnType<ReaDb["db"]["prepare"]>;
  getLogicalByKey: ReturnType<ReaDb["db"]["prepare"]>;
  getLogicalMembers: ReturnType<ReaDb["db"]["prepare"]>;
  insertMember: ReturnType<ReaDb["db"]["prepare"]>;
  insertCallEdge: ReturnType<ReaDb["db"]["prepare"]>;
  insertCard: ReturnType<ReaDb["db"]["prepare"]>;
  getCardRow: ReturnType<ReaDb["db"]["prepare"]>;
  listCardsByProjectStatus: ReturnType<ReaDb["db"]["prepare"]>;
  upsertSymbol: ReturnType<ReaDb["db"]["prepare"]>;
  getSymbolByName: ReturnType<ReaDb["db"]["prepare"]>;
  insertProposal: ReturnType<ReaDb["db"]["prepare"]>;
  listPendingProposalsByCard: ReturnType<ReaDb["db"]["prepare"]>;
  getProposalById: ReturnType<ReaDb["db"]["prepare"]>;
  deleteProposalById: ReturnType<ReaDb["db"]["prepare"]>;
  insertAttempt: ReturnType<ReaDb["db"]["prepare"]>;
  insertDiffComment: ReturnType<ReaDb["db"]["prepare"]>;
  listUnconsumedComments: ReturnType<ReaDb["db"]["prepare"]>;
  upsertObligation: ReturnType<ReaDb["db"]["prepare"]>;
  getObligationsByCard: ReturnType<ReaDb["db"]["prepare"]>;
}

const preparedByDb = new WeakMap<ReaDb, PreparedCache>();

function cacheFor(reaDb: ReaDb): PreparedCache {
  const existing = preparedByDb.get(reaDb);
  if (existing !== undefined) {
    return existing;
  }
  const db = reaDb.db;
  const cache: PreparedCache = {
    insertProject: db.prepare(
      "INSERT INTO projects (id, name, target_repo_path, target_language, created_at) VALUES (?, ?, ?, ?, ?)",
    ),
    getProject: db.prepare("SELECT * FROM projects WHERE id = ?"),
    insertBinary: db.prepare(
      "INSERT INTO binaries (id, project_id, platform, source_path, sha256, image_base, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ),
    getBinaryByPlatform: db.prepare("SELECT * FROM binaries WHERE project_id = ? AND platform = ?"),
    upsertFunctionInstance: db.prepare(
      `INSERT INTO function_instances
         (binary_id, address, ghidra_name, go_symbol, is_external, is_thunk,
          size_bytes, decompiled_c, disassembly, strings_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (binary_id, address) DO UPDATE SET
         ghidra_name = excluded.ghidra_name,
         go_symbol = excluded.go_symbol,
         is_external = excluded.is_external,
         is_thunk = excluded.is_thunk,
         size_bytes = excluded.size_bytes,
         -- PR1 #1: an evidence-less re-import must never blank dossier
         -- evidence captured earlier; non-empty incoming wins.
         decompiled_c = CASE WHEN excluded.decompiled_c <> '' THEN excluded.decompiled_c ELSE function_instances.decompiled_c END,
         disassembly = CASE WHEN excluded.disassembly <> '' THEN excluded.disassembly ELSE function_instances.disassembly END,
         strings_json = CASE WHEN excluded.strings_json <> '[]' THEN excluded.strings_json ELSE function_instances.strings_json END`,
    ),
    upsertLogicalFunction: db.prepare(
      `INSERT INTO logical_functions
         (id, project_id, canonical_key, display_name, origin, scc_id, topo_wave, is_cycle)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, canonical_key) DO UPDATE SET
         display_name = excluded.display_name,
         origin = excluded.origin,
         scc_id = excluded.scc_id,
         topo_wave = excluded.topo_wave,
         is_cycle = excluded.is_cycle`,
    ),
    getLogicalByKey: db.prepare(
      "SELECT * FROM logical_functions WHERE project_id = ? AND canonical_key = ?",
    ),
    getLogicalMembers: db.prepare(
      `SELECT lf.*, (SELECT COUNT(*) FROM logical_members lm
                      WHERE lm.logical_function_id = lf.id) AS member_count
       FROM logical_functions lf
       WHERE lf.project_id = ? AND lf.canonical_key = ?`,
    ),
    insertMember: db.prepare(
      "INSERT INTO logical_members (project_id, logical_function_id, binary_id, address) VALUES (?, ?, ?, ?)",
    ),
    insertCallEdge: db.prepare(
      "INSERT INTO call_edges (binary_id, caller_address, callee_address) VALUES (?, ?, ?)",
    ),
    insertCard: db.prepare(
      `INSERT INTO cards
         (id, project_id, logical_function_id, stage, status, assigned_agent,
          worktree_path, branch_name, report_depth, attempt_count,
          infra_retry_count, retry_limit, last_gate_json, reviewer_note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    getCardRow: db.prepare("SELECT * FROM cards WHERE id = ?"),
    listCardsByProjectStatus: db.prepare(
      "SELECT * FROM cards WHERE project_id = ? AND status = ? ORDER BY id",
    ),
    upsertSymbol: db.prepare(
      `INSERT INTO symbols
         (project_id, logical_function_id, kind, canonical_name, c_signature,
          summary, confidence, source, version, approved_by_card_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, logical_function_id, kind) DO UPDATE SET
         canonical_name = excluded.canonical_name,
         c_signature = excluded.c_signature,
         summary = excluded.summary,
         confidence = excluded.confidence,
         source = excluded.source,
         version = excluded.version,
         approved_by_card_id = excluded.approved_by_card_id,
         updated_at = excluded.updated_at`,
    ),
    getSymbolByName: db.prepare(
      "SELECT * FROM symbols WHERE project_id = ? AND kind = ? AND canonical_name = ?",
    ),
    insertProposal: db.prepare(
      `INSERT INTO symbol_proposals
         (id, card_id, project_id, logical_function_id, kind, proposed_name,
          c_signature, summary, algorithm_notes, types_json, evidence_json,
          confidence, status, conflict_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    listPendingProposalsByCard: db.prepare(
      "SELECT * FROM symbol_proposals WHERE card_id = ? AND status = 'pending' ORDER BY created_at, id",
    ),
    getProposalById: db.prepare("SELECT * FROM symbol_proposals WHERE id = ?"),
    deleteProposalById: db.prepare("DELETE FROM symbol_proposals WHERE id = ?"),
    insertAttempt: db.prepare(
      `INSERT INTO task_attempts
         (id, card_id, attempt_no, agent, started_at, finished_at, exit_code,
          gate_json, log_path, failure_class)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertDiffComment: db.prepare(
      `INSERT INTO diff_comments
         (id, card_id, attempt_no, file_path, line_no, body, created_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    listUnconsumedComments: db.prepare(
      "SELECT * FROM diff_comments WHERE card_id = ? AND consumed_at IS NULL ORDER BY created_at, id",
    ),
    upsertObligation: db.prepare(
      `INSERT INTO obligations
         (id, card_id, kind, status, detail_json, owner_sha256, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (card_id, kind) DO UPDATE SET
         status = excluded.status,
         detail_json = excluded.detail_json,
         owner_sha256 = excluded.owner_sha256,
         updated_at = excluded.updated_at`,
    ),
    getObligationsByCard: db.prepare("SELECT * FROM obligations WHERE card_id = ? ORDER BY kind"),
  };
  preparedByDb.set(reaDb, cache);
  return cache;
}

/** Insert a project row. Throws on duplicate `id` (PK conflict). */
export function insertProject(reaDb: ReaDb, project: NewProject): void {
  cacheFor(reaDb).insertProject.run(
    project.id,
    project.name,
    project.target_repo_path,
    project.target_language,
    project.created_at,
  );
}

/** Fetch a project by id, or `null` when absent. */
export function getProject(reaDb: ReaDb, id: string): ProjectRow | null {
  return (cacheFor(reaDb).getProject.get(id) as ProjectRow | null) ?? null;
}

/** Insert a binary row (`image_base` defaults to the schema default `''`). */
export function insertBinary(reaDb: ReaDb, binary: NewBinary): void {
  cacheFor(reaDb).insertBinary.run(
    binary.id,
    binary.project_id,
    binary.platform,
    binary.source_path,
    binary.sha256,
    binary.image_base ?? "",
    binary.imported_at,
  );
}

/** Fetch a binary by `(project_id, platform)` — the schema's UNIQUE pair. */
export function getBinaryByPlatform(
  reaDb: ReaDb,
  projectId: string,
  platform: string,
): BinaryRow | null {
  return (cacheFor(reaDb).getBinaryByPlatform.get(projectId, platform) as BinaryRow | null) ?? null;
}

/**
 * Upsert a function instance on `(binary_id, address)`: re-import of the
 * same address refreshes evidence columns instead of erroring (M3 relies
 * on this for idempotent imports).
 */
export function insertFunctionInstance(reaDb: ReaDb, instance: NewFunctionInstance): void {
  cacheFor(reaDb).upsertFunctionInstance.run(
    instance.binary_id,
    instance.address,
    instance.ghidra_name,
    instance.go_symbol ?? null,
    instance.is_external ?? 0,
    instance.is_thunk ?? 0,
    instance.size_bytes ?? 0,
    instance.decompiled_c ?? "",
    instance.disassembly ?? "",
    instance.strings_json ?? "[]",
  );
}

/**
 * Upsert a logical function on `(project_id, canonical_key)`. The caller's
 * `id` is stored on first insert; on conflict the existing row's `id`
 * wins (canonical identity is the key, not the proposed id), so re-imports
 * and cross-binary merges converge on one logical row.
 */
export function insertLogicalFunction(reaDb: ReaDb, logical: NewLogicalFunction): void {
  cacheFor(reaDb).upsertLogicalFunction.run(
    logical.id,
    logical.project_id,
    logical.canonical_key,
    logical.display_name,
    logical.origin ?? "own",
    logical.scc_id ?? -1,
    logical.topo_wave ?? -1,
    logical.is_cycle ?? 0,
  );
}

/** Fetch a logical function by `(project_id, canonical_key)`, or `null`. */
export function getLogicalByKey(
  reaDb: ReaDb,
  projectId: string,
  canonicalKey: string,
): LogicalFunctionRow | null {
  return (
    (cacheFor(reaDb).getLogicalByKey.get(projectId, canonicalKey) as LogicalFunctionRow | null) ??
    null
  );
}

/**
 * Fetch a logical function plus its `member_count` (how many per-binary
 * instances merged into it) — the cross-binary merge proof query.
 */
export function getLogicalWithMembers(
  reaDb: ReaDb,
  projectId: string,
  canonicalKey: string,
): LogicalWithMembers | null {
  return (
    (cacheFor(reaDb).getLogicalMembers.get(projectId, canonicalKey) as LogicalWithMembers | null) ??
    null
  );
}

/** Link one function instance to its logical function (cross-binary merge). */
export function addMember(reaDb: ReaDb, member: LogicalMemberRow): void {
  cacheFor(reaDb).insertMember.run(
    member.project_id,
    member.logical_function_id,
    member.binary_id,
    member.address,
  );
}

/** Insert a directed caller→callee edge within one binary. */
export function insertCallEdge(
  reaDb: ReaDb,
  binaryId: string,
  callerAddress: string,
  calleeAddress: string,
): void {
  cacheFor(reaDb).insertCallEdge.run(binaryId, callerAddress, calleeAddress);
}

/** Insert a card. `report_depth`/`retry_limit` default per schema (`full` / 5). */
export function insertCard(reaDb: ReaDb, card: NewCard): void {
  cacheFor(reaDb).insertCard.run(
    card.id,
    card.project_id,
    card.logical_function_id,
    card.stage,
    card.status,
    card.assigned_agent ?? null,
    card.worktree_path ?? null,
    card.branch_name ?? null,
    card.report_depth ?? "full",
    card.attempt_count ?? 0,
    card.infra_retry_count ?? 0,
    card.retry_limit ?? 5,
    card.last_gate_json ?? null,
    card.reviewer_note ?? null,
    card.updated_at,
  );
}

/** Fetch a card by id, or `null` when absent. */
export function getCard(reaDb: ReaDb, id: string): CardRow | null {
  return (cacheFor(reaDb).getCardRow.get(id) as CardRow | null) ?? null;
}

/** List cards of one project in one status, ordered by card id. */
export function listCardsByProjectStatus(
  reaDb: ReaDb,
  projectId: string,
  status: string,
): CardRow[] {
  return cacheFor(reaDb).listCardsByProjectStatus.all(projectId, status) as CardRow[];
}

/**
 * Upsert a canonical symbol on `(project_id, logical_function_id, kind)`.
 * A second symbol reusing the same `(project_id, kind, canonical_name)` on
 * a *different* logical still throws via the schema's UNIQUE constraint —
 * the registry (M5) turns that into a `conflict` proposal; the DB layer
 * never silently renames.
 */
export function insertSymbol(reaDb: ReaDb, symbol: NewSymbol): void {
  cacheFor(reaDb).upsertSymbol.run(
    symbol.project_id,
    symbol.logical_function_id,
    symbol.kind,
    symbol.canonical_name,
    symbol.c_signature ?? "",
    symbol.summary ?? "",
    symbol.confidence ?? 0,
    symbol.source ?? "agent",
    symbol.version ?? 1,
    symbol.approved_by_card_id ?? null,
    symbol.updated_at,
  );
}

/** Fetch a symbol by its UNIQUE `(project_id, kind, canonical_name)` triple. */
export function getSymbolByName(
  reaDb: ReaDb,
  projectId: string,
  kind: string,
  canonicalName: string,
): SymbolRow | null {
  return (
    (cacheFor(reaDb).getSymbolByName.get(projectId, kind, canonicalName) as SymbolRow | null) ??
    null
  );
}

/** Insert a symbol proposal (Stage-1 report claim awaiting registry decision). */
export function insertProposal(reaDb: ReaDb, proposal: NewProposal): void {
  cacheFor(reaDb).insertProposal.run(
    proposal.id,
    proposal.card_id,
    proposal.project_id,
    proposal.logical_function_id,
    proposal.kind,
    proposal.proposed_name,
    proposal.c_signature ?? "",
    proposal.summary ?? "",
    proposal.algorithm_notes ?? "",
    proposal.types_json ?? "{}",
    proposal.evidence_json ?? "{}",
    proposal.confidence ?? 0,
    proposal.status ?? "pending",
    proposal.conflict_reason ?? null,
    proposal.created_at,
  );
}

/** List a card's `pending` proposals in creation order. */
export function listPendingProposalsByCard(reaDb: ReaDb, cardId: string): SymbolProposalRow[] {
  return cacheFor(reaDb).listPendingProposalsByCard.all(cardId) as SymbolProposalRow[];
}

/** Fetch one proposal by primary key (any status), or null. PR1 CR2. */
export function getProposalById(reaDb: ReaDb, proposalId: string): SymbolProposalRow | null {
  return (cacheFor(reaDb).getProposalById.get(proposalId) as SymbolProposalRow | null) ?? null;
}

/** Delete one proposal row by primary key (rejected-row reuse, PR1 CR2). */
export function deleteProposalById(reaDb: ReaDb, proposalId: string): void {
  cacheFor(reaDb).deleteProposalById.run(proposalId);
}

/** Record one agent session attempt (incl. `failure_class` per D10). */
export function insertAttempt(reaDb: ReaDb, attempt: NewAttempt): void {
  cacheFor(reaDb).insertAttempt.run(
    attempt.id,
    attempt.card_id,
    attempt.attempt_no,
    attempt.agent,
    attempt.started_at,
    attempt.finished_at ?? null,
    attempt.exit_code ?? null,
    attempt.gate_json ?? null,
    attempt.log_path ?? null,
    attempt.failure_class ?? null,
  );
}

/** Insert an inline diff comment (fed back into the next agent prompt, D21). */
export function insertDiffComment(reaDb: ReaDb, comment: NewDiffComment): void {
  cacheFor(reaDb).insertDiffComment.run(
    comment.id,
    comment.card_id,
    comment.attempt_no ?? 0,
    comment.file_path,
    comment.line_no,
    comment.body,
    comment.created_at,
    comment.consumed_at ?? null,
  );
}

/** List a card's unconsumed diff comments (`consumed_at IS NULL`). */
export function listUnconsumedComments(reaDb: ReaDb, cardId: string): DiffCommentRow[] {
  return cacheFor(reaDb).listUnconsumedComments.all(cardId) as DiffCommentRow[];
}

/**
 * Upsert a per-card obligation claim on `(card_id, kind)` (D23 ledger):
 * re-evaluating the same claim refreshes status/detail/digest in place.
 */
export function upsertObligation(reaDb: ReaDb, obligation: NewObligation): void {
  cacheFor(reaDb).upsertObligation.run(
    obligation.id,
    obligation.card_id,
    obligation.kind,
    obligation.status ?? "pending",
    obligation.detail_json ?? "{}",
    obligation.owner_sha256 ?? null,
    obligation.updated_at,
  );
}

/** List a card's obligations ordered by kind. */
export function getObligationsByCard(reaDb: ReaDb, cardId: string): ObligationRow[] {
  return cacheFor(reaDb).getObligationsByCard.all(cardId) as ObligationRow[];
}

// ---------------------------------------------------------------------------
// Scheduler block (M4, append-only)
//
// Prepared statements + helpers for `src/scheduler/state-machine.ts`: the
// per-card state machine, initial seeding, per-card unlock recompute, stale
// cascade, and the concurrency guard. Added in M4 without touching any M2
// statement above; all values remain bound parameters.
// ---------------------------------------------------------------------------

/** One logical function's graph row (identity + stored Tarjan metadata). */
export interface SchedulerLogicalRow {
  id: string;
  canonical_key: string;
  origin: string;
  scc_id: number;
  topo_wave: number;
  is_cycle: number;
}

/** One member instance joined with its per-instance flags. */
export interface SchedulerInstanceRow {
  logical_function_id: string;
  binary_id: string;
  address: string;
  is_external: number;
  is_thunk: number;
}

/** One stored per-binary call edge. */
export interface SchedulerEdgeRow {
  binary_id: string;
  caller_address: string;
  callee_address: string;
}

/** One card's identity + state (unlock/recompute/transition working row). */
export interface SchedulerCardRow {
  id: string;
  project_id: string;
  logical_function_id: string;
  stage: number;
  status: string;
  infra_retry_count: number;
}

interface SchedulerCache {
  listLogicals: ReturnType<ReaDb["db"]["prepare"]>;
  listInstances: ReturnType<ReaDb["db"]["prepare"]>;
  listCallEdges: ReturnType<ReaDb["db"]["prepare"]>;
  listApprovedLogicalIds: ReturnType<ReaDb["db"]["prepare"]>;
  getSymbolByLogical: ReturnType<ReaDb["db"]["prepare"]>;
  listCards: ReturnType<ReaDb["db"]["prepare"]>;
  updateLogicalWave: ReturnType<ReaDb["db"]["prepare"]>;
  updateCardStatus: ReturnType<ReaDb["db"]["prepare"]>;
  updateCardStatusResetInfra: ReturnType<ReaDb["db"]["prepare"]>;
  updateCardStatusWithNote: ReturnType<ReaDb["db"]["prepare"]>;
  countInProgress: ReturnType<ReaDb["db"]["prepare"]>;
}

const schedulerByDb = new WeakMap<ReaDb, SchedulerCache>();

function schedulerCacheFor(reaDb: ReaDb): SchedulerCache {
  const existing = schedulerByDb.get(reaDb);
  if (existing !== undefined) {
    return existing;
  }
  const db = reaDb.db;
  const cache: SchedulerCache = {
    listLogicals: db.prepare(
      "SELECT id, canonical_key, origin, scc_id, topo_wave, is_cycle FROM logical_functions WHERE project_id = ? ORDER BY canonical_key",
    ),
    listInstances: db.prepare(
      `SELECT lm.logical_function_id AS logical_function_id, fi.binary_id AS binary_id,
              fi.address AS address, fi.is_external AS is_external, fi.is_thunk AS is_thunk
       FROM logical_members lm
       JOIN function_instances fi
         ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       WHERE lm.project_id = ? ORDER BY lm.logical_function_id, fi.binary_id, fi.address`,
    ),
    listCallEdges: db.prepare(
      "SELECT binary_id, caller_address, callee_address FROM call_edges ORDER BY binary_id, caller_address, callee_address",
    ),
    listApprovedLogicalIds: db.prepare(
      `SELECT DISTINCT logical_function_id FROM symbols
       WHERE project_id = ? AND source = 'prepass' AND confidence >= 1.0`,
    ),
    getSymbolByLogical: db.prepare(
      "SELECT * FROM symbols WHERE project_id = ? AND logical_function_id = ? AND kind = 'function'",
    ),
    listCards: db.prepare(
      "SELECT id, project_id, logical_function_id, stage, status, infra_retry_count FROM cards WHERE project_id = ? ORDER BY logical_function_id, stage",
    ),
    updateLogicalWave: db.prepare(
      "UPDATE logical_functions SET scc_id = ?, topo_wave = ?, is_cycle = ? WHERE id = ?",
    ),
    updateCardStatus: db.prepare("UPDATE cards SET status = ?, updated_at = ? WHERE id = ?"),
    updateCardStatusResetInfra: db.prepare(
      "UPDATE cards SET status = ?, infra_retry_count = 0, updated_at = ? WHERE id = ?",
    ),
    updateCardStatusWithNote: db.prepare(
      "UPDATE cards SET status = ?, reviewer_note = ?, updated_at = ? WHERE id = ?",
    ),
    countInProgress: db.prepare(
      "SELECT COUNT(*) AS n FROM cards WHERE project_id = ? AND status = 'in_progress'",
    ),
  };
  schedulerByDb.set(reaDb, cache);
  return cache;
}

/** All logical functions of a project (canonical-key order). */
export function listLogicalsByProject(reaDb: ReaDb, projectId: string): SchedulerLogicalRow[] {
  return schedulerCacheFor(reaDb).listLogicals.all(projectId) as SchedulerLogicalRow[];
}

/**
 * All member instances of a project with external/thunk flags, ordered by
 * logical, binary, address. The scheduler derives the per-binary node set
 * (internal vs excluded) and member→logical maps from this one scan.
 */
export function listInstancesByProject(reaDb: ReaDb, projectId: string): SchedulerInstanceRow[] {
  return schedulerCacheFor(reaDb).listInstances.all(projectId) as SchedulerInstanceRow[];
}

/** All stored call edges (every binary), ordered by binary/caller/callee. */
export function listAllCallEdges(reaDb: ReaDb): SchedulerEdgeRow[] {
  return schedulerCacheFor(reaDb).listCallEdges.all() as SchedulerEdgeRow[];
}

/**
 * Logical ids counted as approved by the D22 auto-resolve rule:
 * `symbols(source='prepass', confidence >= 1.0)` (per spec dispatch
 * "auto-resolved/prepass symbols count approved").
 */
export function listPrepassApprovedLogicalIds(reaDb: ReaDb, projectId: string): string[] {
  const rows = schedulerCacheFor(reaDb).listApprovedLogicalIds.all(projectId) as Array<{
    logical_function_id: string;
  }>;
  return rows.map((r) => r.logical_function_id);
}

/** All cards of a project (logical, stage order) with their state. */
export function listCardsByProject(reaDb: ReaDb, projectId: string): SchedulerCardRow[] {
  return schedulerCacheFor(reaDb).listCards.all(projectId) as SchedulerCardRow[];
}

/** Persist computed Tarjan metadata on one logical (scc/wave/is_cycle). */
export function updateLogicalWaveMetadata(
  reaDb: ReaDb,
  logicalId: string,
  sccId: number,
  topoWave: number,
  isCycle: number,
): void {
  schedulerCacheFor(reaDb).updateLogicalWave.run(sccId, topoWave, isCycle, logicalId);
}

/** Set one card's status + `updated_at` (runs the caller's transition check first). */
export function updateCardStatus(
  reaDb: ReaDb,
  cardId: string,
  status: string,
  updatedAt: string,
): void {
  schedulerCacheFor(reaDb).updateCardStatus.run(status, updatedAt, cardId);
}

/**
 * Set one card's status + `updated_at` and clear `infra_retry_count`
 * (the §6.2 `parked→ready` human-reset rule).
 */
export function updateCardStatusResetInfra(
  reaDb: ReaDb,
  cardId: string,
  status: string,
  updatedAt: string,
): void {
  schedulerCacheFor(reaDb).updateCardStatusResetInfra.run(status, updatedAt, cardId);
}

/**
 * Set one card's status + `reviewer_note` + `updated_at` (the §6.2
 * `in_review→ready` reject path; note required by `transitionCard`).
 */
export function updateCardStatusWithNote(
  reaDb: ReaDb,
  cardId: string,
  status: string,
  reviewerNote: string,
  updatedAt: string,
): void {
  schedulerCacheFor(reaDb).updateCardStatusWithNote.run(status, reviewerNote, updatedAt, cardId);
}

/**
 * The function symbol row for one logical (PR1 #18 snapshot source), or
 * `null` when none/cardless. Append-only scheduler block.
 */
export function getSymbolByLogical(
  reaDb: ReaDb,
  projectId: string,
  logicalFunctionId: string,
): SymbolRow | null {
  return (
    (schedulerCacheFor(reaDb).getSymbolByLogical.get(
      projectId,
      logicalFunctionId,
    ) as SymbolRow | null) ?? null
  );
}

/** Count `in_progress` cards of a project (the D10 concurrency guard input). */
export function countCardsInProgress(reaDb: ReaDb, projectId: string): number {
  const row = schedulerCacheFor(reaDb).countInProgress.get(projectId) as { n: number };
  return row.n;
}
