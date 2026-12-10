import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { ClaudeRunner } from "../agents/claude";
import { ensureWorktreeHooks } from "../agents/hook-injector";
import { OpencodeRunner } from "../agents/opencode";
import { ReplayRunner, recordRun } from "../agents/replay";
import { StubRunner } from "../agents/stub";
import type { AgentEvent, AgentRunner } from "../agents/types";
import type { ReaConfig } from "../config";
import { assembleBundle } from "../context/assembler";
import type { ReaDb } from "../db/client";
import { getCard, getProject, insertAttempt, type NewAttempt } from "../db/queries";
import {
  type FailureClass,
  type GateResult,
  type GateRunOptions,
  runQualityGate,
} from "../gates/runner";
import {
  branchNameFor,
  canonicalPath,
  createWorktree,
  isInsideWorkTree,
  isWorktreeDirty,
  parseWorktreeListPorcelainZ,
  WorktreeError,
  worktreePathFor,
} from "../git/worktree";
import {
  type CardStatus,
  canStart,
  claimCard,
  snapshotCalleeSignatures,
  transitionCard,
} from "../scheduler/state-machine";
import { proposeSymbol } from "../symbols/registry";

/**
 * Run dispatch (spec §7 M7, D10/D14/D15).
 *
 * `runCard` drives one card session end-to-end:
 *   legal-start check → concurrency (`canStart`) → worktree ensure →
 *   fleet hooks → content-addressed bundle → agent stream → L1+L2
 *   quality gate → state transition, with **infra-only** auto-retry
 *   (reuse worktree, feedback-tailed bundle) up to the card's
 *   `retry_limit` (default 5), then `parked`.
 *
 * Failure classification is consumed, never re-derived (M6 verifier
 * note): a failed gate outcome inherits `GateResult.failureClass`
 * (gate-command exit ⇒ `code`; spawn/timeout ⇒ `infra` per the D23
 * table in `src/gates/runner.ts`); an agent terminal event carries
 * its own `failureClass` (agent crash/timeout/abort ⇒ `infra`;
 * registry/schema rejection ⇒ `code`); a runner that throws or
 * ends without a terminal event is `infra` (transport-class).
 * Exit codes alone never classify anything here.
 *
 * Transition paths (all via the M4 {@link transitionCard} legal map):
 * - pass: `in_progress → in_review` (attempt `failure_class` NULL).
 * - `code`: `in_progress → gate_failed`, no retry; `last_gate_json`
 *   stored. Manual re-run enters via `gate_failed → in_progress` and
 *   the bundle carries the recorded gate output + unconsumed
 *   `diff_comments` (assembler consumes them exactly once, D21).
 * - `infra` with budget left: `in_progress → ready`, then an
 *   immediate `ready → in_progress` for the next attempt in the same
 *   invocation (feedback bundle, same worktree/branch). If another
 *   session took the slot meanwhile the card stays `ready` and the
 *   report outcome is `requeued`.
 * - `infra` exhausted: `in_progress → parked` **directly** (the §6.2
 *   legal edge) — never routed through `gate_failed`.
 * - `stale` manual re-run: `stale → ready → in_progress`.
 *
 * Concurrency semantics: the at-capacity check is `canStart`
 * (count of `in_progress` cards in the project < `maxConcurrency`)
 * evaluated once at entry, before any transition or worktree
 * creation; at capacity the call returns
 * `{ started: false, outcome: 'at_capacity', attempts: 0 }` and
 * leaves the card untouched. This is race-safe enough for the
 * single-process dispatcher (M8 server): transitions are
 * `BEGIN IMMEDIATE` transactions, and the window between the
 * capacity check and the `→ in_progress` transition is one
 * synchronous DB sequence. It is NOT a multi-process lock — two
 * dispatchers against one DB file could both pass the check;
 * `busy_timeout` serializes the writes but not the decision.
 * Documented limitation, not hidden.
 *
 * Foreign-worktree rule: an existing worktree directory is reused
 * when it is a real linked worktree of the target repo on the card
 * branch and either clean, or dirty **with prior attempts on
 * record** (residue of our own earlier attempt — the normal
 * retry/manual-re-run case). A dirty worktree with zero prior
 * attempts, a non-worktree directory, or a worktree on the wrong
 * branch is treated as foreign work: one `infra` attempt is
 * recorded, `infra_retry_count` increments, the card requeues to
 * `ready` (or parks when the budget is exhausted), and a typed
 * {@link ForeignWorktreeError} carrying the `RunReport` is thrown.
 * The dispatcher never deletes or overwrites foreign state.
 *
 * Transcripts: every attempt's normalized events are appended to
 * `<dataDir>/logs/<card>/<attempt>.ndjson` (path stored on the
 * attempt row; its tail feeds the next bundle). Raw-line replay
 * recording goes through M6 `recordRun` when the runner exposes
 * raw lines (`lastRawLines` seam). M10 closes the M7 debt: the
 * stock live adapters now expose `lastRawLines` (accumulated by
 * `runLiveProcess`), so recording fires for them too; runners
 * without the seam stay a deliberate no-op (synthesized lines
 * would corrupt replay fidelity).
 *
 * Hard backstop: at most {@link RUN_CARD_MAX_ATTEMPTS} attempts per
 * invocation regardless of `retry_limit` misconfiguration; hitting
 * the cap parks the card.
 */

// ---------------------------------------------------------------------------
// Errors & report types
// ---------------------------------------------------------------------------

/** Base class for every dispatch failure (typed, no bare throws). */
export class DispatchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DispatchError";
    this.code = code;
  }
}

/** The card's status does not allow a dispatch start (§6.2 legal map). */
export class IllegalCardStartError extends DispatchError {
  constructor(cardId: string, status: string) {
    super(
      "illegal_card_start",
      `Illegal card start: card ${cardId} is ${status} (dispatch requires ready, gate_failed, or stale)`,
    );
    this.name = "IllegalCardStartError";
  }
}

/**
 * The worktree path holds foreign state (dirty with no prior
 * attempts, not a worktree, or wrong branch). Carries the
 * `RunReport` describing the recorded infra attempt + requeue.
 */
export class ForeignWorktreeError extends DispatchError {
  report: RunReport | undefined;
  constructor(message: string) {
    super("foreign_worktree", message);
    this.name = "ForeignWorktreeError";
  }
}

/** Terminal outcome of one {@link runCard} invocation. */
export type RunOutcome = "in_review" | "gate_failed" | "parked" | "requeued" | "at_capacity";

/** Per-invocation report returned by `runCard` / `Dispatcher.runCard`. */
export interface RunReport {
  cardId: string;
  projectId: string;
  /** False only for the at-capacity early return. */
  started: boolean;
  /** `'at_capacity'` when `started` is false. */
  reason?: string;
  outcome: RunOutcome;
  /** Attempts executed by THIS invocation. */
  attempts: number;
  /** Content address of every bundle assembled by this invocation, in order. */
  bundleSha256s: string[];
  agent: string;
  worktreePath: string | null;
  branchName: string | null;
  /** Failure class of the final attempt (`null` on success). */
  failureClass: FailureClass | null;
  /** Typed error detail (foreign-worktree refusal path). */
  error?: DispatchError;
}

/** Agent choices understood by the dispatcher (D18). */
export type AgentChoice = "opencode" | "claude" | "stub" | "replay";

/** Metadata passed alongside every streamed event to `onEvent`. */
export interface RunEventMeta {
  cardId: string;
  attemptNo: number;
  bundleSha256: string;
}

/** Options for one {@link runCard} invocation. */
export interface RunCardOptions {
  /** Runner to use, overriding `agent` selection (test doubles). */
  runner?: AgentRunner;
  /** Agent adapter by name; defaults to `config.defaultAgent`. */
  agent?: AgentChoice;
  /** Gate runner override (defaults to M6 `runQualityGate`). */
  gateRunner?: GateRunnerFn;
  /** Stream observer; awaited in order (deterministic sequencing). */
  onEvent?: (event: AgentEvent, meta: RunEventMeta) => void | Promise<void>;
  /** Agent wall-clock budget (ms); adapter default when unset. */
  timeoutMs?: number;
  /** Gate per-command budget (ms); gate default when unset. */
  gateTimeoutMs?: number;
  /** Skip the fleet stop-verify-gate check (hermetic tests only). */
  skipStopGate?: boolean;
  /** Override the stop-gate script path (tests). */
  stopGateScript?: string;
  /** Timestamp source (tests); defaults to current ISO time. */
  now?: () => string;
}

/** Signature of the injected gate runner (M6 `runQualityGate` shape). */
export type GateRunnerFn = (
  worktreePath: string,
  config: ReaConfig,
  opts: GateRunOptions,
) => Promise<GateResult>;

/** Dependencies bound once by {@link createDispatcher}. */
export interface DispatcherDeps {
  db: ReaDb;
  config: ReaConfig;
  /** Pre-built runners by choice (defaults constructed per choice). */
  runners?: Partial<Record<AgentChoice, AgentRunner>>;
  /** Gate runner override for every invocation. */
  gateRunner?: GateRunnerFn;
}

/** A bound dispatcher (M8 routes call this; tests may inject doubles). */
export interface Dispatcher {
  runCard(cardId: string, opts?: RunCardOptions): Promise<RunReport>;
}

/** Hard per-invocation attempt cap (backstop over `retry_limit`). */
export const RUN_CARD_MAX_ATTEMPTS = 25;

const LOG_TAIL_CHARS = 4_000;
const STARTABLE: readonly CardStatus[] = ["ready", "gate_failed", "stale"];

// ---------------------------------------------------------------------------
// Dispatch-local queries (bound params; WeakMap cache like M2/M4/M5)
// ---------------------------------------------------------------------------

interface DispatchCache {
  attemptCount: ReturnType<ReaDb["db"]["prepare"]>;
  /** Count of REAL agent attempts (excludes foreign-worktree refusals, PR1#9). */
  agentAttemptCount: ReturnType<ReaDb["db"]["prepare"]>;
  maxAttemptNo: ReturnType<ReaDb["db"]["prepare"]>;
  lastAttemptLogPath: ReturnType<ReaDb["db"]["prepare"]>;
  syncAttemptCount: ReturnType<ReaDb["db"]["prepare"]>;
  setInfraCount: ReturnType<ReaDb["db"]["prepare"]>;
  setRunFields: ReturnType<ReaDb["db"]["prepare"]>;
  setLastGate: ReturnType<ReaDb["db"]["prepare"]>;
  logicalKeyById: ReturnType<ReaDb["db"]["prepare"]>;
  cardStage: ReturnType<ReaDb["db"]["prepare"]>;
  pendingProposalsByCard: ReturnType<ReaDb["db"]["prepare"]>;
}

/** gate_json check name marking a foreign-worktree REFUSAL attempt (not an agent attempt). */
export const REFUSAL_GATE_CHECK = "worktree-refusal";
/** Prefix of the log_path sentinel written on refusal rows (never counted as ownership). */
export const REFUSAL_LOG_SENTINEL = "refused:";

const dispatchByDb = new WeakMap<ReaDb, DispatchCache>();

function dispatchCacheFor(reaDb: ReaDb): DispatchCache {
  const existing = dispatchByDb.get(reaDb);
  if (existing !== undefined) return existing;
  const db = reaDb.db;
  const cache: DispatchCache = {
    attemptCount: db.prepare("SELECT COUNT(*) AS n FROM task_attempts WHERE card_id = ?"),
    // Ownership evidence = attempts produced by an actual agent run.
    // Refusal rows carry the `refused:` log sentinel + a
    // `worktree-refusal` gate check and NEVER count (PR1#9): a second
    // run must not inherit dirty-guard bypass from a prior refusal.
    agentAttemptCount: db.prepare(
      `SELECT COUNT(*) AS n FROM task_attempts
       WHERE card_id = ? AND (log_path IS NULL OR log_path NOT LIKE 'refused:%')
         AND (gate_json IS NULL OR gate_json NOT LIKE '%"worktree-refusal"%')`,
    ),
    maxAttemptNo: db.prepare(
      "SELECT COALESCE(MAX(attempt_no), 0) AS n FROM task_attempts WHERE card_id = ?",
    ),
    lastAttemptLogPath: db.prepare(
      "SELECT log_path FROM task_attempts WHERE card_id = ? ORDER BY attempt_no DESC LIMIT 1",
    ),
    syncAttemptCount: db.prepare("UPDATE cards SET attempt_count = ?, updated_at = ? WHERE id = ?"),
    setInfraCount: db.prepare(
      "UPDATE cards SET infra_retry_count = ?, updated_at = ? WHERE id = ?",
    ),
    setRunFields: db.prepare(
      "UPDATE cards SET assigned_agent = ?, worktree_path = ?, branch_name = ?, updated_at = ? WHERE id = ?",
    ),
    setLastGate: db.prepare("UPDATE cards SET last_gate_json = ?, updated_at = ? WHERE id = ?"),
    logicalKeyById: db.prepare("SELECT canonical_key FROM logical_functions WHERE id = ?"),
    cardStage: db.prepare("SELECT stage FROM cards WHERE id = ?"),
    pendingProposalsByCard: db.prepare(
      "SELECT COUNT(*) AS n FROM symbol_proposals WHERE card_id = ? AND status = 'pending'",
    ),
  };
  dispatchByDb.set(reaDb, cache);
  return cache;
}

function scalarCount(stmt: ReturnType<ReaDb["db"]["prepare"]>, cardId: string): number {
  const row = stmt.get(cardId) as { n: number } | null;
  return row?.n ?? 0;
}

function lastLogPath(db: ReaDb, cardId: string): string | null {
  const row = dispatchCacheFor(db).lastAttemptLogPath.get(cardId) as {
    log_path: string | null;
  } | null;
  return row?.log_path ?? null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function tailText(text: string, chars = LOG_TAIL_CHARS): string {
  return text.length > chars ? text.slice(text.length - chars) : text;
}

/** Gate stderr tail (failed checks only) from a stored `last_gate_json`. */
function gateStderrTailFromJson(json: string | null): string | undefined {
  if (json === null || json.length === 0) return undefined;
  try {
    const parsed = JSON.parse(json) as {
      checks?: Array<{ name?: string; ok?: boolean; stderr?: string }>;
    };
    const parts = (parsed.checks ?? [])
      .filter((c) => c.ok !== true)
      .map((c) => `${c.name ?? "check"}: ${c.stderr ?? ""}`);
    const tail = tailText(parts.join("\n"));
    return tail.length > 0 ? tail : undefined;
  } catch {
    return tailText(json);
  }
}

/** Gate stderr tail (failed checks only) from a live {@link GateResult}. */
function gateStderrTailFromResult(result: GateResult): string | undefined {
  const parts = result.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.stderr}`);
  const tail = tailText(parts.join("\n"));
  return tail.length > 0 ? tail : undefined;
}

function logTailFromFile(path: string | null): string | undefined {
  if (path === null || !existsSync(path)) return undefined;
  try {
    const tail = tailText(readFileSync(path, "utf8"));
    return tail.length > 0 ? tail : undefined;
  } catch {
    return undefined;
  }
}

/** Run one git argv array to completion (argv only), capturing stderr. */
async function runGitArgv(
  argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode: await proc.exited, stdout, stderr };
}

/**
 * Is `worktreePath` REGISTERED to `repoPath` on `branchName`?
 * `git worktree list --porcelain` from the TARGET repo must contain an
 * entry whose canonical path matches and whose branch matches
 * (PR1#8) — a standalone repo merely sitting at the path is foreign.
 */
export async function isRegisteredWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
): Promise<boolean> {
  // PR1 CR2 follow-up: `-z` preserves exact paths (text mode trims
  // trailing spaces, causing false refusals on space-suffixed paths).
  const result = await runGitArgv(["git", "-C", repoPath, "worktree", "list", "--porcelain", "-z"]);
  if (result.exitCode !== 0) return false;
  const wantPath = canonicalPath(worktreePath);
  return parseWorktreeListPorcelainZ(result.stdout).some(
    (e) => (e.branch ?? null) === branchName && canonicalPath(e.path) === wantPath,
  );
}

/** Current branch of a worktree via argv git (null when undiscoverable). */
async function currentBranch(worktreePath: string): Promise<string | null> {
  const proc = Bun.spawn(["git", "-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0) return null;
  const branch = out.trim();
  return branch.length > 0 ? branch : null;
}

/**
 * Attach an already-existing card branch when the worktree dir vanished.
 * On failure the typed error carries the git stderr/stdout diagnostic
 * (PR1#13 — never discarded).
 */
export class AttachBranchError extends DispatchError {
  constructor(
    readonly repoPath: string,
    readonly worktreePath: string,
    readonly branchName: string,
    readonly stderr: string,
    readonly stdout: string,
    readonly exitCode: number,
  ) {
    super(
      "attach_branch_failed",
      `git worktree add ${worktreePath} ${branchName} failed (${exitCode}): ${stderr.trim() || stdout.trim()}`,
    );
    this.name = "AttachBranchError";
  }
}

async function attachExistingBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
): Promise<boolean> {
  const proc = Bun.spawn(["git", "-C", repoPath, "worktree", "add", worktreePath, branchName], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    attachDiagnostics.set(`${repoPath}|${worktreePath}|${branchName}`, { err, out, code });
    return false;
  }
  return true;
}

const attachDiagnostics = new Map<string, { err: string; out: string; code: number }>();

export function lastAttachDiagnostic(
  repoPath: string,
  worktreePath: string,
  branchName: string,
): AttachBranchError | null {
  const d = attachDiagnostics.get(`${repoPath}|${worktreePath}|${branchName}`);
  if (d === undefined) return null;
  return new AttachBranchError(repoPath, worktreePath, branchName, d.err, d.out, d.code);
}

/** Sanitize a card id for use as a single log directory segment. */
function logDirSegment(cardId: string): string {
  return cardId.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** Resolve the runner for an invocation (explicit > deps > choice > config). */
function resolveRunner(deps: DispatcherDeps, opts: RunCardOptions): AgentRunner {
  if (opts.runner !== undefined) return opts.runner;
  const choice: AgentChoice = opts.agent ?? deps.config.defaultAgent;
  const injected = deps.runners?.[choice];
  if (injected !== undefined) return injected;
  switch (choice) {
    case "opencode":
      return new OpencodeRunner();
    case "claude":
      return new ClaudeRunner();
    case "stub":
      return new StubRunner(deps.db);
    case "replay":
      return new ReplayRunner({ dataDir: deps.config.dataDir });
  }
}

/**
 * Record raw transcript lines via M6 `recordRun` when the runner
 * exposes them (`lastRawLines` seam — both stock live adapters do
 * since M10). Runners without the seam are a deliberate no-op:
 * synthesized lines would corrupt replay fidelity (see header).
 *
 * A recording failure is NON-FATAL (PR1#10): it must never skip the
 * gate or the attempt row (the card would stick in_progress). The
 * diagnostic is returned so the caller can surface it in the attempt
 * log; the attempt proceeds through the normal gate/transition path.
 */
function maybeRecordTranscript(
  runner: AgentRunner,
  dataDir: string,
  bundleSha256: string,
): { ok: true } | { ok: false; error: string } {
  try {
    const candidate = (runner as { lastRawLines?: unknown }).lastRawLines;
    if (!Array.isArray(candidate)) return { ok: true };
    if (!candidate.every((l): l is string => typeof l === "string")) return { ok: true };
    recordRun(dataDir, bundleSha256, candidate);
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

// ---------------------------------------------------------------------------
// Core dispatch
// ---------------------------------------------------------------------------

/**
 * Record one attempt row + card counters atomically. `attempt_count`
 * is re-synced from the attempts table (count is the source of
 * truth); `infra_retry_count` is written absolutely (single-process
 * dispatcher owns the counter between invocations).
 */
function recordAttempt(
  db: ReaDb,
  attempt: NewAttempt,
  opts: { infraCountAfter: number | null; now: string },
): void {
  db.immediateTransaction(() => {
    insertAttempt(db, attempt);
    const n = scalarCount(dispatchCacheFor(db).attemptCount, attempt.card_id);
    dispatchCacheFor(db).syncAttemptCount.run(n, opts.now, attempt.card_id);
    if (opts.infraCountAfter !== null) {
      dispatchCacheFor(db).setInfraCount.run(opts.infraCountAfter, opts.now, attempt.card_id);
    }
    if (attempt.gate_json !== null && attempt.gate_json !== undefined) {
      dispatchCacheFor(db).setLastGate.run(attempt.gate_json, opts.now, attempt.card_id);
    }
  });
}

/**
 * Foreign-worktree refusal: record one infra attempt, advance the
 * infra counter, requeue to `ready` (or park when exhausted), then
 * throw the typed error carrying the report. Never deletes state.
 */
function refuseForeignWorktree(args: {
  db: ReaDb;
  cardId: string;
  entryStatus: CardStatus;
  reason: string;
  agent: string;
  infraRetryCount: number;
  retryLimit: number;
  priorMaxAttemptNo: number;
  priorCount: number;
  now: () => string;
  worktreePath: string;
  branchName: string;
}): never {
  const { db, cardId } = args;
  const now = args.now();
  const infraAfter = args.infraRetryCount + 1;
  const attemptNo = args.priorMaxAttemptNo + 1;
  const gateJson = JSON.stringify({
    passed: false,
    failureClass: "infra",
    checks: [
      {
        name: REFUSAL_GATE_CHECK,
        ok: false,
        stdout: "",
        stderr: args.reason,
        exitCode: null,
        failureClass: "infra",
      },
    ],
  });
  recordAttempt(
    db,
    {
      id: `att:${cardId}:${attemptNo}`,
      card_id: cardId,
      attempt_no: attemptNo,
      agent: args.agent,
      started_at: now,
      finished_at: now,
      exit_code: null,
      gate_json: gateJson,
      // Refusal sentinel: this row must never count as ownership
      // evidence for the dirty-worktree guard (PR1#9).
      log_path: `${REFUSAL_LOG_SENTINEL}${args.worktreePath}`,
      failure_class: "infra",
    },
    { infraCountAfter: infraAfter, now },
  );
  const exhausted = !(infraAfter < args.retryLimit);
  // Reach the requeue/park edge legally from every startable status.
  if (args.entryStatus === "stale") transitionCard(db, cardId, "ready");
  if (args.entryStatus !== "stale" || exhausted) {
    transitionCard(db, cardId, "in_progress");
    transitionCard(db, cardId, exhausted ? "parked" : "ready");
  }
  const error = new ForeignWorktreeError(
    `foreign worktree refused for card ${cardId} (${args.worktreePath}): ${args.reason}`,
  );
  error.report = {
    cardId,
    projectId: "",
    started: true,
    outcome: exhausted ? "parked" : "requeued",
    attempts: 1,
    bundleSha256s: [],
    agent: args.agent,
    worktreePath: args.worktreePath,
    branchName: args.branchName,
    failureClass: "infra",
    error,
  };
  throw error;
}

async function runCardImpl(
  deps: DispatcherDeps,
  cardId: string,
  opts: RunCardOptions = {},
): Promise<RunReport> {
  const { db, config } = deps;
  const now = opts.now ?? (() => new Date().toISOString());
  const cache = dispatchCacheFor(db);
  const runner = resolveRunner(deps, opts);
  const agentName = runner.name;

  const card = getCard(db, cardId);
  if (card === null) {
    throw new DispatchError("card_not_found", `runCard: unknown card ${cardId}`);
  }
  const project = getProject(db, card.project_id);
  if (project === null) {
    throw new DispatchError(
      "project_not_found",
      `runCard: unknown project ${card.project_id} for card ${cardId}`,
    );
  }
  const entryStatus = card.status as CardStatus;
  if (!STARTABLE.includes(entryStatus)) {
    throw new IllegalCardStartError(cardId, entryStatus);
  }

  // Concurrency first, before any transition or filesystem effect.
  // PR1 W3 #23 wiring (orchestrator): capacity is re-checked atomically
  // inside claimCard at claim time below; this early check only avoids
  // pointless worktree setup when the project is already full.
  const atCapacity = (): RunReport => ({
    cardId,
    projectId: project.id,
    started: false,
    reason: "at_capacity",
    outcome: "at_capacity",
    attempts: 0,
    bundleSha256s: [],
    agent: agentName,
    worktreePath: null,
    branchName: null,
    failureClass: null,
  });
  if (!canStart(db, project.id, config.maxConcurrency)) {
    return atCapacity();
  }

  const logicalRow = cache.logicalKeyById.get(card.logical_function_id) as {
    canonical_key: string;
  } | null;
  if (logicalRow === null) {
    throw new DispatchError(
      "logical_not_found",
      `runCard: unknown logical ${card.logical_function_id} for card ${cardId}`,
    );
  }
  const branchName = branchNameFor(logicalRow.canonical_key, card.stage);
  const worktreePath = worktreePathFor(config.dataDir, cardId);
  const retryLimit = card.retry_limit;
  const priorMaxAttemptNo = scalarCount(cache.maxAttemptNo, cardId);
  const priorCount = scalarCount(cache.attemptCount, cardId);
  // Ownership requires evidence of a prior REAL agent attempt
  // (PR1#9): refusal rows never count, so a second run cannot bypass
  // the dirty guard on the strength of an earlier refusal.
  const priorAgentCount = scalarCount(cache.agentAttemptCount, cardId);

  // Worktree ensure (create, attach existing branch, or reuse).
  if (existsSync(join(worktreePath, ".git"))) {
    const inside = await isInsideWorkTree(worktreePath).catch(() => false);
    const branch = inside ? await currentBranch(worktreePath) : null;
    const registered = inside
      ? await isRegisteredWorktree(project.target_repo_path, worktreePath, branchName).catch(
          () => false,
        )
      : false;
    const dirty = inside ? await isWorktreeDirty(worktreePath).catch(() => true) : true;
    if (!inside || !registered || branch !== branchName || (dirty && priorAgentCount === 0)) {
      const why = !inside
        ? "path is not inside a git work tree"
        : !registered
          ? `path is not registered to ${project.target_repo_path} on branch ${branchName} (standalone repo or foreign registration)`
          : branch !== branchName
            ? `worktree is on branch ${branch ?? "(unknown)"}, expected ${branchName}`
            : "worktree is dirty with no prior agent attempts on record";
      refuseForeignWorktree({
        db,
        cardId,
        entryStatus,
        reason: why,
        agent: agentName,
        infraRetryCount: card.infra_retry_count,
        retryLimit,
        priorMaxAttemptNo,
        priorCount,
        now,
        worktreePath,
        branchName,
      });
    }
  } else {
    try {
      await createWorktree(project.target_repo_path, worktreePath, branchName, "HEAD");
    } catch (cause) {
      const attached = await attachExistingBranch(
        project.target_repo_path,
        worktreePath,
        branchName,
      ).catch(() => false);
      if (!attached) {
        const detail =
          cause instanceof WorktreeError
            ? cause.message
            : cause instanceof Error
              ? cause.message
              : String(cause);
        const diag = lastAttachDiagnostic(project.target_repo_path, worktreePath, branchName);
        // PR1#13: surface the attach diagnostic instead of discarding it.
        const fullDetail = diag !== null ? `${detail}; attach failed: ${diag.message}` : detail;
        throw new DispatchError(
          "worktree_create_failed",
          `runCard: cannot create worktree for card ${cardId}: ${fullDetail}`,
        );
      }
    }
  }

  return runDispatchLoop({
    deps,
    opts,
    now,
    cache,
    runner,
    agentName,
    cardId,
    projectId: project.id,
    worktreePath,
    branchName,
    retryLimit,
    maxConcurrency: config.maxConcurrency,
    gateStderrTail:
      entryStatus === "gate_failed" ? gateStderrTailFromJson(card.last_gate_json) : undefined,
    agentLogTail: priorCount > 0 ? logTailFromFile(lastLogPath(db, cardId)) : undefined,
    infraRetryCount: card.infra_retry_count,
    entryStatus,
  });
}

/**
 * Infra-release variant for a PASS whose Stage-2 artifact could not be
 * committed (PR1#12): the attempt row already persisted as a pass, so
 * this only moves the CARD (in_progress → ready/parked) and advances
 * the infra counter. The next attempt re-runs the agent/gates.
 */
function releaseAfterPass(args: {
  db: ReaDb;
  cardId: string;
  attemptNo: number;
  agent: string;
  infraCount: number;
  retryLimit: number;
  reason: string;
  now: () => string;
  startedAt: string;
  logPath: string;
}): { outcome: "requeued" | "parked"; infraAfter: number } {
  void args.attemptNo;
  void args.agent;
  void args.startedAt;
  void args.logPath;
  void args.reason;
  const now = args.now();
  const infraAfter = args.infraCount + 1;
  const cache = dispatchCacheFor(args.db);
  cache.setInfraCount.run(infraAfter, now, args.cardId);
  const exhausted = !(infraAfter < args.retryLimit);
  transitionCard(args.db, args.cardId, exhausted ? "parked" : "ready");
  return { outcome: exhausted ? "parked" : "requeued", infraAfter };
}

/** Run one agent stream, logging every event; returns its terminal event. */
async function streamAgentAttempt(args: {
  runner: AgentRunner;
  promptText: string;
  worktreePath: string;
  cardId: string;
  attemptNo: number;
  bundleSha256: string;
  logPath: string;
  opts: RunCardOptions;
  /** Extra observer (fallback-proposal text accumulation, PR1#20). */
  onEventExtra?: (event: AgentEvent) => void;
}): Promise<{ terminal: AgentEvent | undefined; thrownMessage: string | undefined }> {
  let terminal: AgentEvent | undefined;
  let thrownMessage: string | undefined;
  try {
    for await (const event of args.runner.run({
      prompt: args.promptText,
      cwd: args.worktreePath,
      ...(args.opts.timeoutMs !== undefined ? { timeoutMs: args.opts.timeoutMs } : {}),
    })) {
      appendFileSync(args.logPath, `${JSON.stringify(event)}\n`, "utf8");
      args.onEventExtra?.(event);
      await args.opts.onEvent?.(event, {
        cardId: args.cardId,
        attemptNo: args.attemptNo,
        bundleSha256: args.bundleSha256,
      });
      if (event.type === "done" || event.type === "error" || event.type === "message_stop") {
        terminal = event;
      }
    }
  } catch (cause) {
    thrownMessage = cause instanceof Error ? cause.message : String(cause);
    appendFileSync(
      args.logPath,
      `${JSON.stringify({ type: "error", message: thrownMessage, failureClass: "infra" })}\n`,
      "utf8",
    );
  }
  return { terminal, thrownMessage };
}

/** Classify one attempt outcome (consumed classes only — see header). */
async function classifyAttemptOutcome(args: {
  deps: DispatcherDeps;
  opts: RunCardOptions;
  worktreePath: string;
  terminal: AgentEvent | undefined;
  thrownMessage: string | undefined;
}): Promise<{
  failureClass: FailureClass | null;
  gateJson: string | null;
  gateTail: string | undefined;
}> {
  const { opts, worktreePath, terminal, thrownMessage } = args;
  if (thrownMessage !== undefined || terminal === undefined) {
    // Transport-class: runner threw or ended without a terminal event.
    return {
      failureClass: "infra",
      gateJson: null,
      gateTail:
        thrownMessage !== undefined
          ? tailText(thrownMessage)
          : "agent stream ended without a terminal event",
    };
  }
  if (terminal.type === "error") {
    // Consumed verbatim from the event — never re-derived (M6 note).
    const failureClass = terminal.failureClass;
    const gateJson =
      failureClass === "code"
        ? JSON.stringify({
            passed: false,
            failureClass: "code",
            checks: [
              {
                name: "agent",
                ok: false,
                stdout: "",
                stderr: terminal.message,
                exitCode: null,
                failureClass: "code",
              },
            ],
          } satisfies GateResult)
        : null;
    return { failureClass, gateJson, gateTail: tailText(terminal.message) };
  }
  // done / message_stop: run the deterministic gates.
  const gateRunner = opts.gateRunner ?? args.deps.gateRunner ?? runQualityGate;
  const gateOpts: GateRunOptions = {};
  if (opts.gateTimeoutMs !== undefined) gateOpts.timeoutMs = opts.gateTimeoutMs;
  if (opts.skipStopGate !== undefined) gateOpts.skipStopGate = opts.skipStopGate;
  if (opts.stopGateScript !== undefined) gateOpts.stopGateScript = opts.stopGateScript;
  const gate = await gateRunner(worktreePath, args.deps.config, gateOpts);
  return {
    failureClass: gate.passed ? null : (gate.failureClass ?? "code"),
    gateJson: JSON.stringify(gate),
    gateTail: gateStderrTailFromResult(gate),
  };
}

interface DispatchLoopCtx {
  deps: DispatcherDeps;
  opts: RunCardOptions;
  now: () => string;
  cache: DispatchCache;
  runner: AgentRunner;
  agentName: string;
  cardId: string;
  projectId: string;
  worktreePath: string;
  branchName: string;
  retryLimit: number;
  maxConcurrency: number;
  gateStderrTail: string | undefined;
  agentLogTail: string | undefined;
  infraRetryCount: number;
  entryStatus: CardStatus;
}

/**
 * Release a card stuck `in_progress` after a SETUP failure (bundle
 * write, hook write, log write — anything before the agent actually
 * streams): route through the normal infra bookkeeping so the
 * card lands `ready` (budget left) or `parked` (exhausted), NEVER
 * stuck in_progress (PR1#2). Pending diff comments stay unconsumed.
 */
function releaseSetupFailure(args: {
  db: ReaDb;
  cache: DispatchCache;
  cardId: string;
  agent: string;
  attemptNo: number;
  infraCount: number;
  retryLimit: number;
  reason: string;
  now: () => string;
  startedAt: string;
}): { outcome: "requeued" | "parked"; infraAfter: number } {
  const now = args.now();
  const gateJson = JSON.stringify({
    passed: false,
    failureClass: "infra",
    checks: [
      {
        name: "setup",
        ok: false,
        stdout: "",
        stderr: args.reason,
        exitCode: null,
        failureClass: "infra",
      },
    ],
  });
  const infraAfter = args.infraCount + 1;
  recordAttempt(
    args.db,
    {
      id: `att:${args.cardId}:${args.attemptNo}`,
      card_id: args.cardId,
      attempt_no: args.attemptNo,
      agent: args.agent,
      started_at: args.startedAt,
      finished_at: now,
      exit_code: null,
      gate_json: gateJson,
      log_path: null,
      failure_class: "infra",
    },
    { infraCountAfter: infraAfter, now },
  );
  const exhausted = !(infraAfter < args.retryLimit);
  transitionCard(args.db, args.cardId, exhausted ? "parked" : "ready");
  return { outcome: exhausted ? "parked" : "requeued", infraAfter };
}

/** Run one git argv in the worktree; typed error on failure (stderr preserved). */
async function gitInWorktree(worktreePath: string, argv: string[]): Promise<void> {
  const result = await runGitArgv(["git", "-C", worktreePath, ...argv]);
  if (result.exitCode !== 0) {
    throw new DispatchError(
      "stage2_commit_failed",
      `git ${argv.join(" ")} failed (${result.exitCode}): ${(result.stderr || result.stdout).trim()}`,
    );
  }
}

/**
 * Stage-2 artifact commit (PR1#12): after the gates pass, commit the
 * VALIDATED target file (and only it) onto the card branch so approval
 * merges real content instead of force-removing the only copy.
 * Contract for W4 (routes lane, not edited here): approval must refuse
 * when the artifact is not in the branch — dispatch guarantees the
 * commit; routes must verify `git cat-file -e branch:<target>` before
 * merge/remove. Returns true when an artifact was committed.
 */
async function commitStage2Artifact(args: {
  worktreePath: string;
  branchName: string;
  targetFile: string;
}): Promise<boolean> {
  const { worktreePath, targetFile } = args;
  const abs = resolve(worktreePath, targetFile);
  if (!abs.startsWith(resolve(worktreePath) + sep)) {
    throw new DispatchError(
      "stage2_bad_target",
      `stage2 target ${targetFile} escapes the worktree`,
    );
  }
  if (!existsSync(abs)) return false;
  await gitInWorktree(worktreePath, ["add", "--", targetFile]);
  // Nothing staged → already committed by the agent; treat as present.
  const staged = await runGitArgv(["git", "-C", worktreePath, "diff", "--cached", "--quiet"]);
  if (staged.exitCode === 0) return true;
  await gitInWorktree(worktreePath, [
    "commit",
    "--quiet",
    "-m",
    `rea stage2: ${targetFile}`,
    "--",
    targetFile,
  ]);
  return true;
}

/** True when `<branch>:<target>` resolves in the repo (artifact committed). */
async function artifactInBranch(
  repoPath: string,
  branchName: string,
  targetFile: string,
): Promise<boolean> {
  const result = await runGitArgv([
    "git",
    "-C",
    repoPath,
    "cat-file",
    "-e",
    `${branchName}:${targetFile}`,
  ]);
  return result.exitCode === 0;
}

/**
 * Extract a Stage-1 JSON report from accumulated agent text events
 * (fenced ```json blocks first, then the last bare balanced object)
 * and normalize the snake_case report shape to a registry input.
 * Pure + exported for tests (PR1#20 fallback seam).
 */
export function extractAgentReportJson(text: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  const fenced = /```json\s*\n([\s\S]*?)```/gi;
  for (let m = fenced.exec(text); m !== null; m = fenced.exec(text)) {
    if (m[1] !== undefined) candidates.push(m[1]);
  }
  if (candidates.length === 0) {
    // Last balanced {...} object in the text (report is the final block).
    let depth = 0;
    let start = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start >= 0) candidates.push(text.slice(start, i + 1));
      }
    }
    if (candidates.length === 0) return null;
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = candidates[i] as string;
      const obj = JSON.parse(parsed) as Record<string, unknown>;
      if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) return obj;
    } catch {
      // try the previous candidate
    }
  }
  return null;
}

/** Accumulate final-report candidate text from text events (bounded). */
export function agentTextOf(events: AgentEvent[]): string {
  const parts: string[] = [];
  for (const e of events) if (e.type === "text") parts.push(e.text);
  return parts.join("\n");
}

/**
 * Fallback proposal submission (PR1#20): when a live agent emitted its
 * Stage-1 JSON report as text but never called rea_propose_symbol
 * (no pending proposal on the card), submit it through the registry.
 * Returns the registry verdict string; never throws.
 */
export function submitFallbackProposal(args: {
  db: ReaDb;
  cardId: string;
  reportJson: Record<string, unknown>;
}): string {
  const { db, cardId, reportJson } = args;
  const proposedName = typeof reportJson.proposed_name === "string" ? reportJson.proposed_name : "";
  const evidence = reportJson.evidence_json ?? reportJson.evidence;
  if (proposedName.length === 0 || evidence === undefined) {
    return "skipped: report missing proposed_name/evidence_json";
  }
  const input = {
    cardId,
    kind: "function" as const,
    proposedName,
    cSignature: typeof reportJson.c_signature === "string" ? reportJson.c_signature : undefined,
    summary: typeof reportJson.summary === "string" ? reportJson.summary : undefined,
    algorithmNotes:
      typeof reportJson.algorithm_notes === "string" ? reportJson.algorithm_notes : undefined,
    typesJson:
      typeof reportJson.types_json === "string"
        ? reportJson.types_json
        : typeof reportJson.types === "string"
          ? reportJson.types
          : reportJson.types_json !== undefined
            ? JSON.stringify(reportJson.types_json)
            : undefined,
    evidence: evidence as Parameters<typeof proposeSymbol>[1]["evidence"],
    confidenceAdvisory:
      typeof reportJson.confidence_advisory === "number"
        ? reportJson.confidence_advisory
        : undefined,
  };
  const result = proposeSymbol(db, input);
  return result.ok
    ? `fallback proposal ${result.proposalId} pending (confidence ${result.computedConfidence})`
    : `fallback proposal rejected (${result.code}): ${result.reason}`;
}

/** The attempt loop (bundle → agent → gate → transition, infra retry). */
async function runDispatchLoop(ctx: DispatchLoopCtx): Promise<RunReport> {
  const { deps, opts, now, cache, runner, agentName, cardId } = ctx;
  const { db, config } = deps;
  let gateStderrTail = ctx.gateStderrTail;
  let agentLogTail = ctx.agentLogTail;
  let infraCount = ctx.infraRetryCount;
  const bundleSha256s: string[] = [];
  let attemptsMade = 0;

  // Enter in_progress via the transactional claim (PR1 W3 #23 wiring,
  // orchestrator): capacity + legal claim commit atomically inside
  // claimCard, closing the check-then-act race. claimCard handles the
  // stale→ready edge internally. A capacity loss here (another
  // dispatcher claimed the last slot since the entry check) returns
  // at_capacity with zero attempts — never a partial start.
  {
    const claim = claimCard(db, cardId, { maxConcurrency: config.maxConcurrency });
    if (!claim.claimed) {
      return {
        cardId,
        projectId: ctx.projectId,
        started: false,
        reason: "at_capacity",
        outcome: "at_capacity",
        attempts: 0,
        bundleSha256s: [],
        agent: agentName,
        worktreePath: null,
        branchName: null,
        failureClass: null,
      };
    }
  }
  cache.setRunFields.run(agentName, ctx.worktreePath, ctx.branchName, now(), cardId);

  // Fleet hooks (L1, D15): writes `.claude/settings.local.json` only
  // (M6 injector; a preserved human override is left untouched).
  // Setup failures (hooks, bundle, logs — anything before the agent
  // streams) release the card through infra bookkeeping (PR1#2)
  // instead of stranding it in_progress; pending comments stay pending.
  try {
    const hooks = ensureWorktreeHooks(ctx.worktreePath);
    if (hooks.action === "preserved") {
      // Surface in the run log rather than silently clobbering (M6 policy).
      // `.rea-context` may not exist on a fresh worktree (PR1#11).
      mkdirSync(join(ctx.worktreePath, ".rea-context"), { recursive: true });
      appendFileSync(
        join(ctx.worktreePath, ".rea-context", "dispatch.log"),
        `note: preserved existing ${hooks.path} (differing local override)\n`,
        "utf8",
      );
    }
  } catch (cause) {
    const released = releaseSetupFailure({
      db,
      cache,
      cardId,
      agent: agentName,
      attemptNo: scalarCount(cache.maxAttemptNo, cardId) + 1,
      infraCount,
      retryLimit: ctx.retryLimit,
      reason: `setup (hooks) failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      now,
      startedAt: now(),
    });
    return {
      cardId,
      projectId: ctx.projectId,
      started: true,
      attempts: attemptsMade + 1,
      bundleSha256s,
      agent: agentName,
      worktreePath: ctx.worktreePath,
      branchName: ctx.branchName,
      failureClass: "infra",
      outcome: released.outcome,
    };
  }

  for (;;) {
    const attemptNo = scalarCount(cache.maxAttemptNo, cardId) + 1;
    const startedAt = now();

    const feedback: { gateStderr?: string; agentLogTail?: string } = {};
    if (gateStderrTail !== undefined) feedback.gateStderr = gateStderrTail;
    if (agentLogTail !== undefined) feedback.agentLogTail = agentLogTail;
    // Unconsumed diff_comments are folded in by the assembler but NOT
    // consumed until the agent actually starts (PR1#2): setup failures
    // below leave them pending for the retry, never lost.
    let bundle: ReturnType<typeof assembleBundle>;
    let promptText: string;
    let logPath: string;
    try {
      bundle = assembleBundle(db, cardId, ctx.worktreePath, config, feedback);
      bundleSha256s.push(bundle.bundleSha256);
      promptText = readFileSync(bundle.promptPath, "utf8");

      logPath = join(config.dataDir, "logs", logDirSegment(cardId), `attempt-${attemptNo}.ndjson`);
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(
        logPath,
        `${JSON.stringify({ event: "attempt_start", cardId, attemptNo, bundleSha256: bundle.bundleSha256, agent: agentName, startedAt })}\n`,
        "utf8",
      );
    } catch (cause) {
      const released = releaseSetupFailure({
        db,
        cache,
        cardId,
        agent: agentName,
        attemptNo,
        infraCount,
        retryLimit: ctx.retryLimit,
        reason: `setup (bundle/log) failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        now,
        startedAt,
      });
      infraCount = released.infraAfter;
      attemptsMade += 1;
      if (released.outcome === "requeued" && attemptsMade < RUN_CARD_MAX_ATTEMPTS) {
        // Retry the setup immediately (infra budget permitting).
        transitionCard(db, cardId, "in_progress");
        continue;
      }
      return {
        cardId,
        projectId: ctx.projectId,
        started: true,
        attempts: attemptsMade,
        bundleSha256s,
        agent: agentName,
        worktreePath: ctx.worktreePath,
        branchName: ctx.branchName,
        failureClass: "infra",
        outcome: released.outcome,
      };
    }

    // The agent is about to stream: NOW the folded comments are
    // consumed (bundle on disk + agent starting — PR1#2).
    bundle.consumeComments?.();

    const seenEvents: AgentEvent[] = [];
    const { terminal, thrownMessage } = await streamAgentAttempt({
      runner,
      promptText,
      worktreePath: ctx.worktreePath,
      cardId,
      attemptNo,
      bundleSha256: bundle.bundleSha256,
      logPath,
      opts,
      onEventExtra: (e) => seenEvents.push(e),
    });

    // PR1#10: a transcript-recording failure is visible in the attempt
    // log but NEVER skips the gate or the attempt row.
    const recorded = maybeRecordTranscript(runner, config.dataDir, bundle.bundleSha256);
    if (!recorded.ok) {
      try {
        appendFileSync(
          logPath,
          `${JSON.stringify({ type: "system", raw: { warning: `recordRun failed (non-fatal): ${recorded.error}` } })}\n`,
          "utf8",
        );
      } catch {
        // log append best-effort; the attempt row still persists below
      }
    }

    // PR1#20 fallback: a live Stage-1 agent that only EMITTED its JSON
    // report (never called rea_propose_symbol) still lands a proposal
    // via the registry — but only when no pending proposal exists yet
    // (the MCP path / StubRunner already submitted one).
    const cardStage = (cache.cardStage.get(cardId) as { stage: number } | null)?.stage ?? 1;
    if (cardStage === 1 && terminal !== undefined && terminal.type !== "error") {
      const pending = scalarCount(cache.pendingProposalsByCard, cardId);
      if (pending === 0) {
        const reportJson = extractAgentReportJson(agentTextOf(seenEvents));
        if (reportJson !== null) {
          const verdict = submitFallbackProposal({ db, cardId, reportJson });
          try {
            appendFileSync(
              logPath,
              `${JSON.stringify({ type: "system", raw: { fallback_proposal: verdict } })}\n`,
              "utf8",
            );
          } catch {
            // best-effort diagnostic only
          }
        }
      }
    }

    const finishedAt = now();
    const { failureClass, gateJson, gateTail } = await classifyAttemptOutcome({
      deps,
      opts,
      worktreePath: ctx.worktreePath,
      terminal,
      thrownMessage,
    });

    attemptsMade += 1;
    const infraCountAfter = failureClass === "infra" ? infraCount + 1 : null;
    if (infraCountAfter !== null) infraCount = infraCountAfter;
    recordAttempt(
      db,
      {
        id: `att:${cardId}:${attemptNo}`,
        card_id: cardId,
        attempt_no: attemptNo,
        agent: agentName,
        started_at: startedAt,
        finished_at: finishedAt,
        exit_code: null,
        gate_json: gateJson,
        log_path: logPath,
        failure_class: failureClass,
      },
      { infraCountAfter, now: finishedAt },
    );

    const baseReport = {
      cardId,
      projectId: ctx.projectId,
      started: true,
      attempts: attemptsMade,
      bundleSha256s,
      agent: agentName,
      worktreePath: ctx.worktreePath,
      branchName: ctx.branchName,
      failureClass,
    };

    if (failureClass === null) {
      // Stage 2 (PR1#12): the validated artifact must be COMMITTED on
      // the card branch before in_review, so approval merges content
      // instead of force-removing the only (untracked) copy.
      const stageRow = cache.cardStage.get(cardId) as { stage: number } | null;
      if (stageRow?.stage === 2) {
        let targetFile: string | null = null;
        try {
          const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
            output_contract?: { target_file_path?: unknown };
          };
          targetFile =
            typeof task.output_contract?.target_file_path === "string"
              ? task.output_contract.target_file_path
              : null;
        } catch {
          targetFile = null;
        }
        if (targetFile !== null) {
          let committed = false;
          let commitError = "";
          try {
            committed = await commitStage2Artifact({
              worktreePath: ctx.worktreePath,
              branchName: ctx.branchName,
              targetFile,
            });
          } catch (cause) {
            commitError = cause instanceof Error ? cause.message : String(cause);
          }
          const present =
            committed && commitError === ""
              ? await artifactInBranch(
                  // repo root for cat-file: the worktree itself resolves
                  // the same branch refs.
                  ctx.worktreePath,
                  ctx.branchName,
                  targetFile,
                )
              : false;
          if (!present) {
            // No artifact in the branch: never in_review with a
            // merge-nothing branch. Route as infra (setup-class
            // failure) so the card retries instead of stranding.
            const released = releaseAfterPass({
              db,
              cardId,
              attemptNo,
              agent: agentName,
              infraCount,
              retryLimit: ctx.retryLimit,
              reason:
                commitError.length > 0
                  ? `stage2 artifact commit failed: ${commitError}`
                  : `stage2 artifact ${targetFile} not committed on branch ${ctx.branchName}`,
              now,
              startedAt,
              logPath,
            });
            infraCount = released.infraAfter;
            if (released.outcome === "requeued" && attemptsMade < RUN_CARD_MAX_ATTEMPTS) {
              transitionCard(db, cardId, "in_progress");
              continue;
            }
            return { ...baseReport, outcome: released.outcome, failureClass: "infra" };
          }
        }
      }
      // PR1 W3 #18 wiring (orchestrator): snapshot approved callee
      // name/signature BEFORE in_review so approval can detect a callee
      // renamed/signed after this run (calleeSignaturesChangedSince).
      // Best-effort: snapshot failure must never block a passing run.
      try {
        snapshotCalleeSignatures(db, cardId);
      } catch {
        // snapshot is advisory until approval consults it; ignore.
      }
      transitionCard(db, cardId, "in_review");
      return { ...baseReport, outcome: "in_review" };
    }
    if (failureClass === "code") {
      transitionCard(db, cardId, "gate_failed");
      return { ...baseReport, outcome: "gate_failed" };
    }

    // Infra: feedback tails for the retry bundle, then budget math.
    gateStderrTail = gateTail;
    agentLogTail = logTailFromFile(logPath);
    if (infraCount < ctx.retryLimit && attemptsMade < RUN_CARD_MAX_ATTEMPTS) {
      transitionCard(db, cardId, "ready");
      // PR1 W3 #23 wiring (orchestrator): transactional claim re-checks
      // capacity atomically; losing the slot here leaves the card ready
      // (requeued), never half-started.
      const retryClaim = claimCard(db, cardId, { maxConcurrency: ctx.maxConcurrency });
      if (!retryClaim.claimed) {
        return { ...baseReport, outcome: "requeued" };
      }
      continue;
    }
    transitionCard(db, cardId, "parked");
    return { ...baseReport, outcome: "parked" };
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Bind a dispatcher to a DB + config (M8 routes construct one per
 * process; tests inject runner/gate doubles through `deps`).
 */
export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  return {
    runCard: (cardId: string, opts: RunCardOptions = {}) => runCardImpl(deps, cardId, opts),
  };
}

/**
 * One-shot dispatch: load → capacity → worktree → bundle → agent →
 * gate → transition, with infra-only auto-retry (D10). See the
 * module header for full semantics.
 */
export async function runCard(
  db: ReaDb,
  config: ReaConfig,
  cardId: string,
  opts: RunCardOptions = {},
): Promise<RunReport> {
  return runCardImpl({ db, config }, cardId, opts);
}
