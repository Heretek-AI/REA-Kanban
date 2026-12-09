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
         decompiled_c = excluded.decompiled_c,
         disassembly = excluded.disassembly,
         strings_json = excluded.strings_json`,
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
