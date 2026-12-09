import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  createWorktree,
  isInsideWorkTree,
  isWorktreeDirty,
  WorktreeError,
  worktreePathFor,
} from "../git/worktree";
import { type CardStatus, canStart, transitionCard } from "../scheduler/state-machine";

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
  maxAttemptNo: ReturnType<ReaDb["db"]["prepare"]>;
  lastAttemptLogPath: ReturnType<ReaDb["db"]["prepare"]>;
  syncAttemptCount: ReturnType<ReaDb["db"]["prepare"]>;
  setInfraCount: ReturnType<ReaDb["db"]["prepare"]>;
  setRunFields: ReturnType<ReaDb["db"]["prepare"]>;
  setLastGate: ReturnType<ReaDb["db"]["prepare"]>;
  logicalKeyById: ReturnType<ReaDb["db"]["prepare"]>;
}

const dispatchByDb = new WeakMap<ReaDb, DispatchCache>();

function dispatchCacheFor(reaDb: ReaDb): DispatchCache {
  const existing = dispatchByDb.get(reaDb);
  if (existing !== undefined) return existing;
  const db = reaDb.db;
  const cache: DispatchCache = {
    attemptCount: db.prepare("SELECT COUNT(*) AS n FROM task_attempts WHERE card_id = ?"),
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

/** Attach an already-existing card branch when the worktree dir vanished. */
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
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) return false;
  void err;
  return true;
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
 */
function maybeRecordTranscript(runner: AgentRunner, dataDir: string, bundleSha256: string): void {
  const candidate = (runner as { lastRawLines?: unknown }).lastRawLines;
  if (!Array.isArray(candidate)) return;
  if (!candidate.every((l): l is string => typeof l === "string")) return;
  recordRun(dataDir, bundleSha256, candidate);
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
        name: "worktree",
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
      log_path: null,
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
  if (!canStart(db, project.id, config.maxConcurrency)) {
    return {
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
    };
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

  // Worktree ensure (create, attach existing branch, or reuse).
  if (existsSync(join(worktreePath, ".git"))) {
    const inside = await isInsideWorkTree(worktreePath).catch(() => false);
    const branch = inside ? await currentBranch(worktreePath) : null;
    const dirty = inside ? await isWorktreeDirty(worktreePath).catch(() => true) : true;
    if (!inside || branch !== branchName || (dirty && priorCount === 0)) {
      const why = !inside
        ? "path is not inside a git work tree"
        : branch !== branchName
          ? `worktree is on branch ${branch ?? "(unknown)"}, expected ${branchName}`
          : "worktree is dirty with no prior attempts on record";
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
        throw new DispatchError(
          "worktree_create_failed",
          `runCard: cannot create worktree for card ${cardId}: ${detail}`,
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

/** The attempt loop (bundle → agent → gate → transition, infra retry). */
async function runDispatchLoop(ctx: DispatchLoopCtx): Promise<RunReport> {
  const { deps, opts, now, cache, runner, agentName, cardId } = ctx;
  const { db, config } = deps;
  let gateStderrTail = ctx.gateStderrTail;
  let agentLogTail = ctx.agentLogTail;
  let infraCount = ctx.infraRetryCount;
  const bundleSha256s: string[] = [];
  let attemptsMade = 0;

  // Enter in_progress (stale goes through its §6.2 ready edge).
  if (ctx.entryStatus === "stale") transitionCard(db, cardId, "ready");
  transitionCard(db, cardId, "in_progress");
  cache.setRunFields.run(agentName, ctx.worktreePath, ctx.branchName, now(), cardId);

  // Fleet hooks (L1, D15): writes `.claude/settings.local.json` only
  // (M6 injector; a preserved human override is left untouched).
  const hooks = ensureWorktreeHooks(ctx.worktreePath);
  if (hooks.action === "preserved") {
    // Surface in the run log rather than silently clobbering (M6 policy).
    appendFileSync(
      join(ctx.worktreePath, ".rea-context", "dispatch.log"),
      `note: preserved existing ${hooks.path} (differing local override)\n`,
      "utf8",
    );
  }

  for (;;) {
    const attemptNo = scalarCount(cache.maxAttemptNo, cardId) + 1;
    const startedAt = now();

    const feedback: { gateStderr?: string; agentLogTail?: string } = {};
    if (gateStderrTail !== undefined) feedback.gateStderr = gateStderrTail;
    if (agentLogTail !== undefined) feedback.agentLogTail = agentLogTail;
    // Unconsumed diff_comments are always folded in + consumed by the
    // assembler (exactly once, D21) — including plain first runs, so a
    // comment written while the card sat in `ready` is not stranded.
    const bundle = assembleBundle(db, cardId, ctx.worktreePath, config, feedback);
    bundleSha256s.push(bundle.bundleSha256);
    const promptText = readFileSync(bundle.promptPath, "utf8");

    const logPath = join(
      config.dataDir,
      "logs",
      logDirSegment(cardId),
      `attempt-${attemptNo}.ndjson`,
    );
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      `${JSON.stringify({ event: "attempt_start", cardId, attemptNo, bundleSha256: bundle.bundleSha256, agent: agentName, startedAt })}\n`,
      "utf8",
    );

    const { terminal, thrownMessage } = await streamAgentAttempt({
      runner,
      promptText,
      worktreePath: ctx.worktreePath,
      cardId,
      attemptNo,
      bundleSha256: bundle.bundleSha256,
      logPath,
      opts,
    });
    maybeRecordTranscript(runner, config.dataDir, bundle.bundleSha256);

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
      if (!canStart(db, ctx.projectId, ctx.maxConcurrency)) {
        return { ...baseReport, outcome: "requeued" };
      }
      transitionCard(db, cardId, "in_progress");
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
