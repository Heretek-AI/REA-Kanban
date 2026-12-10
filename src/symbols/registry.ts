import type { ReaDb } from "../db/client";
import {
  getCard,
  getSymbolByName,
  insertProposal,
  insertSymbol,
  listPendingProposalsByCard,
  upsertObligation,
} from "../db/queries";
import {
  markCallersStale,
  recomputeUnblockedCards,
  transitionCard,
} from "../scheduler/state-machine";
import { exportArtifacts } from "./exporter";

/**
 * Symbol registry (spec §7 M5.3, D23): proposal validation, computed
 * confidence, signature unification, obligation ledger, and atomic
 * approval promotion.
 *
 * Determinism stack (D23), implemented here:
 * 1. **Evidence anchors** — every `evidence_json` claim
 *    `{binary_sha256, address, disasm_offset|string_xref|rtype_va}` must
 *    resolve against the stored dump (binary row by sha256; instance
 *    row by address; offset within the disassembly length; string
 *    present in `strings_json`; `rtype_va` present in the instance's
 *    strings/disassembly) AND the resolved `(binary, address)` must be
 *    a member of the propose card's OWN logical (`logical_members`) —
 *    an anchor citing a different logical's address never resolves for
 *    this card. Unresolvable → proposal REJECTED as
 *    `failure_class='code'` (`{ok:false, code:'unresolvable_anchor'}`),
 *    NOT stored as pending.
 * 2. **Stage-1 report contract** (PR1 W1 #1/#4 — `evidence:{}` or a bare
 *    valid name can no longer pend/approve): a Stage-1 proposal must
 *    carry ≥1 anchor, a non-empty `summary`, a non-empty `c_signature`
 *    (for kind `function`), and — at `deep` depth — non-trivial
 *    `algorithm_notes` + non-empty `types_json`. Violations reject with
 *    `{ok:false, code:'incomplete_report'}` BEFORE any proposal/dict
 *    rows are written (obligations seeded failed for the detail).
 *    Stage-2 proposals are exempt: their report contract is the target
 *    file + gates, not evidence anchors (assembler Stage-2 text).
 * 3. **Computed confidence** = anchorCoverage × sourceFactor, clamped
 *    [0,1], following the skill-full.md §"FID-style confidence ladder"
 *    (PR1 W1 #7 — `guess` capped low; `reflection` factor 0.9 used):
 *    - `guess` anchors = `disasm_offset`-ONLY anchors (no string xref,
 *      no rtype corroboration): factor {@link GUESS_SOURCE_FACTOR} (0.5)
 *      → stored confidence capped at 0.5 even at full coverage.
 *    - `reflection` anchors = any `rtype_va` anchor present:
 *      factor {@link SOURCE_FACTORS.reflection} (0.9).
 *    - `exact_anchor` = everything else (offset+string / string-only):
 *      factor 1.0.
 *    The agent's own number is advisory only and never stored.
 * 4. **Signature unification** — proposed `c_signature` parameter
 *    types are extracted (see limits below) and compared against the
 *    project's approved callee records along the card logical's call
 *    edges (PR1 W1 #6 — callee-side check, not only self): every callee
 *    logical with an approved `function` symbol whose edge exists,
 *    checked positionally (arity + complete normalized type tokens).
 *    A callee whose approval state/type information cannot establish
 *    compatibility is recorded as an indeterminate detail on the
 *    `signature` obligation (status stays `pending`/`unknown`, NEVER
 *    `satisfied`); a contradiction fails it. Limits: types are compared
 *    as complete normalized multiword tokens with param names stripped
 *    (PR1 W1 #10 — `unsigned int x` ≠ `unsigned long x`); pointer
 *    stars/whitespace normalized away; function-pointer / nested-paren
 *    params are out of scope and reported indeterminate.
 * 5. **Obligations** — seeded on first proposal per card:
 *    `name`, `signature`, `evidence_anchors` (rows in `obligations`).
 *    Approval requires every required obligation `satisfied`
 *    (or an explicit recorded override) — D23.
 *
 * Proposal lifecycle (PR1 W1 #2/#3): a new pending proposal for a
 * `(card, kind)` supersedes (status `rejected`) every older pending
 * proposal for the same `(card, kind)`, so approval can never accept
 * a superseded row — approval binds to exactly the latest attempt's
 * proposals per kind. Name claims are pre-checked against `symbols`
 * AND other pending proposals for a DIFFERENT logical BEFORE any
 * insert and before approval's caller-side effects (`conflict` /
 * typed `NameConflictError` at approval).
 *
 * All writes run inside `immediateTransaction` (M2 helper). Nested use
 * (ambient transaction) joins it via `db.inTransaction`, matching the
 * scheduler's `withTx` seam.
 */

// ---------------------------------------------------------------------------
// Constants (D23 calibration)
// ---------------------------------------------------------------------------

/** C-identifier shape every proposed canonical name must match. */
export const C_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Source factors for computed confidence (D23; ladder per skill-full.md
 * §"FID-style confidence ladder", PR1 W1 #7):
 * - `exact_anchor`: corroborated anchors (string xref / rtype+offset) → 1.0
 * - `reflection`: rtype-anchored claims → 0.9
 * - `guess`: disasm_offset-only anchors (an offset into unread text is a
 *   guess until corroborated) → capped low, {@link GUESS_SOURCE_FACTOR}
 * - `agent`: legacy alias for the exact-anchor factor (proposals are
 *   anchor-backed by construction; partial coverage lowers the product).
 */
export const SOURCE_FACTORS = {
  exact_anchor: 1.0,
  reflection: 0.9,
  guess: 0.5,
  agent: 1.0,
} as const;

/** Confidence ceiling for offset-only ("guess") proposals (skill-full.md ladder). */
export const GUESS_SOURCE_FACTOR = SOURCE_FACTORS.guess;

/** Anchor kind class used for the confidence ladder (PR1 W1 #7). */
export type AnchorKind = "guess" | "reflection" | "exact_anchor";

/** Classify one anchor for the source-factor ladder. */
export function anchorKindOf(anchor: EvidenceAnchor): AnchorKind {
  if (anchor.rtype_va !== undefined) return "reflection";
  if (anchor.string_xref !== undefined) return "exact_anchor";
  return "guess";
}

/**
 * Source factor for a proposal's anchors (PR1 W1 #7): the WEAKEST anchor
 * kind dominates — a proposal is only as corroborated as its weakest
 * citation. Empty anchor sets score 0 (no evidence, no confidence).
 */
export function sourceFactorForAnchors(anchors: EvidenceAnchor[]): number {
  if (anchors.length === 0) return 0;
  let factor: number = SOURCE_FACTORS.exact_anchor;
  for (const a of anchors) {
    const f: number = SOURCE_FACTORS[anchorKindOf(a)];
    if (f < factor) factor = f;
  }
  return factor;
}

/** Proposal kinds admitted by the schema CHECK. */
export const PROPOSAL_KINDS = ["function", "global", "struct", "enum"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One evidence claim as the agent supplies it in `evidence_json`. */
export interface EvidenceAnchor {
  binary_sha256: string;
  address: string;
  disasm_offset?: number;
  string_xref?: string;
  rtype_va?: number;
}

/** The proposal input (agent-supplied; confidence is advisory). */
export interface SymbolProposalInput {
  cardId: string;
  kind: ProposalKind;
  proposedName: string;
  cSignature?: string;
  summary?: string;
  algorithmNotes?: string;
  typesJson?: string;
  /** Evidence claims: `{anchors: [...]}` or a bare anchor array. */
  evidence: { anchors?: EvidenceAnchor[] } | EvidenceAnchor[];
  /** Agent-advisory confidence; the registry recomputes and ignores this. */
  confidenceAdvisory?: number;
}

/** Outcome of {@link proposeSymbol}. */
export type ProposeResult =
  | {
      ok: true;
      proposalId: string;
      computedConfidence: number;
      anchorCoverage: number;
      status: "pending";
    }
  | {
      ok: false;
      code: "invalid_name" | "conflict" | "unresolvable_anchor" | "incomplete_report";
      failureClass: "code";
      reason: string;
      /** For conflicts: the logical that already claims the name. */
      conflictingLogicalId?: string;
    };

export interface ProposalSummary {
  proposalId: string;
  logicalFunctionId: string;
  kind: string;
  canonicalName: string;
  version: number;
}

export interface ApproveSummary {
  cardId: string;
  projectId: string;
  promoted: ProposalSummary[];
  /** Logical ids whose callers were staled (rename/signature change). */
  staledLogicalIds: string[];
  /** Cards promoted blocked→ready by the unlock recompute. */
  unblocked: number;
  /** Export file digests (D12 regeneration). */
  exportSha256: Record<string, string>;
}

export interface ApproveOptions {
  /** `now` override for deterministic tests. */
  now?: string;
  /** Explicit recorded override (D23: override reason persisted on obligations). */
  overrideReason?: string;
  /**
   * Status guard (PR1 #17 reject-race): when set, approval requires
   * the card to currently hold exactly this status — checked FIRST
   * inside the transaction, before obligations/name pre-checks, so a
   * reject that lands during approval aborts cleanly with zero side
   * effects. Direct registry callers omit it (legacy behavior).
   */
  requireStatus?: string;
}

// ---------------------------------------------------------------------------
// Anchor resolution
// ---------------------------------------------------------------------------

interface InstanceForAnchor {
  disassembly: string;
  strings_json: string;
}

/**
 * Resolve one anchor against the stored dump. Returns true only when
 * every leg resolves:
 * - a `binaries` row exists with `sha256 = anchor.binary_sha256` in
 *   the project;
 * - a `function_instances` row exists for that binary at
 *   `anchor.address`;
 * - the anchor-kind leg: `disasm_offset` strictly inside the actual
 *   disassembly length (empty disassembly admits NO offset — PR1 W1
 *   #9; a `Math.max(1, len)` window let offset 0 "resolve" against
 *   empty text) / `string_xref` present in `strings_json` / `rtype_va`
 *   present (in strings or disassembly text);
 * - when `expectedLogicalId` is given (proposal validation), the
 *   resolved `(binary, address)` must belong to that logical's
 *   `logical_members` (PR1 W1 #5 — anchors citing a different
 *   logical's address in the same binary never resolve for this card;
 *   anchors from either binary are fine when both belong to the
 *   logical). The bare exported resolver keeps project-scope semantics
 *   for tests/diagnostics when the logical is omitted.
 */
export function resolveAnchor(
  reaDb: ReaDb,
  projectId: string,
  anchor: EvidenceAnchor,
  expectedLogicalId?: string,
): boolean {
  const binary = reaDb.db
    .prepare("SELECT id, sha256 FROM binaries WHERE project_id = ? AND sha256 = ?")
    .get(projectId, anchor.binary_sha256) as { id: string; sha256: string } | null;
  if (binary === null) return false;
  const inst = reaDb.db
    .prepare(
      "SELECT disassembly, strings_json FROM function_instances WHERE binary_id = ? AND address = ?",
    )
    .get(binary.id, anchor.address.toLowerCase()) as InstanceForAnchor | null;
  if (inst === null) return false;

  if (expectedLogicalId !== undefined) {
    const member = reaDb.db
      .prepare(
        "SELECT 1 AS ok FROM logical_members WHERE project_id = ? AND logical_function_id = ? AND binary_id = ? AND address = ?",
      )
      .get(projectId, expectedLogicalId, binary.id, anchor.address.toLowerCase()) as {
      ok: number;
    } | null;
    if (member === null) return false;
  }

  if (anchor.disasm_offset !== undefined) {
    const off = anchor.disasm_offset;
    if (!Number.isInteger(off) || off < 0 || off >= inst.disassembly.length) {
      return false;
    }
  }
  if (anchor.string_xref !== undefined) {
    let present = false;
    try {
      const parsed: unknown = JSON.parse(inst.strings_json);
      if (Array.isArray(parsed)) {
        present = parsed.some((s) => String(s) === anchor.string_xref);
      }
    } catch {
      present = false;
    }
    if (!present) return false;
  }
  if (anchor.rtype_va !== undefined) {
    const needle = `0x${anchor.rtype_va.toString(16)}`;
    if (!inst.strings_json.includes(needle) && !inst.disassembly.includes(needle)) {
      return false;
    }
  }
  // An anchor with no kind leg carries no verifiable claim.
  if (
    anchor.disasm_offset === undefined &&
    anchor.string_xref === undefined &&
    anchor.rtype_va === undefined
  ) {
    return false;
  }
  return true;
}

function extractAnchors(evidence: SymbolProposalInput["evidence"]): EvidenceAnchor[] {
  if (Array.isArray(evidence)) return evidence;
  return evidence.anchors ?? [];
}

// ---------------------------------------------------------------------------
// Computed confidence (D23)
// ---------------------------------------------------------------------------

/**
 * Computed confidence = anchorCoverage × sourceFactor, clamped [0,1].
 * The agent-advisory number is deliberately NOT an input here.
 */
export function computeConfidence(anchorCoverage: number, sourceFactor: number): number {
  const clamped = Math.min(1, Math.max(0, anchorCoverage)) * Math.min(1, Math.max(0, sourceFactor));
  return Math.min(1, Math.max(0, clamped));
}

// ---------------------------------------------------------------------------
// Signature unification (simplest deterministic check, limits documented)
// ---------------------------------------------------------------------------

/**
 * Extract the parameter-type list from a C-style signature.
 *
 * Deterministic limits (documented per D23): the parameter list is
 * taken between the first `(` and its matching `)` (paren depth
 * counted); parameters split on top-level commas (angle-bracket /
 * paren aware); each parameter is reduced to its COMPLETE normalized
 * type — all tokens with the trailing parameter-name dropped when
 * ≥2 tokens remain, pointer stars folded onto the type (PR1 W1 #10:
 * `unsigned int x` ≢ `unsigned long x`). `void` / empty ⇒ `[]`.
 * Function-pointer parameters and templates are NOT understood beyond
 * this tokenization (reported indeterminate by the caller); only
 * exact normalized-type mismatches at the same position signal a
 * contradiction.
 */
export function extractParamTypes(signature: string): string[] {
  const open = signature.indexOf("(");
  if (open < 0) return [];
  let depth = 0;
  let close = -1;
  for (let i = open; i < signature.length; i++) {
    const ch = signature[i] as string;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [];
  const inner = signature.slice(open + 1, close).trim();
  if (inner === "" || inner === "void") return [];
  const params: string[] = [];
  let angle = 0;
  let paren = 0;
  let current = "";
  const flush = (piece: string): void => {
    // PR1 W1 #10: compare the COMPLETE normalized type (all tokens,
    // pointer stars folded onto the type), not just the first token —
    // `unsigned int x` and `unsigned long x` must NOT collapse to
    // `unsigned`. Parameter-name stripping: drop a trailing identifier
    // token when ≥2 tokens remain (the last word of a multi-word
    // declaration is the declarator name, e.g. `unsigned int count` →
    // `unsigned int`); a single-token piece is a bare type and is kept
    // whole. Pointer stars normalize onto the type (`int*` ≡ `int *`)
    // so `char *s` and `char* s` agree.
    const raw = piece
      .replace(/[*[\]]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const star = piece.includes("*") ? "*" : "";
    const toks = raw.length >= 2 ? raw.slice(0, -1) : raw;
    params.push(`${toks.join(" ")}${star}`);
  };
  for (const ch of inner) {
    if (ch === "<") angle++;
    else if (ch === ">") angle = Math.max(0, angle - 1);
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    if (ch === "," && angle === 0 && paren === 0) {
      flush(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) flush(current);
  return params;
}

interface UnificationResult {
  ok: boolean;
  indeterminate: boolean;
  detail: string;
  /** Callee logicals that could not be checked (no approved sig / unsupported shape). */
  indeterminateCallees: string[];
}

/**
 * Approved-callee signature check for a proposed signature (PR1 W1 #6 —
 * previously it compared only the caller's OWN prior signature, so a
 * new caller contradicting an approved callee passed silently).
 *
 * Authority: the caller's call edges (`call_edges` via
 * `logical_members`) to every callee logical with an approved
 * `function` symbol, plus the existing self-referential case (the
 * approved record for THIS logical, when re-proposing). Each approved
 * callee's recorded param types are compared positionally against the
 * proposal's: arity or complete-token mismatch = contradiction.
 *
 * Honest limits (documented, never papered over): a callee with no
 * approved signature, or a parameter shape this tokenizer cannot
 * understand (function-pointer / nested-paren declarations), does NOT
 * establish compatibility — it is reported in
 * `indeterminateCallees` and the signature obligation stays
 * indeterminate (never `satisfied`). When NO callee constraint exists
 * at all the check is vacuously consistent (`ok`, not indeterminate)
 * only because there is nothing to contradict — the caller folds that
 * into the indeterminate set upstream (no call edges / no approved
 * callees ⇒ indeterminate detail, see proposeSymbol).
 */
function unifySignature(
  reaDb: ReaDb,
  projectId: string,
  logicalFunctionId: string,
  proposedSignature: string,
): UnificationResult {
  const unsupported = (sig: string): boolean =>
    sig.includes("(") && /\(\s*\*/.test(sig.slice(sig.indexOf("("))) === true;

  const approvedFor = (lid: string): string | null => {
    const row = reaDb.db
      .prepare(
        "SELECT c_signature FROM symbols WHERE project_id = ? AND logical_function_id = ? AND kind = 'function'",
      )
      .get(projectId, lid) as { c_signature: string } | null;
    return row !== null && row.c_signature.length > 0 ? row.c_signature : null;
  };

  const compare = (calleeId: string, approvedSig: string): UnificationResult | null => {
    const want = extractParamTypes(approvedSig);
    const got = extractParamTypes(proposedSignature);
    if (want.length !== got.length) {
      return {
        ok: false,
        indeterminate: false,
        detail: `arity mismatch vs approved callee ${calleeId} signature: approved ${want.length} params, proposed ${got.length}`,
        indeterminateCallees: [],
      };
    }
    for (let i = 0; i < want.length; i++) {
      if (want[i] !== got[i]) {
        return {
          ok: false,
          indeterminate: false,
          detail: `param ${i} type mismatch vs approved callee ${calleeId} signature: approved '${want[i]}', proposed '${got[i]}'`,
          indeterminateCallees: [],
        };
      }
    }
    return null;
  };

  // Callee logicals reached through the caller's call edges.
  const calleeRows = reaDb.db
    .prepare(
      `SELECT DISTINCT lm2.logical_function_id AS callee_id
       FROM logical_members lm1
       JOIN call_edges ce ON ce.binary_id = lm1.binary_id AND ce.caller_address = lm1.address
       JOIN logical_members lm2 ON lm2.binary_id = ce.binary_id AND lm2.address = ce.callee_address
       WHERE lm1.logical_function_id = ? AND lm1.project_id = ? AND lm2.project_id = ?
       ORDER BY lm2.logical_function_id`,
    )
    .all(logicalFunctionId, projectId, projectId) as Array<{ callee_id: string }>;
  const calleeIds = calleeRows.map((r) => r.callee_id).filter((id) => id !== logicalFunctionId);

  const indeterminate: string[] = [];
  let checked = 0;
  for (const calleeId of calleeIds) {
    const sig = approvedFor(calleeId);
    if (sig === null) {
      indeterminate.push(calleeId);
      continue;
    }
    if (unsupported(sig) || unsupported(proposedSignature)) {
      indeterminate.push(calleeId);
      continue;
    }
    const bad = compare(calleeId, sig);
    if (bad !== null) return bad;
    checked++;
  }

  // Self-referential constraint (unchanged semantics, same message shape
  // the re-proposal test pins): the approved record for THIS logical.
  const selfSig = approvedFor(logicalFunctionId);
  if (selfSig !== null) {
    if (unsupported(selfSig) || unsupported(proposedSignature)) {
      indeterminate.push(logicalFunctionId);
    } else {
      const bad = compare(logicalFunctionId, selfSig);
      if (bad !== null) {
        return {
          ...bad,
          detail: bad.detail.replace(`callee ${logicalFunctionId}`, "approved callee"),
        };
      }
      checked++;
    }
  }

  if (checked === 0) {
    return {
      ok: true,
      indeterminate: true,
      detail:
        "no approved callee signature establishes compatibility (callees unapproved or type shapes unsupported)",
      indeterminateCallees: [...new Set(indeterminate)],
    };
  }
  return {
    ok: true,
    indeterminate: indeterminate.length > 0,
    detail:
      indeterminate.length > 0
        ? `agrees with ${checked} approved callee signature(s); indeterminate for ${indeterminate.length} callee(s): ${[...new Set(indeterminate)].join(", ")}`
        : `signature agrees with ${checked} approved callee signature(s)`,
    indeterminateCallees: [...new Set(indeterminate)],
  };
}

// ---------------------------------------------------------------------------
// Obligation seeding
// ---------------------------------------------------------------------------

const OBLIGATION_KINDS = ["name", "signature", "evidence_anchors"] as const;

/** Seed the finite claim rows for a card on first proposal (idempotent). */
function seedObligations(reaDb: ReaDb, cardId: string, now: string): void {
  for (const kind of OBLIGATION_KINDS) {
    upsertObligation(reaDb, {
      id: `obl:${cardId}:${kind}`,
      card_id: cardId,
      kind,
      status: "pending",
      detail_json: "{}",
      updated_at: now,
    });
  }
}

function setObligation(
  reaDb: ReaDb,
  cardId: string,
  kind: string,
  status: string,
  detail: Record<string, unknown>,
  now: string,
  ownerSha256?: string,
): void {
  upsertObligation(reaDb, {
    id: `obl:${cardId}:${kind}`,
    card_id: cardId,
    kind,
    status,
    detail_json: JSON.stringify(detail),
    owner_sha256: ownerSha256 ?? null,
    updated_at: now,
  });
}

/**
 * Typed name-conflict failure for approval (PR1 W1 #3): thrown by
 * {@link approveCardProposals} BEFORE any caller-side effect when a
 * pending proposal's name is claimed by a different logical (approved
 * symbol or another pending proposal). Exported so callers/routes can
 * distinguish it from obligation blocks and map it to HTTP 409.
 */
export class NameConflictError extends Error {
  readonly proposedName: string;
  readonly conflictingLogicalId: string;
  constructor(proposedName: string, conflictingLogicalId: string) {
    super(
      `approveCardProposals: name '${proposedName}' already claimed by logical ${conflictingLogicalId}`,
    );
    this.name = "NameConflictError";
    this.proposedName = proposedName;
    this.conflictingLogicalId = conflictingLogicalId;
  }
}

/**
 * Supersede every OTHER pending proposal for `(cardId, kind)` (PR1 W1
 * #2): a new submission is the only live candidate for that kind, so a
 * later approval can never accept the rejected attempt alongside the
 * corrected one. Superseded rows move to status `rejected`.
 */
function supersedePendingForCardKind(reaDb: ReaDb, cardId: string, kind: string): void {
  reaDb.db
    .prepare(
      "UPDATE symbol_proposals SET status = 'rejected' WHERE card_id = ? AND kind = ? AND status = 'pending'",
    )
    .run(cardId, kind);
}

/** Non-triviality test for deep-depth report fields (PR1 W1 #1). */
function isNonTrivialText(value: string | undefined): boolean {
  if (value === undefined) return false;
  const t = value.trim();
  if (t.length < 8) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return true;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const obj = parsed as Record<string, unknown>;
  return Object.keys(obj).length > 0;
}

export function withTxForRea<T>(reaDb: ReaDb, fn: () => T): T {
  return reaDb.db.inTransaction ? fn() : reaDb.immediateTransaction(fn);
}

// ---------------------------------------------------------------------------
// proposeSymbol
// ---------------------------------------------------------------------------

/**
 * Validate and record one agent symbol proposal (D23).
 *
 * Order of checks (all inside one immediate transaction):
 * 0. Stage-1 report contract (PR1 W1 #1): ≥1 anchor, non-empty
 *    `summary`, non-empty `c_signature` for kind `function`, and at
 *    `deep` depth non-trivial `algorithm_notes` + `types_json` —
 *    violations → `{ok:false, code:'incomplete_report'}` BEFORE any
 *    proposal row is written (obligations seeded failed). Stage-2
 *    proposals skip this gate (their contract is the target file).
 * 1. C-identifier shape — invalid → `{ok:false, code:'invalid_name'}`.
 * 2. Name claimed by a DIFFERENT logical in `symbols` → stored as
 *    `status='conflict'` with reason, returns `{ok:false, code:'conflict'}`.
 *    A DIFFERENT logical with a live PENDING proposal for the same
 *    `(kind, name)` also conflicts (PR1 W1 #3 propose-time surface:
 *    the second proposal is stored `conflict`, never pends).
 * 3. Anchor resolution — EVERY claim must resolve against the card
 *    logical's OWN members (PR1 W1 #5); any unresolvable anchor →
 *    REJECTED `{ok:false, code:'unresolvable_anchor',
 *    failureClass:'code'}`, nothing stored as pending.
 * 4. Supersede (PR1 W1 #2): prior pending proposals for this
 *    `(card, kind)` → `rejected`, so approval binds to this attempt.
 * 5. Signature unification — contradiction stores the `signature`
 *    obligation `failed`; indeterminate callee coverage stores
 *    `unknown` with detail (proposal pends; approval blocked).
 * 6. Stored `pending` with COMPUTED confidence (agent advisory ignored
 *    for the stored value); obligations seeded/updated.
 */
export function proposeSymbol(
  reaDb: ReaDb,
  proposal: SymbolProposalInput,
  opts: { now?: string; id?: string } = {},
): ProposeResult {
  return reaDb.immediateTransaction((): ProposeResult => {
    const now = opts.now ?? new Date().toISOString();
    const card = getCard(reaDb, proposal.cardId);
    if (card === null) {
      return {
        ok: false,
        code: "invalid_name",
        failureClass: "code",
        reason: `unknown card: ${proposal.cardId}`,
      };
    }
    const projectId = card.project_id;

    if (!C_IDENTIFIER_RE.test(proposal.proposedName)) {
      return {
        ok: false,
        code: "invalid_name",
        failureClass: "code",
        reason: `proposed name is not a valid C identifier: ${proposal.proposedName}`,
      };
    }

    const proposalId =
      opts.id ??
      `prop:${proposal.cardId}:${proposal.proposedName}:${now}:${Math.random().toString(36).slice(2, 8)}`;
    const anchors = extractAnchors(proposal.evidence);

    // 0. Stage-1 report contract (PR1 W1 #1). Mirror of assembler.ts
    // stage1ContractText: full ⇒ name/c_signature/summary/anchors
    // always required; deep additionally algorithm_notes + types_json
    // non-trivial. Rejects BEFORE inserting any proposal row.
    if (card.stage === 1) {
      const missing: string[] = [];
      if (anchors.length === 0) missing.push("evidence anchors (≥1 required)");
      if ((proposal.summary ?? "").trim().length === 0) missing.push("summary");
      if (proposal.kind === "function" && (proposal.cSignature ?? "").trim().length === 0) {
        missing.push("c_signature");
      }
      if (card.report_depth === "deep") {
        if (!isNonTrivialText(proposal.algorithmNotes)) missing.push("algorithm_notes");
        if (!isNonTrivialText(proposal.typesJson)) missing.push("types_json");
      }
      if (missing.length > 0) {
        seedObligations(reaDb, proposal.cardId, now);
        setObligation(
          reaDb,
          proposal.cardId,
          "evidence_anchors",
          "failed",
          {
            reason: `incomplete Stage-1 report: missing ${missing.join(", ")}`,
            missing,
          },
          now,
        );
        return {
          ok: false,
          code: "incomplete_report",
          failureClass: "code",
          reason: `incomplete Stage-1 report for card ${proposal.cardId}: missing ${missing.join(", ")} (evidence:{}/empty fields never pend)`,
        };
      }
    }

    const claim = getSymbolByName(reaDb, projectId, proposal.kind, proposal.proposedName);

    // Name claimed by a different logical's live PENDING proposal
    // (PR1 W1 #3 propose-time surface). First pending wins; the second
    // is stored `conflict` and returns `code:'conflict'` — approval's
    // pre-check (#3, approveCardProposals) is the backstop.
    const pendingConflictRow = reaDb.db
      .prepare(
        `SELECT id, logical_function_id FROM symbol_proposals
         WHERE project_id = ? AND kind = ? AND proposed_name = ? AND status = 'pending'
           AND logical_function_id != ? ORDER BY created_at, id LIMIT 1`,
      )
      .get(projectId, proposal.kind, proposal.proposedName, card.logical_function_id) as {
      id: string;
      logical_function_id: string;
    } | null;

    if (claim !== null && claim.logical_function_id !== card.logical_function_id) {
      insertProposal(reaDb, {
        id: proposalId,
        card_id: proposal.cardId,
        project_id: projectId,
        logical_function_id: card.logical_function_id,
        kind: proposal.kind,
        proposed_name: proposal.proposedName,
        c_signature: proposal.cSignature ?? "",
        summary: proposal.summary ?? "",
        algorithm_notes: proposal.algorithmNotes ?? "",
        types_json: proposal.typesJson ?? "{}",
        evidence_json: JSON.stringify(proposal.evidence),
        confidence: 0,
        status: "conflict",
        conflict_reason: `name '${proposal.proposedName}' already claimed by logical ${claim.logical_function_id}`,
        created_at: now,
      });
      seedObligations(reaDb, proposal.cardId, now);
      setObligation(
        reaDb,
        proposal.cardId,
        "name",
        "failed",
        {
          reason: `name conflict: claimed by logical ${claim.logical_function_id}`,
        },
        now,
      );
      return {
        ok: false,
        code: "conflict",
        failureClass: "code",
        reason: `name '${proposal.proposedName}' already claimed by logical ${claim.logical_function_id}`,
        conflictingLogicalId: claim.logical_function_id,
      };
    }

    if (pendingConflictRow !== null) {
      insertProposal(reaDb, {
        id: proposalId,
        card_id: proposal.cardId,
        project_id: projectId,
        logical_function_id: card.logical_function_id,
        kind: proposal.kind,
        proposed_name: proposal.proposedName,
        c_signature: proposal.cSignature ?? "",
        summary: proposal.summary ?? "",
        algorithm_notes: proposal.algorithmNotes ?? "",
        types_json: proposal.typesJson ?? "{}",
        evidence_json: JSON.stringify(proposal.evidence),
        confidence: 0,
        status: "conflict",
        conflict_reason: `name '${proposal.proposedName}' already claimed by pending proposal ${pendingConflictRow.id} (logical ${pendingConflictRow.logical_function_id})`,
        created_at: now,
      });
      seedObligations(reaDb, proposal.cardId, now);
      setObligation(
        reaDb,
        proposal.cardId,
        "name",
        "failed",
        {
          reason: `name conflict: pending proposal ${pendingConflictRow.id} (logical ${pendingConflictRow.logical_function_id}) claims '${proposal.proposedName}' first`,
        },
        now,
      );
      return {
        ok: false,
        code: "conflict",
        failureClass: "code",
        reason: `name '${proposal.proposedName}' already claimed by pending proposal ${pendingConflictRow.id} (logical ${pendingConflictRow.logical_function_id})`,
        conflictingLogicalId: pendingConflictRow.logical_function_id,
      };
    }

    const unresolved: EvidenceAnchor[] = [];
    for (const a of anchors) {
      if (!resolveAnchor(reaDb, projectId, a, card.logical_function_id)) unresolved.push(a);
    }
    if (unresolved.length > 0) {
      seedObligations(reaDb, proposal.cardId, now);
      setObligation(
        reaDb,
        proposal.cardId,
        "evidence_anchors",
        "failed",
        {
          reason: `${unresolved.length}/${anchors.length} anchors unresolvable`,
          anchors: unresolved,
        },
        now,
      );
      return {
        ok: false,
        code: "unresolvable_anchor",
        failureClass: "code",
        reason: `${unresolved.length}/${anchors.length} evidence anchors unresolvable against stored dump`,
      };
    }

    // Supersede prior attempts for this (card, kind) — approval binds
    // to exactly this latest attempt (PR1 W1 #2).
    supersedePendingForCardKind(reaDb, proposal.cardId, proposal.kind);

    const anchorCoverage = anchors.length === 0 ? 0 : 1;
    const computedConfidence = computeConfidence(anchorCoverage, sourceFactorForAnchors(anchors));

    insertProposal(reaDb, {
      id: proposalId,
      card_id: proposal.cardId,
      project_id: projectId,
      logical_function_id: card.logical_function_id,
      kind: proposal.kind,
      proposed_name: proposal.proposedName,
      c_signature: proposal.cSignature ?? "",
      summary: proposal.summary ?? "",
      algorithm_notes: proposal.algorithmNotes ?? "",
      types_json: proposal.typesJson ?? "{}",
      evidence_json: JSON.stringify(proposal.evidence),
      confidence: computedConfidence,
      status: "pending",
      conflict_reason: null,
      created_at: now,
    });

    seedObligations(reaDb, proposal.cardId, now);
    setObligation(
      reaDb,
      proposal.cardId,
      "evidence_anchors",
      "satisfied",
      {
        anchorsTotal: anchors.length,
        anchorsResolved: anchors.length,
        computedConfidence,
      },
      now,
    );
    // Name obligation (PR1 W1 #8): a claim owned by THIS logical is
    // satisfied (no override needed); `claim` here is same-logical by
    // elimination (different-logical claims conflicted above).
    setObligation(
      reaDb,
      proposal.cardId,
      "name",
      "satisfied",
      {
        proposedName: proposal.proposedName,
        claimedBySameLogical: claim !== null,
      },
      now,
    );

    const unification = unifySignature(
      reaDb,
      projectId,
      card.logical_function_id,
      proposal.cSignature ?? "",
    );
    if (!unification.ok) {
      setObligation(
        reaDb,
        proposal.cardId,
        "signature",
        "failed",
        {
          detail: unification.detail,
        },
        now,
      );
    } else if (unification.indeterminate) {
      // No approved callee establishes compatibility — indeterminate,
      // NEVER satisfied (PR1 W1 #6). The obligation stays blocking.
      setObligation(
        reaDb,
        proposal.cardId,
        "signature",
        "unknown",
        {
          detail: unification.detail,
          indeterminateCallees: unification.indeterminateCallees,
        },
        now,
      );
    } else {
      setObligation(
        reaDb,
        proposal.cardId,
        "signature",
        "satisfied",
        {
          detail: unification.detail,
        },
        now,
      );
    }

    return { ok: true, proposalId, computedConfidence, anchorCoverage, status: "pending" };
  });
}

// ---------------------------------------------------------------------------
// approveCardProposals
// ---------------------------------------------------------------------------

/**
 * Reject a card's pending proposals (PR1 W1 #2 — route-side reject
 * (`POST /api/cards/:id/reject`, transitions `in_review→ready`) calls
 * this so the rejected attempt can never be promoted by a later
 * approval: every pending proposal for the card moves to `rejected`
 * and the obligations are reset to `pending` (fail-closed ledger —
 * a corrected submission must re-satisfy them).
 *
 * Idempotent; safe on cards with no pending proposals. Runs in the
 * ambient transaction when present.
 */
export function rejectCardProposals(reaDb: ReaDb, cardId: string): void {
  withTxForRea(reaDb, () => {
    const card = getCard(reaDb, cardId);
    if (card === null) throw new Error(`rejectCardProposals: unknown card ${cardId}`);
    const now = new Date().toISOString();
    reaDb.db
      .prepare(
        "UPDATE symbol_proposals SET status = 'rejected' WHERE card_id = ? AND status = 'pending'",
      )
      .run(cardId);
    // Reset the ledger: prior satisfaction belonged to the rejected
    // attempt and must not carry over to a corrected submission.
    for (const kind of OBLIGATION_KINDS) {
      setObligation(
        reaDb,
        cardId,
        kind,
        "pending",
        { reason: "card rejected; awaiting resubmission" },
        now,
      );
    }
  });
}

/**
 * Atomically approve a card's pending proposals (D14/D23):
 * promote pending → `symbols` (version bump on re-approval), mark
 * obligations satisfied where closed, cascade stale to callers when
 * a name/signature changed ({@link markCallersStale}), recompute
 * unlocks ({@link recomputeUnblockedCards}), and regenerate the
 * deterministic exports ({@link exportArtifacts}).
 *
 * Approval is blocked while any required obligation is not
 * `satisfied` — unless `opts.overrideReason` is recorded (the
 * obligations then carry the override reason; D23 explicit override).
 * Runs inside `immediateTransaction` (joins an ambient transaction
 * when the server opens one, matching the scheduler seam).
 *
 * PR1 W1 #4 (Stage-1 eligibility): a Stage-1 card with no eligible
 * report (no pending proposal, or required obligations empty) is
 * NEVER flipped to `approved` — approval throws instead of unlocking
 * Stage 2. The Stage-2 no-proposal path is preserved (approval is a
 * pure status flip with no symbol promotion).
 *
 * PR1 W1 #3 (name pre-check): every pending proposal's name is
 * validated against `symbols` AND other cards' pending proposals
 * BEFORE the card status flip and BEFORE any promotions; a conflict
 * throws {@link NameConflictError} cleanly so callers can run this
 * BEFORE caller-side effects (worktree merge/removal). Approval binds
 * to the latest attempt per kind (superseded rows are `rejected`,
 * #2): only `pending` rows promote.
 */
export function approveCardProposals(
  reaDb: ReaDb,
  cardId: string,
  opts: ApproveOptions & { idSuffix?: string } = {},
): ApproveSummary {
  return withTxForRea(reaDb, () => {
    const now = opts.now ?? new Date().toISOString();
    const card = getCard(reaDb, cardId);
    if (card === null) throw new Error(`approveCardProposals: unknown card ${cardId}`);
    // Status guard FIRST (PR1 #17): a caller that requires a specific
    // status (routes: `in_review`) aborts here if a reject won the race.
    if (opts.requireStatus !== undefined && card.status !== opts.requireStatus) {
      throw new Error(
        `approveCardProposals: card ${cardId} is ${card.status}, required ${opts.requireStatus} (approval aborted before any side effect)`,
      );
    }
    const projectId = card.project_id;

    const obligations = reaDb.db
      .prepare("SELECT kind, status FROM obligations WHERE card_id = ? ORDER BY kind")
      .all(cardId) as Array<{ kind: string; status: string }>;
    const blocking = obligations.filter((o) => o.status !== "satisfied");
    if (
      blocking.length > 0 &&
      (opts.overrideReason === undefined || opts.overrideReason.length === 0)
    ) {
      throw new Error(
        `approveCardProposals: obligations not satisfied for card ${cardId}: ${blocking.map((o) => `${o.kind}=${o.status}`).join(", ")} (record an explicit override to proceed)`,
      );
    }
    if (blocking.length > 0 && opts.overrideReason !== undefined) {
      for (const o of blocking) {
        setObligation(
          reaDb,
          cardId,
          o.kind,
          "satisfied",
          {
            override: true,
            reason: opts.overrideReason,
          },
          now,
        );
      }
    }

    const pending = listPendingProposalsByCard(reaDb, cardId);

    // Stage-1 eligibility (PR1 W1 #4): no pending proposal or an empty
    // obligation ledger means there is no eligible Stage-1 report —
    // fail closed instead of flipping status and unlocking Stage 2.
    // Stage-2 keeps its no-proposal path (pure status flip).
    if (card.stage === 1) {
      if (pending.length === 0) {
        throw new Error(
          `approveCardProposals: Stage-1 card ${cardId} has no pending proposal (no eligible Stage-1 report); refusing to approve`,
        );
      }
      if (obligations.length === 0 && opts.overrideReason === undefined) {
        throw new Error(
          `approveCardProposals: Stage-1 card ${cardId} has no obligations (no eligible Stage-1 report); refusing to approve`,
        );
      }
    }

    // Name pre-check (PR1 W1 #3): validate every pending proposal's
    // name against approved symbols AND other cards' pending
    // proposals BEFORE the status flip and BEFORE any insert — a
    // conflict throws NameConflictError with zero side effects, so
    // callers never reach git/worktree effects on a doomed approval.
    for (const p of pending) {
      const claim = getSymbolByName(reaDb, projectId, p.kind, p.proposed_name);
      if (claim !== null && claim.logical_function_id !== p.logical_function_id) {
        throw new NameConflictError(p.proposed_name, claim.logical_function_id);
      }
      const otherPending = reaDb.db
        .prepare(
          `SELECT logical_function_id FROM symbol_proposals
           WHERE project_id = ? AND kind = ? AND proposed_name = ? AND status = 'pending'
             AND card_id != ? AND logical_function_id != ? LIMIT 1`,
        )
        .get(projectId, p.kind, p.proposed_name, cardId, p.logical_function_id) as {
        logical_function_id: string;
      } | null;
      if (otherPending !== null) {
        throw new NameConflictError(p.proposed_name, otherPending.logical_function_id);
      }
    }

    // Atomic approval (D14): when the card sits in_review (the M7/M9
    // human-approve shape), transitionCard flips it to approved as
    // part of this same transaction — unlock math (M4) keys off card
    // status, so the promotion must land together with the status.
    // Non-in_review cards (direct registry calls, tests) are left
    // untouched: no illegal transition is ever attempted.
    const freshCard = getCard(reaDb, cardId);
    if (freshCard !== null && freshCard.status === "in_review") {
      transitionCard(reaDb, cardId, "approved", { now });
    }

    const promoted: ProposalSummary[] = [];
    const staled = new Set<string>();

    for (const p of pending) {
      const existing = reaDb.db
        .prepare(
          "SELECT canonical_name, c_signature, version FROM symbols WHERE project_id = ? AND logical_function_id = ? AND kind = ?",
        )
        .get(projectId, p.logical_function_id, p.kind) as {
        canonical_name: string;
        c_signature: string;
        version: number;
      } | null;
      const changed =
        existing !== null &&
        (existing.canonical_name !== p.proposed_name || existing.c_signature !== p.c_signature);
      const version = existing === null ? 1 : existing.version + 1;

      insertSymbol(reaDb, {
        project_id: projectId,
        logical_function_id: p.logical_function_id,
        kind: p.kind,
        canonical_name: p.proposed_name,
        c_signature: p.c_signature,
        summary: p.summary,
        confidence: p.confidence,
        source: "agent",
        version,
        approved_by_card_id: cardId,
        updated_at: now,
      });

      promoted.push({
        proposalId: p.id,
        logicalFunctionId: p.logical_function_id,
        kind: p.kind,
        canonicalName: p.proposed_name,
        version,
      });

      reaDb.db
        .prepare(
          "UPDATE symbol_proposals SET status = 'accepted' WHERE id = ? AND status = 'pending'",
        )
        .run(p.id);

      if (changed) {
        const n = markCallersStale(reaDb, projectId, p.logical_function_id);
        if (n > 0) staled.add(p.logical_function_id);
      }
    }

    const unblocked = recomputeUnblockedCards(reaDb, projectId);
    const exported = exportArtifacts(reaDb, projectId);

    return {
      cardId,
      projectId,
      promoted,
      staledLogicalIds: [...staled].sort(),
      unblocked,
      exportSha256: exported.sha256,
    };
  });
}
