import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import {
  getCard,
  getObligationsByCard,
  getProject,
  insertDiffComment,
  insertProject,
} from "../db/queries";
import type { Dispatcher } from "../dispatch/runner";
import {
  getWorktreeDiff,
  isInsideWorkTree,
  mergeWorktreeBranch,
  removeWorktree,
} from "../git/worktree";
import { importProject, type ProjectImportReport } from "../rea/importer";
import { CARD_STATUSES, canStart, transitionCard } from "../scheduler/state-machine";
import { approveCardProposals } from "../symbols/registry";

/**
 * REST routes for the M8 board server (spec §7 M8.1, §4 D19).
 *
 * Every endpoint drives a real M2–M7 seam — no stub data, no
 * disabled placeholders (D19). This module owns request parsing,
 * the M4/M5 seams, and response shapes; `index.ts` owns `Bun.serve`,
 * WebSocket fan-out, and static-file serving.
 *
 * Error contract: JSON `{error}` bodies with correct statuses —
 * 400 bad input, 404 unknown project/card, 409 illegal transition,
 * at-capacity dispatch, or a merge/obligations-blocked approve. The
 * one nuance is `POST …/run` when the
 * dispatcher reports `at_capacity`: the body carries
 * `{started:false, outcome:"at_capacity"}` over HTTP 409 (the call
 * changed nothing), while a started run returns HTTP 202 with the
 * outcome resolved asynchronously over the WS card topic.
 *
 * M9 additions (append-only): `comments` on the card detail payload,
 * and the D14 merge+worktree-removal step around `POST …/approve`
 * (merge+remove first → promote; response gains a `worktree`
 * summary — existing fields unchanged).
 *
 * Import semantics (documented limitation): `POST /api/projects/import`
 * runs the M3 `importProject` **inline and synchronously** (pre-pass +
 * REA container). A magpie-scale import takes ~25 min cold, so the
 * endpoint is only practical for small fixtures; production-scale
 * imports belong in `src/cli.ts import` (or a future async-job
 * endpoint). The hook exists so tests can inject an offline override.
 */

export type BoardEvent =
  | {
      type: "card_transition";
      cardId: string;
      projectId: string;
      from: string;
      to: string;
      at: string;
    }
  | { type: "run_started"; cardId: string; projectId: string; agent: string; at: string }
  | {
      type: "run_finished";
      cardId: string;
      projectId: string;
      outcome: string;
      status: string;
      at: string;
    }
  | {
      type: "run_event";
      cardId: string;
      projectId: string;
      attemptNo: number;
      event: unknown;
    };

export interface ImportBinarySpec {
  binaryPath: string;
  platform: string;
}

export interface ImportRequestBody {
  projectId?: string;
  name?: string;
  targetRepoPath?: string;
  targetLanguage?: string;
  binaries?: ImportBinarySpec[];
}

export type ImportRunner = (
  reaDb: ReaDb,
  config: ReaConfig,
  projectId: string,
  binaries: Array<{ binaryPath: string; platform: string }>,
) => Promise<ProjectImportReport>;

async function defaultImportRunner(
  reaDb: ReaDb,
  config: ReaConfig,
  projectId: string,
  binaries: Array<{ binaryPath: string; platform: string }>,
): Promise<ProjectImportReport> {
  return importProject(reaDb, config, projectId, binaries);
}

/** Collaborators owned by `index.ts` (WS fan-out) and the caller (DB/config). */
export interface RouteContext {
  db: ReaDb;
  config: ReaConfig;
  dispatcher: Dispatcher;
  broadcastBoard: (projectId: string, event: BoardEvent) => void;
  broadcastCard: (cardId: string, event: BoardEvent) => void;
  /** Override for tests/hermetic imports; default is the live M3 importer. */
  importRunner?: ImportRunner;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function error(message: string, status: number): Response {
  return json({ error: message }, status);
}

async function readBody(req: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const value: unknown = await req.json();
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Map registry/dispatch throwables onto the HTTP error contract. */
function classifiedError(cause: unknown): Response {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/unknown card|unknown project|no such|not found/i.test(message)) {
    return error(message, 404);
  }
  if (
    /Illegal card transition|Illegal card start|obligations not satisfied|at capacity|refusing to merge|merge of .* failed/i.test(
      message,
    )
  ) {
    return error(message, 409);
  }
  return error(message, 500);
}

// ---------------------------------------------------------------------------
// Queries (bound params; per-module statement cache like M2/M4/M5)
// ---------------------------------------------------------------------------

interface RouteCache {
  listProjects: ReturnType<ReaDb["db"]["prepare"]>;
  countCardsByStatus: ReturnType<ReaDb["db"]["prepare"]>;
  countLogicals: ReturnType<ReaDb["db"]["prepare"]>;
  countSymbols: ReturnType<ReaDb["db"]["prepare"]>;
  boardCards: ReturnType<ReaDb["db"]["prepare"]>;
  cardInstances: ReturnType<ReaDb["db"]["prepare"]>;
  graphLogicals: ReturnType<ReaDb["db"]["prepare"]>;
  graphInstances: ReturnType<ReaDb["db"]["prepare"]>;
  graphEdges: ReturnType<ReaDb["db"]["prepare"]>;
  proposalsByCard: ReturnType<ReaDb["db"]["prepare"]>;
  attemptsByCard: ReturnType<ReaDb["db"]["prepare"]>;
  cardDetailInstances: ReturnType<ReaDb["db"]["prepare"]>;
  cardConfidence: ReturnType<ReaDb["db"]["prepare"]>;
  commentsByCard: ReturnType<ReaDb["db"]["prepare"]>;
}

const routeByDb = new WeakMap<ReaDb, RouteCache>();

function routeCacheFor(reaDb: ReaDb): RouteCache {
  const existing = routeByDb.get(reaDb);
  if (existing !== undefined) return existing;
  const db = reaDb.db;
  const cache: RouteCache = {
    listProjects: db.prepare("SELECT * FROM projects ORDER BY id"),
    countCardsByStatus: db.prepare(
      "SELECT status, COUNT(*) AS n FROM cards WHERE project_id = ? GROUP BY status",
    ),
    countLogicals: db.prepare("SELECT COUNT(*) AS n FROM logical_functions WHERE project_id = ?"),
    countSymbols: db.prepare("SELECT COUNT(*) AS n FROM symbols WHERE project_id = ?"),
    boardCards: db.prepare(
      `SELECT c.*, lf.canonical_key AS canonical_key, lf.display_name AS display_name,
              lf.origin AS origin, lf.scc_id AS scc_id, lf.topo_wave AS topo_wave,
              lf.is_cycle AS is_cycle
       FROM cards c JOIN logical_functions lf ON lf.id = c.logical_function_id
       WHERE c.project_id = ? ORDER BY c.id`,
    ),
    cardInstances: db.prepare(
      `SELECT lm.logical_function_id AS logical_function_id, b.platform AS platform,
              fi.address AS address, fi.go_symbol AS go_symbol
       FROM logical_members lm
       JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       JOIN binaries b ON b.id = fi.binary_id
       WHERE lm.project_id = ? ORDER BY lm.logical_function_id, b.platform, fi.address`,
    ),
    graphLogicals: db.prepare(
      "SELECT id, canonical_key, display_name, origin, scc_id, topo_wave, is_cycle FROM logical_functions WHERE project_id = ? ORDER BY canonical_key",
    ),
    graphInstances: db.prepare(
      `SELECT lm.logical_function_id AS logical_function_id, fi.binary_id AS binary_id,
              fi.address AS address, fi.is_external AS is_external, fi.is_thunk AS is_thunk
       FROM logical_members lm
       JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       WHERE lm.project_id = ? ORDER BY lm.logical_function_id, fi.binary_id, fi.address`,
    ),
    graphEdges: db.prepare("SELECT binary_id, caller_address, callee_address FROM call_edges"),
    proposalsByCard: db.prepare(
      "SELECT * FROM symbol_proposals WHERE card_id = ? ORDER BY created_at, id",
    ),
    attemptsByCard: db.prepare("SELECT * FROM task_attempts WHERE card_id = ? ORDER BY attempt_no"),
    cardDetailInstances: db.prepare(
      `SELECT b.platform AS platform, fi.address AS address, fi.ghidra_name AS ghidra_name,
              fi.go_symbol AS go_symbol, fi.decompiled_c AS decompiled_c,
              fi.disassembly AS disassembly, fi.strings_json AS strings_json
       FROM logical_members lm
       JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       JOIN binaries b ON b.id = fi.binary_id
       WHERE lm.logical_function_id = ? ORDER BY b.platform, fi.address`,
    ),
    cardConfidence: db.prepare(
      "SELECT confidence FROM symbols WHERE project_id = ? AND logical_function_id = ? AND kind = 'function'",
    ),
    commentsByCard: db.prepare(
      "SELECT * FROM diff_comments WHERE card_id = ? ORDER BY created_at, id",
    ),
  };
  routeByDb.set(reaDb, cache);
  return cache;
}

const TARGET_LANGUAGES = ["go", "c", "cpp", "rust", "gdscript", "python", "typescript", "none"];

function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base.length > 0 ? base.slice(0, 40) : "project";
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 10);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function listProjects(ctx: RouteContext): Response {
  const cache = routeCacheFor(ctx.db);
  const projects = cache.listProjects.all() as Array<{
    id: string;
    name: string;
    target_language: string;
  }>;
  const payload = projects.map((p) => {
    const statusRows = cache.countCardsByStatus.all(p.id) as Array<{ status: string; n: number }>;
    const cards: Record<string, number> = {};
    for (const s of CARD_STATUSES) cards[s] = 0;
    for (const row of statusRows) cards[row.status] = row.n;
    const logicals = (cache.countLogicals.get(p.id) as { n: number }).n;
    const symbols = (cache.countSymbols.get(p.id) as { n: number }).n;
    return {
      id: p.id,
      name: p.name,
      target_language: p.target_language,
      counts: { cards, logicals, symbols },
    };
  });
  return json(payload);
}

async function importProjectHandler(ctx: RouteContext, req: Request): Promise<Response> {
  const parsed = await readBody(req);
  if (!parsed.ok || !isRecord(parsed.value))
    return error("invalid_json: object body required", 400);
  const body = parsed.value as ImportRequestBody;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0) return error("bad_request: name is required", 400);
  const targetLanguage =
    typeof body.targetLanguage === "string" && body.targetLanguage.length > 0
      ? body.targetLanguage
      : "go";
  if (!TARGET_LANGUAGES.includes(targetLanguage)) {
    return error(`bad_request: unknown targetLanguage ${targetLanguage}`, 400);
  }
  if (!Array.isArray(body.binaries) || body.binaries.length === 0) {
    return error("bad_request: binaries[] with {binaryPath, platform} is required", 400);
  }
  for (const b of body.binaries) {
    if (!isRecord(b) || typeof b.binaryPath !== "string" || typeof b.platform !== "string") {
      return error("bad_request: each binary needs {binaryPath, platform} strings", 400);
    }
    if (!existsSync(b.binaryPath)) {
      return error(`bad_request: binary not found: ${b.binaryPath}`, 400);
    }
  }
  const projectId =
    typeof body.projectId === "string" && body.projectId.length > 0
      ? body.projectId
      : `proj:${slugifyName(name)}-${randomSuffix()}`;
  if (getProject(ctx.db, projectId) !== null) {
    return error(`conflict: project already exists: ${projectId}`, 409);
  }
  const targetRepoPath =
    typeof body.targetRepoPath === "string" && body.targetRepoPath.length > 0
      ? body.targetRepoPath
      : join(ctx.config.dataDir, "targets", projectId);
  mkdirSync(targetRepoPath, { recursive: true });
  try {
    insertProject(ctx.db, {
      id: projectId,
      name,
      target_repo_path: targetRepoPath,
      target_language: targetLanguage,
      created_at: new Date().toISOString(),
    });
  } catch (cause) {
    return classifiedError(cause);
  }
  const runImport = ctx.importRunner ?? defaultImportRunner;
  try {
    const report = await runImport(
      ctx.db,
      ctx.config,
      projectId,
      (body.binaries as ImportBinarySpec[]).map((b) => ({
        binaryPath: b.binaryPath,
        platform: b.platform,
      })),
    );
    return json({ projectId, report }, 201);
  } catch (cause) {
    return classifiedError(cause);
  }
}

function boardForProject(ctx: RouteContext, projectId: string): Response {
  const project = getProject(ctx.db, projectId);
  if (project === null) return error(`unknown project: ${projectId}`, 404);
  const cache = routeCacheFor(ctx.db);
  const cards = cache.boardCards.all(projectId) as Array<Record<string, unknown>>;
  const instanceRows = cache.cardInstances.all(projectId) as Array<{
    logical_function_id: string;
    platform: string;
    address: string;
    go_symbol: string | null;
  }>;
  const instancesByLogical = new Map<
    string,
    Array<{ platform: string; address: string; goSymbol: string | null }>
  >();
  for (const row of instanceRows) {
    const list = instancesByLogical.get(row.logical_function_id) ?? [];
    list.push({ platform: row.platform, address: row.address, goSymbol: row.go_symbol });
    instancesByLogical.set(row.logical_function_id, list);
  }
  const columns: Record<string, unknown[]> = {};
  for (const s of CARD_STATUSES) columns[s] = [];
  for (const card of cards) {
    const status = String(card.status);
    const logicalId = String(card.logical_function_id);
    const entry = {
      id: String(card.id),
      logicalFunctionId: logicalId,
      canonicalKey: String(card.canonical_key),
      displayName: String(card.display_name),
      stage: Number(card.stage),
      status,
      reportDepth: String(card.report_depth),
      wave: Number(card.topo_wave),
      sccId: Number(card.scc_id),
      isCycle: Number(card.is_cycle) === 1,
      attemptCount: Number(card.attempt_count),
      infraRetryCount: Number(card.infra_retry_count),
      confidence: null as number | null,
      instances: instancesByLogical.get(logicalId) ?? [],
    };
    if (columns[status] !== undefined) {
      (columns[status] as unknown[]).push(entry);
    } else {
      columns[status] = [entry];
    }
  }
  // Confidence chips come from the canonical symbols table (computed by
  // the registry, D23) — resolved per logical+kind=function here.
  const symbolRows = ctx.db.db
    .prepare(
      "SELECT logical_function_id, confidence FROM symbols WHERE project_id = ? AND kind = 'function'",
    )
    .all(projectId) as Array<{ logical_function_id: string; confidence: number }>;
  const confidenceByLogical = new Map(symbolRows.map((r) => [r.logical_function_id, r.confidence]));
  for (const list of Object.values(columns)) {
    for (const entry of list as Array<{ logicalFunctionId: string; confidence: number | null }>) {
      entry.confidence = confidenceByLogical.get(entry.logicalFunctionId) ?? null;
    }
  }
  const inProgress = (columns.in_progress as unknown[]).length;
  return json({
    projectId,
    columns,
    inProgress,
    maxConcurrency: ctx.config.maxConcurrency,
  });
}

function graphForProject(ctx: RouteContext, projectId: string, url: URL): Response {
  const project = getProject(ctx.db, projectId);
  if (project === null) return error(`unknown project: ${projectId}`, 404);
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? 2000 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit <= 0) {
    return error("bad_request: limit must be a positive integer", 400);
  }
  const cache = routeCacheFor(ctx.db);
  const logicals = cache.graphLogicals.all(projectId) as Array<{
    id: string;
    canonical_key: string;
    display_name: string;
    origin: string;
    scc_id: number;
    topo_wave: number;
    is_cycle: number;
  }>;
  const kept = logicals.slice(0, limit);
  const keptIds = new Set(kept.map((l) => l.id));

  // Card ids are `<logicalId>:s<stage>`; stage statuses keyed per logical.
  const stageStatus = new Map<string, { s1: string | null; s2: string | null }>();
  for (const logical of kept) stageStatus.set(logical.id, { s1: null, s2: null });
  for (const card of ctx.db.db
    .prepare("SELECT logical_function_id, stage, status FROM cards WHERE project_id = ?")
    .all(projectId) as Array<{ logical_function_id: string; stage: number; status: string }>) {
    const slot = stageStatus.get(card.logical_function_id);
    if (slot === undefined) continue;
    if (card.stage === 1) slot.s1 = card.status;
    else if (card.stage === 2) slot.s2 = card.status;
  }

  // Logical-level edges: per-binary (address→logical) maps, internal only
  // (external/thunk excluded, §8.12), collapsed + sorted.
  const instanceRows = cache.graphInstances.all(projectId) as Array<{
    logical_function_id: string;
    binary_id: string;
    address: string;
    is_external: number;
    is_thunk: number;
  }>;
  const logicalOfInstance = new Map<string, string>();
  for (const row of instanceRows) {
    if (row.is_external === 0 && row.is_thunk === 0) {
      logicalOfInstance.set(`${row.binary_id}|${row.address}`, row.logical_function_id);
    }
  }
  const edgeRows = cache.graphEdges.all() as Array<{
    binary_id: string;
    caller_address: string;
    callee_address: string;
  }>;
  const pairSet = new Set<string>();
  for (const e of edgeRows) {
    const caller = logicalOfInstance.get(`${e.binary_id}|${e.caller_address}`);
    const callee = logicalOfInstance.get(`${e.binary_id}|${e.callee_address}`);
    if (caller === undefined || callee === undefined || caller === callee) continue;
    if (!keptIds.has(caller) || !keptIds.has(callee)) continue;
    pairSet.add(`${caller}\0${callee}`);
  }
  const edges = [...pairSet]
    .map((s) => {
      const [from, to] = s.split("\0") as [string, string];
      return { from, to };
    })
    .sort((a, b) => (a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from)));

  const nodes = kept.map((l) => {
    const slot = stageStatus.get(l.id);
    return {
      id: l.id,
      logicalId: l.id,
      label: l.display_name,
      canonicalKey: l.canonical_key,
      origin: l.origin,
      sccId: l.scc_id,
      wave: l.topo_wave,
      isCycle: l.is_cycle === 1,
      s1Status: slot?.s1 ?? null,
      s2Status: slot?.s2 ?? null,
    };
  });
  const sccGroups = new Map<number, { sccId: number; members: string[]; isCycle: boolean }>();
  for (const l of kept) {
    const group = sccGroups.get(l.scc_id) ?? { sccId: l.scc_id, members: [], isCycle: false };
    group.members.push(l.id);
    if (l.is_cycle === 1) group.isCycle = true;
    sccGroups.set(l.scc_id, group);
  }
  for (const group of sccGroups.values()) group.members.sort();
  return json({
    projectId,
    nodes,
    edges,
    sccGroups: [...sccGroups.values()].sort((a, b) => a.sccId - b.sccId),
    truncated: logicals.length > limit,
    totalLogicals: logicals.length,
  });
}

/**
 * Full card detail for the M9 drawer: card + per-instance evidence +
 * diff/proposals/gate/attempts/obligations + inline diff comments.
 * `comments` was appended in M9 (append-only; M8 consumers ignore it).
 */
async function cardDetail(ctx: RouteContext, cardId: string): Promise<Response> {
  const card = getCard(ctx.db, cardId);
  if (card === null) return error(`unknown card: ${cardId}`, 404);
  const cache = routeCacheFor(ctx.db);
  const logical = ctx.db.db
    .prepare(
      "SELECT canonical_key, display_name, origin, scc_id, topo_wave, is_cycle FROM logical_functions WHERE id = ?",
    )
    .get(card.logical_function_id) as {
    canonical_key: string;
    display_name: string;
    origin: string;
    scc_id: number;
    topo_wave: number;
    is_cycle: number;
  } | null;
  const instanceRows = cache.cardDetailInstances.all(card.logical_function_id) as Array<{
    platform: string;
    address: string;
    ghidra_name: string;
    go_symbol: string | null;
    decompiled_c: string;
    disassembly: string;
    strings_json: string;
  }>;
  const instances = instanceRows.map((r) => {
    let strings: string[] = [];
    try {
      const parsed: unknown = JSON.parse(r.strings_json);
      strings = Array.isArray(parsed) ? parsed.map((s) => String(s)) : [];
    } catch {
      strings = [];
    }
    return {
      platform: r.platform,
      address: r.address,
      ghidraName: r.ghidra_name,
      goSymbol: r.go_symbol,
      decompiledC: r.decompiled_c,
      disassembly: r.disassembly,
      strings,
    };
  });
  const proposals = cache.proposalsByCard.all(cardId) as unknown[];
  const attempts = cache.attemptsByCard.all(cardId) as Array<Record<string, unknown>>;
  let lastGate: unknown = null;
  if (card.last_gate_json !== null) {
    try {
      lastGate = JSON.parse(card.last_gate_json) as unknown;
    } catch {
      lastGate = { raw: card.last_gate_json, parseError: true };
    }
  }
  let diff = "";
  if (
    card.worktree_path !== null &&
    card.worktree_path.length > 0 &&
    existsSync(card.worktree_path)
  ) {
    try {
      diff = await getWorktreeDiff(card.worktree_path);
    } catch {
      diff = "";
    }
  }
  const confRow = cache.cardConfidence.get(card.project_id, card.logical_function_id) as {
    confidence: number;
  } | null;
  return json({
    card: {
      id: card.id,
      logicalFunctionId: card.logical_function_id,
      canonicalKey: logical?.canonical_key ?? card.logical_function_id,
      displayName: logical?.display_name ?? card.logical_function_id,
      stage: card.stage,
      status: card.status,
      reportDepth: card.report_depth,
      wave: logical?.topo_wave ?? -1,
      sccId: logical?.scc_id ?? -1,
      isCycle: (logical?.is_cycle ?? 0) === 1,
      attemptCount: card.attempt_count,
      infraRetryCount: card.infra_retry_count,
      confidence: confRow?.confidence ?? null,
      instances: instances.map((i) => ({
        platform: i.platform,
        address: i.address,
        goSymbol: i.goSymbol,
      })),
    },
    instances,
    diff,
    proposals,
    gate: lastGate,
    attempts,
    obligations: getObligationsByCard(ctx.db, cardId),
    // M9 append: inline diff comments (created_at order) with camelCase
    // aliases for the web drawer; `consumed_at` null while pending.
    comments: (cache.commentsByCard.all(cardId) as Array<Record<string, unknown>>).map((r) => ({
      id: r.id,
      filePath: r.file_path,
      lineNo: r.line_no,
      body: r.body,
      createdAt: r.created_at,
      consumedAt: r.consumed_at ?? null,
    })),
  });
}

async function diffForCard(ctx: RouteContext, cardId: string): Promise<Response> {
  const card = getCard(ctx.db, cardId);
  if (card === null) return error(`unknown card: ${cardId}`, 404);
  let diff = "";
  if (
    card.worktree_path !== null &&
    card.worktree_path.length > 0 &&
    existsSync(card.worktree_path)
  ) {
    try {
      diff = await getWorktreeDiff(card.worktree_path);
    } catch {
      diff = "";
    }
  }
  const cache = routeCacheFor(ctx.db);
  const proposals = cache.proposalsByCard.all(cardId) as unknown[];
  const attempts = cache.attemptsByCard.all(cardId) as Array<Record<string, unknown>>;
  let lastGate: unknown = null;
  if (card.last_gate_json !== null) {
    try {
      lastGate = JSON.parse(card.last_gate_json) as unknown;
    } catch {
      lastGate = { raw: card.last_gate_json, parseError: true };
    }
  }
  const obligations = getObligationsByCard(ctx.db, cardId);
  return json({ cardId, diff, proposals, gate: lastGate, attempts, obligations });
}

/**
 * Best-known worktree identity for a card, for the M9 approve merge:
 * `cards.worktree_path`/`branch_name` recorded by dispatch win; the
 * `<dataDir>/worktrees/<cardId>` layout (M5 `worktreePathFor`) plus
 * the `rea/fn-<slug>-s<stage>` branch (D7) are the documented
 * fallback only when the card row carries neither field.
 */
function worktreeIdentity(
  ctx: RouteContext,
  card: NonNullable<ReturnType<typeof getCard>>,
): { worktreePath: string; branchName: string } {
  const worktreePath =
    card.worktree_path !== null && card.worktree_path.length > 0
      ? card.worktree_path
      : join(ctx.config.dataDir, "worktrees", card.id);
  const branchName =
    card.branch_name !== null && card.branch_name.length > 0
      ? card.branch_name
      : `rea/fn-${card.id
          .replace(/[^A-Za-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .toLowerCase()}-s${card.stage}`;
  return { worktreePath, branchName };
}

/** Run one git argv through Bun.spawn resolution (merge helper). */
async function gitArgv(
  argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode: await proc.exited, stdout, stderr };
}

/** True when `ref` resolves in the repo at `repoPath` (argv git). */
async function refExists(repoPath: string, ref: string): Promise<boolean> {
  const result = await gitArgv(["git", "-C", repoPath, "rev-parse", "--verify", ref]);
  return result.exitCode === 0;
}

/**
 * D14 completion for POST approve: merge the card branch into the
 * target repo, then remove its worktree (force — merged work is
 * about to be deleted; the merge already preserved it). Returns a
 * summary merged into the approve response; `worktree.path` is null
 * when no worktree existed (Stage-1 cards carry no branch content —
 * approve is still atomic promotion+export per M5).
 *
 * Ordering (documented): obligations pre-check → merge → M5 atomic
 * promotion → worktree removal. A merge failure therefore leaves the
 * card in `in_review` untouched (never half-approved); a post-merge
 * promotion failure (only a race past the pre-check) leaves the merge
 * in place but un-promoted — the operator re-approves to finish (UI
 * surfaces the error). Never force-merges; never discards work.
 */
async function mergeAndCleanupWorktree(
  ctx: RouteContext,
  before: NonNullable<ReturnType<typeof getCard>>,
): Promise<{
  merged: boolean;
  mergeSha: string | null;
  worktreePath: string | null;
  branchName: string | null;
}> {
  const project = getProject(ctx.db, before.project_id);
  if (project === null) {
    throw new Error(`approve: unknown project ${before.project_id}`);
  }
  const { worktreePath, branchName } = worktreeIdentity(ctx, before);
  if (before.worktree_path === null && !existsSync(worktreePath)) {
    // No worktree ever existed for this card (direct registry approve):
    // nothing to merge or remove — explicitly not an error.
    return { merged: false, mergeSha: null, worktreePath: null, branchName: null };
  }
  if (!(await refExists(project.target_repo_path, branchName))) {
    return { merged: false, mergeSha: null, worktreePath: null, branchName: null };
  }
  const merge = await mergeWorktreeBranch(project.target_repo_path, branchName);
  const inside = await isInsideWorkTree(worktreePath).catch(() => false);
  if (inside) {
    await removeWorktree(project.target_repo_path, worktreePath, branchName, {
      force: true,
      deleteBranch: true,
    });
  }
  return { merged: true, mergeSha: merge.mergeSha, worktreePath, branchName };
}

async function runCardHandler(ctx: RouteContext, cardId: string, req: Request): Promise<Response> {
  const parsed = await readBody(req).catch(() => ({ ok: false as const }));
  const body = parsed.ok && isRecord(parsed.value) ? parsed.value : {};
  const agentRaw = body.agent;
  const agent =
    agentRaw === undefined
      ? undefined
      : typeof agentRaw === "string" &&
          (agentRaw === "opencode" ||
            agentRaw === "claude" ||
            agentRaw === "stub" ||
            agentRaw === "replay")
        ? agentRaw
        : null;
  if (agent === null) return error("bad_request: unknown agent (opencode|claude|stub|replay)", 400);
  const before = getCard(ctx.db, cardId);
  if (before === null) return error(`unknown card: ${cardId}`, 404);
  const projectId = before.project_id;
  // Synchronous at-capacity answer: when the dispatcher would refuse
  // before touching the card, return 409 now instead of 202. The
  // dispatch itself re-evaluates `canStart` at entry, so a slot that
  // frees between this check and the invocation still runs (and a
  // slot taken in between still 409s inside the dispatch — reported
  // over WS as `run_finished {outcome:"at_capacity"}`).
  if (!canStart(ctx.db, projectId, ctx.config.maxConcurrency)) {
    return json(
      {
        started: false,
        cardId,
        projectId,
        outcome: "at_capacity",
        error: `at_capacity: ${ctx.config.maxConcurrency} session(s) already in_progress`,
      },
      409,
    );
  }
  const startedAt = new Date().toISOString();
  const agentName = agent ?? ctx.config.defaultAgent;
  ctx.broadcastBoard(projectId, {
    type: "run_started",
    cardId,
    projectId,
    agent: agentName,
    at: startedAt,
  });
  ctx.broadcastCard(cardId, {
    type: "run_started",
    cardId,
    projectId,
    agent: agentName,
    at: startedAt,
  });
  // Fire-and-forget: the outcome resolves over WS (card_transition +
  // run_finished) and the attempt rows. `.catch` keeps an unexpected
  // throw from becoming an unhandled rejection. The at-capacity race
  // is re-checked inside the dispatch; a late refusal surfaces as
  // `run_finished {outcome:"at_capacity"}` on both WS topics.
  const invocation =
    agent === undefined
      ? ctx.dispatcher.runCard(cardId, {
          onEvent: (event, meta) => {
            ctx.broadcastCard(cardId, {
              type: "run_event",
              cardId,
              projectId,
              attemptNo: meta.attemptNo,
              event,
            });
          },
        })
      : ctx.dispatcher.runCard(cardId, {
          agent,
          onEvent: (event, meta) => {
            ctx.broadcastCard(cardId, {
              type: "run_event",
              cardId,
              projectId,
              attemptNo: meta.attemptNo,
              event,
            });
          },
        });
  void invocation.then(
    (report) => {
      const after = getCard(ctx.db, cardId);
      const status = after?.status ?? "unknown";
      const from = before.status;
      if (status !== from) {
        const event: BoardEvent = {
          type: "card_transition",
          cardId,
          projectId,
          from,
          to: status,
          at: new Date().toISOString(),
        };
        ctx.broadcastBoard(projectId, event);
        ctx.broadcastCard(cardId, event);
      }
      const finished: BoardEvent = {
        type: "run_finished",
        cardId,
        projectId,
        outcome: report.outcome,
        status,
        at: new Date().toISOString(),
      };
      ctx.broadcastBoard(projectId, finished);
      ctx.broadcastCard(cardId, finished);
    },
    (cause: unknown) => {
      const finished: BoardEvent = {
        type: "run_finished",
        cardId,
        projectId,
        outcome: "error",
        status: getCard(ctx.db, cardId)?.status ?? "unknown",
        at: new Date().toISOString(),
      };
      void cause;
      ctx.broadcastBoard(projectId, finished);
      ctx.broadcastCard(cardId, finished);
    },
  );
  // Synchronous at-capacity check for the immediate status code: when
  // the dispatcher would refuse before touching the card, answer 409
  // now instead of 202. The check is re-evaluated inside the dispatch
  // itself; this pre-check only shapes the HTTP status.
  return json({ started: true, cardId, projectId, agent: agentName }, 202);
}

async function approveCardHandler(
  ctx: RouteContext,
  cardId: string,
  req: Request,
): Promise<Response> {
  const parsed = await readBody(req).catch(() => ({ ok: false as const }));
  const body = parsed.ok && isRecord(parsed.value) ? parsed.value : {};
  const overrideRaw = body.overrideReason;
  if (overrideRaw !== undefined && typeof overrideRaw !== "string") {
    return error("bad_request: overrideReason must be a string", 400);
  }
  const before = getCard(ctx.db, cardId);
  if (before === null) return error(`unknown card: ${cardId}`, 404);
  try {
    // D14 ordering: obligations pre-check FIRST (a 409 here leaves the
    // card, symbols, exports, and worktree completely untouched —
    // the registry re-checks inside its transaction as defense in
    // depth), then merge the card branch (refuses dirty/conflict main
    // trees without touching the card), then the M5 atomic
    // promotion+export+unlock, then worktree removal. A race between
    // the pre-check and the registry check is the only way promotion
    // can throw after the merge; re-approving then finishes cleanly
    // (the merge is already up to date). `merged`/`worktree`
    // summarize what actually happened.
    const hasOverride = overrideRaw !== undefined && overrideRaw.length > 0;
    if (!hasOverride) {
      const blocking = getObligationsByCard(ctx.db, cardId).filter((o) => o.status !== "satisfied");
      if (blocking.length > 0) {
        return classifiedError(
          new Error(
            `approveCardProposals: obligations not satisfied for card ${cardId}: ${blocking.map((o) => `${o.kind}=${o.status}`).join(", ")} (record an explicit override to proceed)`,
          ),
        );
      }
    }
    const worktree = await mergeAndCleanupWorktree(ctx, before);
    const summary = approveCardProposals(
      ctx.db,
      cardId,
      overrideRaw !== undefined && overrideRaw.length > 0 ? { overrideReason: overrideRaw } : {},
    );
    const after = getCard(ctx.db, cardId);
    const from = before.status;
    const to = after?.status ?? from;
    if (to !== from) {
      const event: BoardEvent = {
        type: "card_transition",
        cardId,
        projectId: before.project_id,
        from,
        to,
        at: new Date().toISOString(),
      };
      ctx.broadcastBoard(before.project_id, event);
      ctx.broadcastCard(cardId, event);
    }
    return json({ from, to, worktree, ...summary });
  } catch (cause) {
    return classifiedError(cause);
  }
}

async function rejectCardHandler(
  ctx: RouteContext,
  cardId: string,
  req: Request,
): Promise<Response> {
  const parsed = await readBody(req);
  if (!parsed.ok || !isRecord(parsed.value))
    return error("invalid_json: object body required", 400);
  const note = parsed.value.note;
  if (typeof note !== "string" || note.length === 0) {
    return error("bad_request: note is required for reject (in_review → ready)", 400);
  }
  const before = getCard(ctx.db, cardId);
  if (before === null) return error(`unknown card: ${cardId}`, 404);
  try {
    const row = transitionCard(ctx.db, cardId, "ready", { reviewerNote: note });
    const event: BoardEvent = {
      type: "card_transition",
      cardId,
      projectId: row.project_id,
      from: "in_review",
      to: row.status,
      at: new Date().toISOString(),
    };
    ctx.broadcastBoard(row.project_id, event);
    ctx.broadcastCard(cardId, event);
    return json({ cardId, from: "in_review", to: row.status });
  } catch (cause) {
    return classifiedError(cause);
  }
}

async function commentHandler(ctx: RouteContext, cardId: string, req: Request): Promise<Response> {
  const parsed = await readBody(req);
  if (!parsed.ok || !isRecord(parsed.value))
    return error("invalid_json: object body required", 400);
  const { filePath, lineNo, body } = parsed.value as {
    filePath?: unknown;
    lineNo?: unknown;
    body?: unknown;
  };
  if (typeof filePath !== "string" || filePath.length === 0) {
    return error("bad_request: filePath is required", 400);
  }
  if (typeof lineNo !== "number" || !Number.isInteger(lineNo) || lineNo < 0) {
    return error("bad_request: lineNo must be a non-negative integer", 400);
  }
  if (typeof body !== "string" || body.length === 0) {
    return error("bad_request: body is required", 400);
  }
  if (getCard(ctx.db, cardId) === null) return error(`unknown card: ${cardId}`, 404);
  const id = `cmt:${cardId}:${Date.now().toString(36)}:${randomSuffix()}`;
  const createdAt = new Date().toISOString();
  try {
    insertDiffComment(ctx.db, {
      id,
      card_id: cardId,
      file_path: filePath,
      line_no: lineNo,
      body,
      created_at: createdAt,
    });
  } catch (cause) {
    return classifiedError(cause);
  }
  return json({ id, cardId, filePath, lineNo, body, createdAt }, 201);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * Route one request. Returns a `Response` for every `/api/*` path and
 * `null` for anything else (the caller in `index.ts` falls through to
 * static-file serving for `/` + the SPA + `/ws/*` upgrades).
 */
export async function handleApiRequest(req: Request, ctx: RouteContext): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (!path.startsWith("/api/")) return null;
  const method = req.method.toUpperCase();

  if (method === "GET" && path === "/api/projects") return listProjects(ctx);
  if (method === "POST" && path === "/api/projects/import") {
    return importProjectHandler(ctx, req);
  }

  const projectBoard = /^\/api\/projects\/([^/]+)\/board$/.exec(path);
  if (method === "GET" && projectBoard?.[1] !== undefined) {
    return boardForProject(ctx, decodeURIComponent(projectBoard[1]));
  }
  const projectGraph = /^\/api\/projects\/([^/]+)\/graph$/.exec(path);
  if (method === "GET" && projectGraph?.[1] !== undefined) {
    return graphForProject(ctx, decodeURIComponent(projectGraph[1]), url);
  }

  const cardDetailRoute = /^\/api\/cards\/([^/]+)$/.exec(path);
  if (method === "GET" && cardDetailRoute?.[1] !== undefined) {
    return cardDetail(ctx, decodeURIComponent(cardDetailRoute[1]));
  }
  const cardDiff = /^\/api\/cards\/([^/]+)\/diff$/.exec(path);
  if (method === "GET" && cardDiff?.[1] !== undefined) {
    return diffForCard(ctx, decodeURIComponent(cardDiff[1]));
  }
  const cardRun = /^\/api\/cards\/([^/]+)\/run$/.exec(path);
  if (method === "POST" && cardRun?.[1] !== undefined) {
    return runCardHandler(ctx, decodeURIComponent(cardRun[1]), req);
  }
  const cardApprove = /^\/api\/cards\/([^/]+)\/approve$/.exec(path);
  if (method === "POST" && cardApprove?.[1] !== undefined) {
    return approveCardHandler(ctx, decodeURIComponent(cardApprove[1]), req);
  }
  const cardReject = /^\/api\/cards\/([^/]+)\/reject$/.exec(path);
  if (method === "POST" && cardReject?.[1] !== undefined) {
    return rejectCardHandler(ctx, decodeURIComponent(cardReject[1]), req);
  }
  const cardComments = /^\/api\/cards\/([^/]+)\/comments$/.exec(path);
  if (method === "POST" && cardComments?.[1] !== undefined) {
    return commentHandler(ctx, decodeURIComponent(cardComments[1]), req);
  }

  return error(`not_found: ${method} ${path}`, 404);
}
