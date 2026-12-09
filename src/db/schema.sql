-- REA-Kanban canonical schema. Source: implementation_prompt.md §6.2
-- (verbatim DDL; header comment only added). Do not improvise columns here —
-- change the spec first. Applied idempotently (IF NOT EXISTS) by
-- src/db/client.ts on every openDatabase() call.

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  target_repo_path TEXT NOT NULL,
  target_language TEXT NOT NULL CHECK (target_language IN ('go','c','cpp','rust','gdscript','python','typescript','none')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS binaries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,               -- e.g. 'linux-amd64', 'windows-amd64'
  source_path TEXT NOT NULL, sha256 TEXT NOT NULL,
  image_base TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL,
  UNIQUE (project_id, platform)
) STRICT;

CREATE TABLE IF NOT EXISTS function_instances (
  binary_id TEXT NOT NULL REFERENCES binaries(id) ON DELETE CASCADE,
  address TEXT NOT NULL,                -- canonical lowercase '0x…' per binary
  ghidra_name TEXT NOT NULL,
  go_symbol TEXT,                       -- stable Go path if REA/Ghidra exposes it
  is_external INTEGER NOT NULL DEFAULT 0 CHECK (is_external IN (0,1)),
  is_thunk INTEGER NOT NULL DEFAULT 0 CHECK (is_thunk IN (0,1)),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  decompiled_c TEXT NOT NULL DEFAULT '',
  disassembly TEXT NOT NULL DEFAULT '',
  strings_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (binary_id, address)
) STRICT;

CREATE TABLE IF NOT EXISTS logical_functions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  canonical_key TEXT NOT NULL,          -- Go symbol path when available, else 'instance:<binary>:<addr>'
  display_name TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'own' CHECK (origin IN ('own','stdlib','runtime','vendor')),
  -- 'own' => cards are created (D6); stdlib/runtime/vendor with a recovered
  -- signature are auto-resolved at import with NO cards (D22).
  scc_id INTEGER NOT NULL DEFAULT -1,
  topo_wave INTEGER NOT NULL DEFAULT -1,  -- metadata only (D8)
  is_cycle INTEGER NOT NULL DEFAULT 0 CHECK (is_cycle IN (0,1)),
  UNIQUE (project_id, canonical_key)
) STRICT;

CREATE TABLE IF NOT EXISTS logical_members (
  project_id TEXT NOT NULL,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  binary_id TEXT NOT NULL, address TEXT NOT NULL,
  PRIMARY KEY (project_id, logical_function_id, binary_id, address),
  FOREIGN KEY (binary_id, address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS call_edges (
  binary_id TEXT NOT NULL,
  caller_address TEXT NOT NULL, callee_address TEXT NOT NULL,
  PRIMARY KEY (binary_id, caller_address, callee_address),
  FOREIGN KEY (binary_id, caller_address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE,
  FOREIGN KEY (binary_id, callee_address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  stage INTEGER NOT NULL CHECK (stage IN (1,2)),
  status TEXT NOT NULL CHECK (status IN ('blocked','ready','in_progress','gate_failed','in_review','approved','stale','parked')),
  assigned_agent TEXT, worktree_path TEXT, branch_name TEXT,
  report_depth TEXT NOT NULL DEFAULT 'full' CHECK (report_depth IN ('full','deep')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  infra_retry_count INTEGER NOT NULL DEFAULT 0,
  retry_limit INTEGER NOT NULL DEFAULT 5,
  last_gate_json TEXT, reviewer_note TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, logical_function_id, stage)
) STRICT;

CREATE TABLE IF NOT EXISTS symbols (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('function','global','struct','enum')),
  canonical_name TEXT NOT NULL,
  c_signature TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
  -- confidence is COMPUTED by the registry from evidence anchors x source
  -- factor (D23), never trusted from the agent. source='prepass' rows are
  -- deterministic pclntab recoveries (D22), approved_by_card_id NULL.
  confidence REAL NOT NULL DEFAULT 0.0,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','prepass')),
  version INTEGER NOT NULL DEFAULT 1,
  approved_by_card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, logical_function_id, kind),
  UNIQUE (project_id, kind, canonical_name)
) STRICT;

CREATE TABLE IF NOT EXISTS symbol_proposals (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('function','global','struct','enum')),
  proposed_name TEXT NOT NULL, c_signature TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '', algorithm_notes TEXT NOT NULL DEFAULT '',
  types_json TEXT NOT NULL DEFAULT '{}',
  -- evidence_json: anchor contract (D23) — every claim carries
  -- {binary_sha256, address, disasm_offset|string_xref|rtype_va}; the registry
  -- mechanically resolves each anchor against the stored dump before
  -- in_review. Unresolvable anchors => failure_class='code', no LLM judge.
  evidence_json TEXT NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL DEFAULT 0.0,  -- agent-advisory only; registry recomputes
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','conflict')),
  conflict_reason TEXT, created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS task_attempts (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL, agent TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT,
  exit_code INTEGER, gate_json TEXT, log_path TEXT,
  failure_class TEXT CHECK (failure_class IN ('infra','code',NULL)),
  UNIQUE (card_id, attempt_no)
) STRICT;

CREATE TABLE IF NOT EXISTS diff_comments (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL, line_no INTEGER NOT NULL,
  body TEXT NOT NULL, created_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS obligations (
  -- Finite per-card claim ledger (D23). A card is approval-ready only when
  -- every required obligation is 'satisfied'; fail/unknown/unsupported/
  -- skipped NEVER aggregate to pass. Approve requires all-satisfied or an
  -- explicit recorded override.
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('name','signature','evidence_anchors','oracle_cases')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','satisfied','failed','unknown','unsupported','skipped')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  -- owner_sha256 binds the obligation to exact candidate/harness/corpus
  -- digests; any digest change makes prior satisfaction inapplicable.
  owner_sha256 TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (card_id, kind)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_cards_project_status ON cards(project_id, status);
CREATE INDEX IF NOT EXISTS idx_edges_callee ON call_edges(binary_id, callee_address);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(project_id, kind, canonical_name);
CREATE INDEX IF NOT EXISTS idx_members_logical ON logical_members(project_id, logical_function_id);
