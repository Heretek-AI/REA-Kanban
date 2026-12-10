import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import { getCard, getProject, listLogicalsByProject } from "../db/queries";
import { slugifySymbol } from "../git/worktree";

/**
 * Context bundle assembler (spec §7 M5.2, D11/D16/D21/D23).
 *
 * Writes `<worktree>/.rea-context/task.json` + `PROMPT.md`, excluded via
 * the worktree's `.git/info/exclude` (never committed — spec §8.10).
 * Bundle content is ONLY: per-instance evidence for the card's logical
 * function (both binaries: disassembly, decompiled C, strings), the
 * approved callee table, SCC-peer stubs, and the output contract.
 *
 * **Never target source (D16):** this module reads only SQLite rows and
 * the vendored skill files — it never opens any source tree, and the
 * bundle never names a source path. The `tests/worktree.test.ts`
 * "no source paths" assertion pins this.
 *
 * Content addressing (D11/D23): `bundleSha256` =
 * sha256(task.json + PROMPT.md + evidence) over a deterministic
 * serialization (sorted keys, stable JSON) — identical logical state
 * always yields an identical digest, so a recorded transcript replays
 * against the same bundle (M6 ReplayRunner).
 */

const CONTEXT_DIR = ".rea-context";
const EXCLUDE_LINE = ".rea-context/";

// ---------------------------------------------------------------------------
// Deterministic JSON (sorted object keys, stable across runs)
// ---------------------------------------------------------------------------

/** Serialize a plain JSON value with object keys sorted at every depth. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Retry feedback re-injected into the bundle (D10/D21). */
export interface RetryFeedbackOpts {
  /** Prior gate stderr excerpt (gate_failed re-runs / infra retries). */
  gateStderr?: string;
  /** Tail of the previous agent log (infra retries). */
  agentLogTail?: string;
}

export interface AssembleOpts extends RetryFeedbackOpts {
  /** `now` override for deterministic `consumed_at` stamps (tests). */
  now?: string;
}

// ---------------------------------------------------------------------------
// Row reads (bound-parameter prepared statements, per-module cache)
// ---------------------------------------------------------------------------

interface BundleInstanceRow {
  binary_id: string;
  binary_sha256: string;
  platform: string;
  address: string;
  ghidra_name: string;
  go_symbol: string | null;
  size_bytes: number;
  decompiled_c: string;
  disassembly: string;
  strings_json: string;
}

interface BundleApprovedSymbolRow {
  logical_function_id: string;
  canonical_name: string;
  c_signature: string;
  summary: string;
  confidence: number;
}

interface BundleCache {
  instances: ReturnType<ReaDb["db"]["prepare"]>;
  calleeLogicalIds: ReturnType<ReaDb["db"]["prepare"]>;
  approvedSymbols: ReturnType<ReaDb["db"]["prepare"]>;
  logicalById: ReturnType<ReaDb["db"]["prepare"]>;
  unconsumedComments: ReturnType<ReaDb["db"]["prepare"]>;
  markCommentConsumed: ReturnType<ReaDb["db"]["prepare"]>;
}

/** Typed bundle-assembly failure (fail-closed exclude, late write, …). */
export class BundleAssemblyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BundleAssemblyError";
    this.code = code;
  }
}

const bundleByDb = new WeakMap<ReaDb, BundleCache>();

function bundleCacheFor(reaDb: ReaDb): BundleCache {
  const existing = bundleByDb.get(reaDb);
  if (existing !== undefined) return existing;
  const db = reaDb.db;
  const cache: BundleCache = {
    instances: db.prepare(
      `SELECT fi.binary_id AS binary_id, b.sha256 AS binary_sha256, b.platform AS platform,
              fi.address AS address, fi.ghidra_name AS ghidra_name, fi.go_symbol AS go_symbol,
              fi.size_bytes AS size_bytes, fi.decompiled_c AS decompiled_c,
              fi.disassembly AS disassembly, fi.strings_json AS strings_json
       FROM logical_members lm
       JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       JOIN binaries b ON b.id = fi.binary_id
       WHERE lm.logical_function_id = ?
       ORDER BY b.platform, fi.address`,
    ),
    // Join callers→callees in ONE query (logical_members on both ends);
    // never fetch every edge of a binary and filter in JS (perf, PR1#1).
    calleeLogicalIds: db.prepare(
      `SELECT DISTINCT callee.logical_function_id AS logical_function_id
       FROM logical_members caller
       JOIN call_edges ce
         ON ce.binary_id = caller.binary_id AND ce.caller_address = caller.address
       JOIN logical_members callee
         ON callee.binary_id = ce.binary_id AND callee.address = ce.callee_address
       WHERE caller.logical_function_id = ? AND callee.logical_function_id <> ?
       ORDER BY callee.logical_function_id`,
    ),
    approvedSymbols: db.prepare(
      `SELECT logical_function_id, canonical_name, c_signature, summary, confidence
       FROM symbols WHERE project_id = ? ORDER BY canonical_name`,
    ),
    logicalById: db.prepare(
      "SELECT id, canonical_key, display_name, scc_id, is_cycle FROM logical_functions WHERE id = ?",
    ),
    unconsumedComments: db.prepare(
      "SELECT id, file_path, line_no, body FROM diff_comments WHERE card_id = ? AND consumed_at IS NULL ORDER BY created_at, id",
    ),
    markCommentConsumed: db.prepare("UPDATE diff_comments SET consumed_at = ? WHERE id = ?"),
  };
  bundleByDb.set(reaDb, cache);
  return cache;
}

// ---------------------------------------------------------------------------
// Vendored skill (inlined verbatim into PROMPT.md)
// ---------------------------------------------------------------------------

const SKILL_FULL = readFileSync(join(import.meta.dir, "skill", "skill-full.md"), "utf8");
const SKILL_DEEP = readFileSync(join(import.meta.dir, "skill", "skill-deep.md"), "utf8");

/** The vendored skill section for a report depth (full=checklist, deep=playbook). */
export function skillSectionForDepth(reportDepth: string): string {
  return reportDepth === "deep" ? SKILL_DEEP : SKILL_FULL;
}

// ---------------------------------------------------------------------------
// Output contracts (D2)
// ---------------------------------------------------------------------------

/** Stage-1 RE-report JSON schema text (agent-facing, inlined in PROMPT.md). */
export function stage1ContractText(reportDepth: string): string {
  const base = [
    "Output contract — Stage 1 RE report (D2). Emit ONE JSON object:",
    "",
    "{",
    '  "proposed_name": "<C identifier>",',
    '  "c_signature": "<C-style signature>",',
    '  "summary": "<one-paragraph purpose>",',
    '  "evidence_json": {',
    '    "anchors": [',
    '      {"binary_sha256": "<64-hex>", "address": "0x…", "disasm_offset": 0},',
    '      {"binary_sha256": "<64-hex>", "address": "0x…", "string_xref": "<exact string>"},',
    '      {"binary_sha256": "<64-hex>", "address": "0x…", "rtype_va": 0}',
    "    ]",
    "  },",
    '  "confidence_advisory": 0.0',
    "}",
    "",
    "Evidence-anchor requirement (D23): every claim in evidence_json must",
    "resolve against the stored dump — {binary_sha256, address,",
    "disasm_offset|string_xref|rtype_va}. Unresolvable anchors fail the",
    "proposal as failure_class='code'. Confidence is COMPUTED by the",
    "registry (anchor coverage × source factor); your number is advisory.",
  ].join("\n");
  if (reportDepth === "deep") {
    return [
      base,
      "",
      "DEEP depth additionally requires:",
      '  "algorithm_notes": "<non-empty control-flow/algorithm skeleton>",',
      '  "types_json": {"params": [], "returns": "", "structs": {}},',
      "Both fields are REQUIRED and must be non-trivial at deep depth.",
    ].join("\n");
  }
  return [
    base,
    "",
    "FULL depth (short form): algorithm_notes/types_json are optional;",
    "name, c_signature, summary and evidence anchors are always required.",
  ].join("\n");
}

/** Stage-2 contract text: target file path + build/test argv (never source content). */
export function stage2ContractText(targetLanguage: string, gateCommands: string[][]): string {
  const lines = [
    "Output contract — Stage 2 reimplementation (configurable target language).",
    `Target language: ${targetLanguage}.`,
    "Write the reimplementation into the target file path named in task.json",
    '("output_contract.target_file_path"). No target source is present in',
    "this bundle (D16) — rebuild from the approved report evidence only.",
  ];
  if (gateCommands.length > 0) {
    lines.push("Build/test gates (argv arrays, run by the gate runner):");
    for (const argv of gateCommands) lines.push(`  ${JSON.stringify(argv)}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Bundle types
// ---------------------------------------------------------------------------

export interface BundleEvidenceInstance {
  binary_sha256: string;
  platform: string;
  address: string;
  ghidra_name: string;
  go_symbol: string | null;
  size_bytes: number;
  decompiled_c: string;
  disassembly: string;
  strings: unknown;
}

export interface BundleResult {
  taskJsonPath: string;
  promptPath: string;
  bundleSha256: string;
  contextDir: string;
  /**
   * Id of the bundle's `consumeBundleComments` closure (the pending
   * comment ids folded into this bundle). Callers MUST invoke the
   * returned {@link BundleHandle.consumeComments} only after the bundle
   * files are verified AND the agent has actually started (dispatch
   * calls it at agent-start). Assembling alone never consumes (PR1#2).
   */
  pendingCommentIds: string[];
  /** Mark this bundle's folded comments consumed (idempotent). */
  consumeComments: () => void;
  /** The pending-consumption handle (same function as `consumeComments`). */
  confirmConsumed: () => void;
}

/** Alias returned by the deferred-consumption overload (same object). */
export type BundleHandle = BundleResult;

/**
 * The `task.json` payload shape (also the PROMPT.md machine half). Kept
 * JSON-serializable and sorted at write time so the content address is
 * stable across assemblies.
 */
export interface ApprovedReportShape {
  logical_function_id: string;
  canonical_name: string;
  c_signature: string;
  summary: string;
  confidence: number;
}

export interface BundleTask {
  bundle_sha256: string;
  card_id: string;
  stage: number;
  report_depth: string;
  logical_function_id: string;
  canonical_key: string;
  project_id: string;
  instances: BundleEvidenceInstance[];
  approved_callees: ApprovedReportShape[];
  /**
   * Stage-2 ONLY: the approved Stage-1 report of THIS logical
   * (name/signature/summary/notes from the accepted symbol row).
   * `approved_callees` stays callees-only (PR1#3). Absent on Stage 1.
   */
  own_approved_report?: ApprovedReportShape & { algorithm_notes?: string };
  scc_peer_stubs: Array<{ logical_function_id: string; ghidra_name: string }>;
  output_contract: Record<string, unknown>;
  feedback?: {
    gate_stderr?: string;
    agent_log_tail?: string;
    diff_comments?: Array<{ id: string; file_path: string; line_no: number; body: string }>;
  };
}

// ---------------------------------------------------------------------------
// Assembler
// ---------------------------------------------------------------------------

/**
 * Assemble and write the context bundle for `cardId` into
 * `<worktreePath>/.rea-context/` (created if absent) and exclude it via
 * the COMMON git dir's `info/exclude` (resolved with
 * `git rev-parse --git-common-dir`, fail-closed — PR1#21). Returns the
 * content address plus a deferred-consumption handle.
 *
 * Retry feedback (`opts.gateStderr` / `opts.agentLogTail`) is inlined;
 * unconsumed `diff_comments` are folded in but NOT stamped consumed
 * here (PR1#2): a comment is consumed exactly once — only when the
 * caller invokes `consumeComments()` after both bundle files are
 * written AND the agent has actually started. If assembly or setup
 * fails before that point the comments stay pending for the retry.
 *
 * Throws {@link BundleAssemblyError} when the exclude rule cannot be
 * verified (never writes an unexcluded bundle), and when the card or
 * project does not exist.
 */
export function assembleBundle(
  reaDb: ReaDb,
  cardId: string,
  worktreePath: string,
  config: ReaConfig,
  opts: AssembleOpts = {},
): BundleResult {
  const card = getCard(reaDb, cardId);
  if (card === null) throw new Error(`assembleBundle: unknown card ${cardId}`);
  const project = getProject(reaDb, card.project_id);
  if (project === null) throw new Error(`assembleBundle: unknown project ${card.project_id}`);
  const cache = bundleCacheFor(reaDb);
  const now = opts.now ?? new Date().toISOString();

  // Fail-closed exclude BEFORE any bundle write (PR1#21): when the
  // worktree is a real git worktree we must prove `.rea-context/` is
  // excluded; when it is not a git dir at all (bare unit-test dir) the
  // exclude concern does not apply and we proceed.
  ensureExclude(worktreePath);
  const ctxDir = join(worktreePath, CONTEXT_DIR);
  mkdirSync(ctxDir, { recursive: true });

  // Per-instance evidence for the card's logical function (both binaries).
  const instanceRows = cache.instances.all(card.logical_function_id) as BundleInstanceRow[];
  const instances: BundleEvidenceInstance[] = instanceRows.map((r) => {
    let strings: unknown = [];
    try {
      const parsed: unknown = JSON.parse(r.strings_json);
      strings = Array.isArray(parsed) ? parsed : [];
    } catch {
      strings = [];
    }
    return {
      binary_sha256: r.binary_sha256,
      platform: r.platform,
      address: r.address,
      ghidra_name: r.ghidra_name,
      go_symbol: r.go_symbol,
      size_bytes: r.size_bytes,
      decompiled_c: r.decompiled_c,
      disassembly: r.disassembly,
      strings,
    };
  });

  // Approved callee table: symbols on logicals this function calls.
  const calleeLogicalIds = calleeLogicalIdsOf(reaDb, card.logical_function_id, cache);
  const approvedRows = cache.approvedSymbols.all(card.project_id) as BundleApprovedSymbolRow[];
  const approvedByLogical = new Map<string, BundleApprovedSymbolRow>();
  for (const row of approvedRows) approvedByLogical.set(row.logical_function_id, row);
  const approvedCallees = [...calleeLogicalIds]
    .sort()
    .map((id) => approvedByLogical.get(id))
    .filter((r): r is BundleApprovedSymbolRow => r !== undefined)
    .map((r) => ({
      logical_function_id: r.logical_function_id,
      canonical_name: r.canonical_name,
      c_signature: r.c_signature,
      summary: r.summary,
      confidence: r.confidence,
    }));

  // SCC-peer stubs: same-SCC logicals with ghidra_name only (D9).
  const sccPeerStubs = sccPeerStubsOf(reaDb, card, cache);

  // Feedback: gate stderr + agent-log tail + unconsumed diff comments.
  // DEFERRED consumption (PR1#2): fold the pending comments into this
  // bundle but do NOT stamp consumed_at yet — the caller confirms via
  // `consumeComments()` once the bundle is on disk AND the agent has
  // started. A failed write / failed setup leaves them pending.
  interface CommentRow {
    id: string;
    file_path: string;
    line_no: number;
    body: string;
  }
  const comments = cache.unconsumedComments.all(cardId) as CommentRow[];
  const pendingCommentIds = comments.map((c) => c.id);
  const feedback: NonNullable<BundleTask["feedback"]> = {};
  if (opts.gateStderr !== undefined) feedback.gate_stderr = opts.gateStderr;
  if (opts.agentLogTail !== undefined) feedback.agent_log_tail = opts.agentLogTail;
  if (comments.length > 0) {
    feedback.diff_comments = comments.map((c) => ({
      id: c.id,
      file_path: c.file_path,
      line_no: c.line_no,
      body: c.body,
    }));
  }

  const logicalRow = cache.logicalById.get(card.logical_function_id) as {
    id: string;
    canonical_key: string;
    display_name: string;
    scc_id: number;
    is_cycle: number;
  } | null;
  const canonicalKey = logicalRow?.canonical_key ?? card.logical_function_id;

  // Stage-2 ONLY (PR1#3): the approved Stage-1 report of THIS logical —
  // the agents' own accepted symbol (symbols row, source='agent' OR
  // approved_by_card_id set) so a leaf function still sees its own
  // approved identity; `approved_callees` remains callees-only.
  const ownApprovedReport = ownApprovedReportOf(reaDb, card);

  const outputContract: Record<string, unknown> =
    card.stage === 1
      ? {
          kind: "stage1_re_report",
          report_depth: card.report_depth,
          evidence_anchor_requirement:
            "every claim resolves {binary_sha256, address, disasm_offset|string_xref|rtype_va} (D23)",
          deep_additional_required:
            card.report_depth === "deep" ? ["algorithm_notes", "types_json"] : [],
        }
      : {
          kind: "stage2_reimplementation",
          target_language: project.target_language,
          // Stable logical digest in EVERY target path (PR1#4):
          // `pkg.Foo` and `pkg.foo` slugify identically, so the path
          // carries an 8-hex sha256 of the canonical key. Extension
          // preserved from the target language.
          target_file_path: targetFilePathFor(
            canonicalKey,
            card.logical_function_id,
            project.target_language,
          ),
          gate_commands: config.gateCommands,
        };

  const taskWithoutHash: Omit<BundleTask, "bundle_sha256"> = {
    card_id: card.id,
    stage: card.stage,
    report_depth: card.report_depth,
    logical_function_id: card.logical_function_id,
    canonical_key: canonicalKey,
    project_id: card.project_id,
    instances,
    approved_callees: approvedCallees,
    ...(card.stage === 2 && ownApprovedReport !== null
      ? { own_approved_report: ownApprovedReport }
      : {}),
    scc_peer_stubs: sccPeerStubs,
    output_contract: outputContract,
    ...(Object.keys(feedback).length > 0 ? { feedback } : {}),
  };

  const prompt = buildPrompt(taskWithoutHash, config, project.target_language);
  const evidenceDigest = sha256Hex(stableStringify(instances));
  const bundleSha256 = sha256Hex(
    `${stableStringify(taskWithoutHash)}\n${prompt}\n${evidenceDigest}`,
  );

  const task: BundleTask = { ...taskWithoutHash, bundle_sha256: bundleSha256 };
  const taskJsonPath = join(ctxDir, "task.json");
  const promptPath = join(ctxDir, "PROMPT.md");
  writeFileSync(taskJsonPath, `${stableStringify(task)}\n`, "utf8");
  writeFileSync(promptPath, prompt, "utf8");

  // Verify BOTH files landed before handing out the handle (PR1#2):
  // on any write failure we throw and the pending comments stay
  // unconsumed for the next attempt.
  for (const [file, label] of [
    [taskJsonPath, "task.json"],
    [promptPath, "PROMPT.md"],
  ] as const) {
    if (!existsSync(file)) {
      throw new BundleAssemblyError(
        "bundle_write_failed",
        `assembleBundle: ${label} not written at ${file}`,
      );
    }
  }

  let consumed = false;
  const consumeComments = (): void => {
    if (consumed || pendingCommentIds.length === 0) return;
    consumed = true;
    reaDb.immediateTransaction(() => {
      for (const id of pendingCommentIds) cache.markCommentConsumed.run(now, id);
    });
  };

  return {
    taskJsonPath,
    promptPath,
    bundleSha256,
    contextDir: ctxDir,
    pendingCommentIds,
    consumeComments,
    confirmConsumed: consumeComments,
  };
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Stable Stage-2 target path: `<slug>-<hash8(canonicalKey)>.<ext>`.
 * `pkg.Foo`/`pkg.foo` slugify identically; the digest (over the
 * canonical key, falling back to the logical id) keeps them distinct
 * while the extension follows the target language (PR1#4).
 */
export function targetFilePathFor(
  canonicalKey: string,
  logicalId: string,
  targetLanguage: string,
): string {
  const ext = targetLanguage === "go" ? "go" : targetLanguage;
  const digest = sha256Hex(canonicalKey || logicalId).slice(0, 8);
  return `${slugifySymbol(canonicalKey)}-${digest}.${ext}`;
}

/**
 * The approved Stage-1 report of this logical (Stage-2 bundles only):
 * the accepted `symbols` row for the card's logical — an agent-approved
 * row (approved_by_card_id set) wins, else a prepass row. Returns null
 * when no symbol row exists yet (the prompt then carries no own-report
 * section; Stage 2 without an approved Stage 1 is a scheduler bug the
 * bundle surfaces honestly rather than inventing).
 */
function ownApprovedReportOf(
  reaDb: ReaDb,
  card: { project_id: string; logical_function_id: string; stage: number },
): (ApprovedReportShape & { algorithm_notes?: string }) | null {
  if (card.stage !== 2) return null;
  const row = reaDb.db
    .prepare(
      `SELECT logical_function_id, canonical_name, c_signature, summary, confidence, approved_by_card_id
       FROM symbols
       WHERE project_id = ? AND logical_function_id = ?
       ORDER BY (approved_by_card_id IS NOT NULL) DESC, version DESC
       LIMIT 1`,
    )
    .get(card.project_id, card.logical_function_id) as {
    logical_function_id: string;
    canonical_name: string;
    c_signature: string;
    summary: string;
    confidence: number;
    approved_by_card_id: string | null;
  } | null;
  if (row === null) return null;
  // algorithm_notes live on the accepted proposal, not the symbols row:
  // surface the latest accepted proposal's notes when one is on record.
  const prop = reaDb.db
    .prepare(
      `SELECT algorithm_notes FROM symbol_proposals
       WHERE logical_function_id = ? AND status = 'accepted'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(card.logical_function_id) as { algorithm_notes: string } | null;
  return {
    logical_function_id: row.logical_function_id,
    canonical_name: row.canonical_name,
    c_signature: row.c_signature,
    summary: row.summary,
    confidence: row.confidence,
    ...(prop !== null && prop.algorithm_notes.length > 0
      ? { algorithm_notes: prop.algorithm_notes }
      : {}),
  };
}

/**
 * Append `.rea-context/` to the COMMON git dir's `info/exclude`
 * (fail-closed, PR1#21). The common dir is resolved with
 * `git rev-parse --git-common-dir` (argv spawn, never a shell string)
 * plus a `.git`-file fallback for the linked-worktree case. When the
 * path is not inside any git work tree (bare unit-test dir) there is
 * nothing to exclude and assembly proceeds; when it IS a work tree
 * but the rule cannot be written or verified, assembly FAILS with a
 * typed {@link BundleAssemblyError} before any bundle file is written.
 */
function ensureExclude(worktreePath: string): void {
  const probed = spawnSync("git", ["-C", worktreePath, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
  });
  const inside = probed.status === 0 && (probed.stdout ?? "").trim() === "true";
  if (!inside) return; // bare test dir — no git to exclude from

  let commonDir: string | null = null;
  const common = spawnSync("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
  });
  if (common.status === 0) {
    const raw = (common.stdout ?? "").trim();
    if (raw.length > 0) {
      commonDir = raw.startsWith("/") ? raw : resolve(worktreePath, raw);
    }
  }
  if (commonDir === null) {
    // Fallback: parse the `.git` file (linked worktree) / dir (main).
    const gitFile = join(worktreePath, ".git");
    try {
      const text = readFileSync(gitFile, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/.exec(text);
      if (m?.[1] !== undefined) {
        const adminDir = m[1].startsWith("/") ? m[1] : join(worktreePath, m[1]);
        try {
          const commondirText = readFileSync(join(adminDir, "commondir"), "utf8").trim();
          commonDir = commondirText.startsWith("/")
            ? commondirText
            : resolve(adminDir, commondirText);
        } catch {
          commonDir = adminDir;
        }
      } else {
        commonDir = gitFile; // main worktree: `.git` is the real dir
      }
    } catch {
      commonDir = null;
    }
  }
  if (commonDir === null) {
    throw new BundleAssemblyError(
      "exclude_unresolvable",
      `assembleBundle: cannot resolve git common dir for ${worktreePath}; refusing to write an unexcluded bundle`,
    );
  }
  const excludePath = join(commonDir, "info", "exclude");
  try {
    mkdirSync(join(commonDir, "info"), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    if (!existing.split("\n").includes(EXCLUDE_LINE)) {
      appendFileSync(
        excludePath,
        `${existing.endsWith("\n") || existing === "" ? "" : "\n"}${EXCLUDE_LINE}\n`,
        "utf8",
      );
    }
  } catch (cause) {
    throw new BundleAssemblyError(
      "exclude_unwritable",
      `assembleBundle: cannot write ${excludePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  // Verify the rule is actually present before writing the bundle.
  let verified = false;
  try {
    verified = readFileSync(excludePath, "utf8").split("\n").includes(EXCLUDE_LINE);
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new BundleAssemblyError(
      "exclude_unverified",
      `assembleBundle: exclude rule ${EXCLUDE_LINE} not present in ${excludePath} after write`,
    );
  }
}

/** Distinct callee logical ids reached from this logical's instances (single JOIN query). */
function calleeLogicalIdsOf(_reaDb: ReaDb, logicalId: string, cache: BundleCache): Set<string> {
  const rows = cache.calleeLogicalIds.all(logicalId, logicalId) as Array<{
    logical_function_id: string;
  }>;
  return new Set(rows.map((r) => r.logical_function_id));
}

/** SCC peers (same scc_id, cycle) with ghidra_name only — stubs, no bodies. */
function sccPeerStubsOf(
  reaDb: ReaDb,
  card: { logical_function_id: string; project_id: string },
  cache: BundleCache,
): Array<{ logical_function_id: string; ghidra_name: string }> {
  void cache;
  const logicals = listLogicalsByProject(reaDb, card.project_id);
  const self = logicals.find((l) => l.id === card.logical_function_id);
  if (self === undefined || self.is_cycle !== 1) return [];
  const peers = logicals
    .filter((l) => l.scc_id === self.scc_id && l.id !== card.logical_function_id)
    .sort((a, b) => (a.canonical_key < b.canonical_key ? -1 : 1));
  if (peers.length === 0) return [];
  const peerIds = new Set(peers.map((p) => p.id));
  const stmt = reaDb.db.prepare(
    `SELECT lm.logical_function_id AS logical_function_id, fi.ghidra_name AS ghidra_name
     FROM logical_members lm
     JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
     WHERE lm.logical_function_id IN (${[...peerIds].map(() => "?").join(",")})
     ORDER BY lm.logical_function_id, fi.binary_id, fi.address`,
  );
  const rows = stmt.all(...[...peerIds]) as Array<{
    logical_function_id: string;
    ghidra_name: string;
  }>;
  const seen = new Map<string, string>();
  for (const r of rows) {
    if (!seen.has(r.logical_function_id)) seen.set(r.logical_function_id, r.ghidra_name);
  }
  return [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([logical_function_id, ghidra_name]) => ({ logical_function_id, ghidra_name }));
}

/** PROMPT.md = skill section + evidence digest + output contract + feedback. */
function buildPrompt(
  task: Omit<BundleTask, "bundle_sha256">,
  config: ReaConfig,
  targetLanguage: string,
): string {
  const parts: string[] = [];
  if (task.stage === 1) {
    parts.push(skillSectionForDepth(task.report_depth));
    parts.push(
      [
        "",
        "## Evidence for this function",
        "",
        `Logical: ${task.canonical_key} (${task.instances.length} instance(s), report_depth=${task.report_depth})`,
      ].join("\n"),
    );
    for (const inst of task.instances) {
      const strings: string[] = Array.isArray(inst.strings)
        ? inst.strings.map((s) => String(s))
        : [];
      parts.push(
        [
          "",
          `### Instance ${inst.platform} @ ${inst.address}`,
          `\`binary_sha256=${inst.binary_sha256}\` ghidra_name=${inst.ghidra_name} go_symbol=${inst.go_symbol ?? "(none)"} size_bytes=${inst.size_bytes}`,
          "",
          "Decompiled C:",
          "```c",
          inst.decompiled_c,
          "```",
          "",
          "Disassembly:",
          "```asm",
          inst.disassembly,
          "```",
          "",
          `Strings (${strings.length}):`,
          ...strings.map((s) => `- ${JSON.stringify(s)}`),
        ].join("\n"),
      );
    }
    if (task.approved_callees.length > 0) {
      parts.push(
        [
          "",
          "## Approved callees (canonical signatures)",
          "",
          "| name | signature | summary |",
          "| --- | --- | --- |",
          ...task.approved_callees.map(
            (c) => `| ${c.canonical_name} | ${c.c_signature} | ${c.summary} |`,
          ),
        ].join("\n"),
      );
    }
    if (task.scc_peer_stubs.length > 0) {
      parts.push(
        [
          "",
          "## SCC peers (name-only stubs)",
          "",
          ...task.scc_peer_stubs.map((p) => `- ${p.ghidra_name} (${p.logical_function_id})`),
        ].join("\n"),
      );
    }
    parts.push(
      "",
      `## ${stage1ContractText(task.report_depth).split("\n")[0]}`,
      stage1ContractText(task.report_depth),
    );
  } else {
    parts.push(
      [
        "## Stage 2 — reimplementation",
        "",
        `Logical: ${task.canonical_key} (report_depth=${task.report_depth})`,
        "",
        "Rebuild this function from the evidence below (never from source",
        "— D16). Your own approved Stage-1 identity is the own-report",
        "section that follows; the callee table lists callees only.",
      ].join("\n"),
    );
    if (task.own_approved_report !== undefined) {
      const own = task.own_approved_report;
      parts.push(
        [
          "",
          "## Own approved Stage-1 report (this function)",
          "",
          `- name: ${own.canonical_name}`,
          `- signature: ${own.c_signature}`,
          `- summary: ${own.summary}`,
          `- confidence: ${own.confidence}`,
          ...(own.algorithm_notes !== undefined && own.algorithm_notes.length > 0
            ? [`- algorithm_notes: ${own.algorithm_notes}`]
            : []),
        ].join("\n"),
      );
    } else {
      parts.push(
        [
          "",
          "## Own approved Stage-1 report (this function)",
          "",
          "(none on record — rebuild the identity from the evidence; the",
          "approved callee table below covers callees only.)",
        ].join("\n"),
      );
    }
    if (task.approved_callees.length > 0) {
      parts.push(
        [
          "",
          "## Approved callees (canonical signatures)",
          "",
          "| name | signature | summary |",
          "| --- | --- | --- |",
          ...task.approved_callees.map(
            (c) => `| ${c.canonical_name} | ${c.c_signature} | ${c.summary} |`,
          ),
        ].join("\n"),
      );
    }
    parts.push("", stage2ContractText(targetLanguage, config.gateCommands));
    for (const inst of task.instances) {
      const strings: string[] = Array.isArray(inst.strings)
        ? inst.strings.map((s) => String(s))
        : [];
      parts.push(
        [
          "",
          `### Instance ${inst.platform} @ ${inst.address}`,
          "```c",
          inst.decompiled_c,
          "```",
          "",
          `Strings (${strings.length}):`,
          ...strings.map((s) => `- ${JSON.stringify(s)}`),
        ].join("\n"),
      );
    }
  }

  const feedback = task.feedback;
  if (feedback !== undefined) {
    const lines: string[] = ["", "## Retry feedback (prior attempt)"];
    if (feedback.gate_stderr !== undefined) {
      lines.push("", "Gate stderr:", "```text", feedback.gate_stderr, "```");
    }
    if (feedback.agent_log_tail !== undefined) {
      lines.push("", "Agent log tail:", "```text", feedback.agent_log_tail, "```");
    }
    if (feedback.diff_comments !== undefined && feedback.diff_comments.length > 0) {
      lines.push("", "Reviewer comments on the previous diff:");
      for (const c of feedback.diff_comments) {
        lines.push(`- ${c.file_path}:${c.line_no} — ${c.body}`);
      }
    }
    parts.push(lines.join("\n"));
  }

  return `${parts.join("\n")}\n`;
}
