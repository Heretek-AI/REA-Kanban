import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * REA-Kanban SQLite layer (spec §6.2 / §7 M2).
 *
 * Canonical row types mirror the STRICT schema in `schema.sql` exactly:
 * column names and nullability come from the DDL, not from invention.
 * `bun:sqlite` returns numbers for INTEGER/REAL, strings for TEXT, and
 * `null` for NULL — matching these interfaces.
 */

/** Row of the `projects` table. */
export interface ProjectRow {
  id: string;
  name: string;
  target_repo_path: string;
  target_language: string;
  created_at: string;
}

/** Row of the `binaries` table. */
export interface BinaryRow {
  id: string;
  project_id: string;
  platform: string;
  source_path: string;
  sha256: string;
  image_base: string;
  imported_at: string;
}

/** Row of the `function_instances` table. */
export interface FunctionInstanceRow {
  binary_id: string;
  address: string;
  ghidra_name: string;
  go_symbol: string | null;
  is_external: number;
  is_thunk: number;
  size_bytes: number;
  decompiled_c: string;
  disassembly: string;
  strings_json: string;
}

/** Row of the `logical_functions` table. */
export interface LogicalFunctionRow {
  id: string;
  project_id: string;
  canonical_key: string;
  display_name: string;
  origin: string;
  scc_id: number;
  topo_wave: number;
  is_cycle: number;
}

/** Row of the `logical_members` table. */
export interface LogicalMemberRow {
  project_id: string;
  logical_function_id: string;
  binary_id: string;
  address: string;
}

/** Row of the `call_edges` table. */
export interface CallEdgeRow {
  binary_id: string;
  caller_address: string;
  callee_address: string;
}

/** Row of the `cards` table. */
export interface CardRow {
  id: string;
  project_id: string;
  logical_function_id: string;
  stage: number;
  status: string;
  assigned_agent: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  report_depth: string;
  attempt_count: number;
  infra_retry_count: number;
  retry_limit: number;
  last_gate_json: string | null;
  reviewer_note: string | null;
  updated_at: string;
}

/** Row of the `symbols` table. */
export interface SymbolRow {
  project_id: string;
  logical_function_id: string;
  kind: string;
  canonical_name: string;
  c_signature: string;
  summary: string;
  confidence: number;
  source: string;
  version: number;
  approved_by_card_id: string | null;
  updated_at: string;
}

/** Row of the `symbol_proposals` table. */
export interface SymbolProposalRow {
  id: string;
  card_id: string;
  project_id: string;
  logical_function_id: string;
  kind: string;
  proposed_name: string;
  c_signature: string;
  summary: string;
  algorithm_notes: string;
  types_json: string;
  evidence_json: string;
  confidence: number;
  status: string;
  conflict_reason: string | null;
  created_at: string;
}

/** Row of the `task_attempts` table. */
export interface TaskAttemptRow {
  id: string;
  card_id: string;
  attempt_no: number;
  agent: string;
  started_at: string;
  finished_at: string | null;
  exit_code: number | null;
  gate_json: string | null;
  log_path: string | null;
  failure_class: string | null;
}

/** Row of the `diff_comments` table. */
export interface DiffCommentRow {
  id: string;
  card_id: string;
  attempt_no: number;
  file_path: string;
  line_no: number;
  body: string;
  created_at: string;
  consumed_at: string | null;
}

/** Row of the `obligations` table. */
export interface ObligationRow {
  id: string;
  card_id: string;
  kind: string;
  status: string;
  detail_json: string;
  owner_sha256: string | null;
  updated_at: string;
}

/**
 * Handle returned by {@link openDatabase}: the raw `bun:sqlite` Database
 * plus the transactional helpers every write path must use.
 */
export interface ReaDb {
  /** Underlying `bun:sqlite` database handle. */
  db: Database;
  /**
   * Run `fn` inside `BEGIN IMMEDIATE` … COMMIT, rolling back on any throw.
   * Explicit wrapper (not `db.transaction(fn).immediate()`) so the rollback
   * guarantee is visible at this seam and nested misuse fails loudly via
   * SQLite's own "cannot start a transaction within a transaction" error.
   */
  immediateTransaction<T>(fn: () => T): T;
  /** Close the underlying database. Safe to call exactly once per open. */
  close(): void;
}

/** Schema DDL loaded once from the sibling `schema.sql` (spec §6.2 verbatim). */
const SCHEMA_SQL = readFileSync(join(import.meta.dir, "schema.sql"), "utf8");

/**
 * Open (creating if needed) the REA-Kanban board database at `dbPath`.
 *
 * Applies, in order: `journal_mode=WAL`, `foreign_keys=ON`,
 * `busy_timeout=5000`, then the idempotent §6.2 schema. Safe to reopen the
 * same file: every statement is `IF NOT EXISTS`.
 */
export function openDatabase(dbPath: string): ReaDb {
  // bun:sqlite cannot create a missing parent directory (PR1 #28) — the
  // CLI/server pass `<dataDir>/board.db`; a fresh data dir must just work.
  // `:memory:` has no parent directory to create.
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.run("PRAGMA journal_mode=WAL;");
  db.run("PRAGMA foreign_keys=ON;");
  db.run("PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA_SQL);

  function immediateTransaction<T>(fn: () => T): T {
    db.run("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.run("COMMIT");
      return result;
    } catch (error) {
      db.run("ROLLBACK");
      throw error;
    }
  }

  function close(): void {
    db.close();
  }

  return { db, immediateTransaction, close };
}

/**
 * Standalone close helper for callers holding only a `ReaDb` handle
 * (equivalent to `reaDb.close()`; provided for symmetry with openDatabase).
 */
export function closeDatabase(reaDb: ReaDb): void {
  reaDb.close();
}
