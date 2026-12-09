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
 *    strings/disassembly). Unresolvable → proposal REJECTED as
 *    `failure_class='code'` (`{ok:false, code:'unresolvable_anchor'}`),
 *    NOT stored as pending.
 * 2. **Computed confidence** = anchorCoverage × sourceFactor, clamped
 *    [0,1]. Source factors are the prepass-calibrated constants:
 *    exact-anchor 1.0, reflection 0.9 — agent proposals are
 *    anchor-backed by construction, so their documented factor is
 *    `AGENT_SOURCE_FACTOR = 1.0` multiplied by partial-anchor coverage
 *    (anchors that resolve / anchors total). The agent's own number is
 *    advisory only and never stored as the computed value.
 * 3. **Signature unification** — proposed `c_signature` parameter
 *    types are extracted (regex/split; see limits below) and compared
 *    against the project's approved callee records: a proposed
 *    function whose signature contradicts an approved callee's
 *    recorded types at the same position fails the `signature`
 *    obligation (stored with detail; the proposal may still pend but
 *    the obligation blocks approval — D23). Limits: types are compared
 *    as normalized tokens; pointer stars / whitespace normalized away;
 *    names inside the signature are ignored; arity mismatch against
 *    the calendar of approved callees for THIS logical is a
 *    contradiction only when the callee is self-referential.
 * 4. **Obligations** — seeded on first proposal per card:
 *    `name`, `signature`, `evidence_anchors` (rows in `obligations`).
 *    Approval requires every required obligation `satisfied`
 *    (or an explicit recorded override) — D23.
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
 * Source factors for computed confidence (D23):
 * - `exact_anchor`: every anchor resolves exactly → 1.0
 * - `reflection`: rtype-anchored claims → 0.9
 * - `agent`: agent proposals are anchor-backed by construction, so the
 *   factor is 1.0 and the computed confidence is the anchor-coverage
 *   ratio itself (partial coverage lowers it proportionally).
 */
export const SOURCE_FACTORS = {
  exact_anchor: 1.0,
  reflection: 0.9,
  agent: 1.0,
} as const;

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
      code: "invalid_name" | "conflict" | "unresolvable_anchor";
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
 * - the anchor-kind leg: `disasm_offset` within the disassembly
 *   length / `string_xref` present in `strings_json` / `rtype_va`
 *   present (in strings or disassembly text).
 */
export function resolveAnchor(reaDb: ReaDb, projectId: string, anchor: EvidenceAnchor): boolean {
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

  if (anchor.disasm_offset !== undefined) {
    const off = anchor.disasm_offset;
    if (!Number.isInteger(off) || off < 0 || off >= Math.max(1, inst.disassembly.length)) {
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
 * Extract the parameter-type token list from a C-style signature.
 *
 * Deterministic limits (documented per D23): the parameter list is
 * taken between the first `(` and its matching `)` (paren depth
 * counted); parameters split on top-level commas (angle-bracket /
 * paren aware); each parameter is reduced to its TYPE token — the
 * last whitespace-separated word that is not the parameter name —
 * with `*` and whitespace normalized away. `void` / empty ⇒ `[]`.
 * Function-pointer parameters and templates are NOT understood beyond
 * this tokenization; contradictions are only signalled on exact
 * normalized-token mismatches at the same position.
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
    const tokens = piece
      .replace(/\*/g, " * ")
      .split(/\s+/)
      .map((t) => t.replace(/[*[\]]/g, ""))
      .filter((t) => t.length > 0 && t !== "*");
    // Type token = first token (return-type style) of the declaration,
    // unless the declaration is a bare type. Parameter names ignored.
    const typeTok = tokens[0] ?? "";
    params.push(typeTok);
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
  detail: string;
}

/**
 * Compare a proposed signature against the project's approved callee
 * records for the SAME logical (self-referential constraints: the
 * approved record, if any, for this logical's callees is the
 * authority). In M5 the deterministic authority is the approved
 * symbol of any callee whose name the proposal's signature calls —
 * simplified here to: the approved symbol for THIS logical, when it
 * exists, must agree positionally. A positional type-token mismatch
 * or an arity mismatch is a contradiction.
 */
function unifySignature(
  reaDb: ReaDb,
  projectId: string,
  logicalFunctionId: string,
  proposedSignature: string,
): UnificationResult {
  const approved = reaDb.db
    .prepare(
      "SELECT c_signature FROM symbols WHERE project_id = ? AND logical_function_id = ? AND kind = 'function'",
    )
    .get(projectId, logicalFunctionId) as { c_signature: string } | null;
  if (approved === null || approved.c_signature.length === 0) {
    return { ok: true, detail: "no approved callee constraint for this logical" };
  }
  const want = extractParamTypes(approved.c_signature);
  const got = extractParamTypes(proposedSignature);
  if (want.length !== got.length) {
    return {
      ok: false,
      detail: `arity mismatch vs approved callee signature: approved ${want.length} params, proposed ${got.length}`,
    };
  }
  for (let i = 0; i < want.length; i++) {
    if (want[i] !== got[i]) {
      return {
        ok: false,
        detail: `param ${i} type mismatch vs approved callee signature: approved '${want[i]}', proposed '${got[i]}'`,
      };
    }
  }
  return { ok: true, detail: "signature agrees with approved callee constraints" };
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
 * 1. C-identifier shape — invalid → `{ok:false, code:'invalid_name'}`.
 * 2. Name claimed by a DIFFERENT logical in `symbols` → stored as
 *    `status='conflict'` with reason, returns `{ok:false, code:'conflict'}`.
 * 3. Anchor resolution — EVERY claim must resolve; any unresolvable
 *    anchor → REJECTED `{ok:false, code:'unresolvable_anchor',
 *    failureClass:'code'}`, nothing stored as pending.
 * 4. Signature unification — contradiction stores the `signature`
 *    obligation `failed` (proposal may still pend; approval blocked).
 * 5. Stored `pending` with COMPUTED confidence (agent advisory ignored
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

    const claim = getSymbolByName(reaDb, projectId, proposal.kind, proposal.proposedName);
    const proposalId =
      opts.id ??
      `prop:${proposal.cardId}:${proposal.proposedName}:${now}:${Math.random().toString(36).slice(2, 8)}`;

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

    const anchors = extractAnchors(proposal.evidence);
    const unresolved: EvidenceAnchor[] = [];
    for (const a of anchors) {
      if (!resolveAnchor(reaDb, projectId, a)) unresolved.push(a);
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

    const anchorCoverage = anchors.length === 0 ? 0 : 1;
    const computedConfidence = computeConfidence(anchorCoverage, SOURCE_FACTORS.agent);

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
    setObligation(
      reaDb,
      proposal.cardId,
      "name",
      claim === null ? "satisfied" : "pending",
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
    if (unification.ok) {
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
    } else {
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
    }

    return { ok: true, proposalId, computedConfidence, anchorCoverage, status: "pending" };
  });
}

// ---------------------------------------------------------------------------
// approveCardProposals
// ---------------------------------------------------------------------------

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

    const pending = listPendingProposalsByCard(reaDb, cardId);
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
