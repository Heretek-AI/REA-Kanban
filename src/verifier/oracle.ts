/**
 * Oracle differential harness (spec §7 M10.2, D23/D24, D16).
 *
 * **Verifier-side ONLY.** This module must never be imported by
 * `src/agents/**`, `src/dispatch/**`, or `src/gates/**` (the M10
 * import-graph proof greps that). It compares a candidate
 * reimplementation against a ground-truth oracle function on
 * deterministically generated inputs derived from an approved
 * signature.
 *
 * Verdict model (D23, honest by construction):
 * - `PROVEN` is **reserved** and never emitted by this harness:
 *   finite testing cannot prove equivalence. It is emitted only
 *   when `runOracleComparison` is handed
 *   `proof: { kind: "identical", oracleDigest, candidateDigest }`
 *   with both digests equal non-empty hex AND the two functions
 *   produce byte-identical serialized outputs on every case —
 *   the degenerate "same bytes" case, not a test-pass claim.
 * - `TESTED_ONLY` — every generated case agreed (finite-pass).
 *   The label states exactly what happened; a pass never reads
 *   as proof.
 * - `MISMATCH` — the first disagreeing case is preserved
 *   verbatim (input + both outputs) as a regression case (D23).
 * - `INCONCLUSIVE` — no oracle and/or no candidate was supplied
 *   (or the case list is empty): nothing was compared, so nothing
 *   is claimed.
 *
 * Input generation is pure and seeded: the same
 * `(signature, seed)` always yields the same case sequence.
 * Boundary scalars cover 0, ±1, integer min/max, float
 * min/max/epsilon/NaN/±Infinity, empty/nil, and malformed
 * values. Seeded randomness (mulberry32) fills the remaining
 * slots so "random" coverage is reproducible across runs and
 * machines.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameter/result kinds the generator understands (subset of D23's
 *  signature surface; unknown kinds degrade to boundary strings). */
export type OracleParamKind =
  | "int"
  | "int8"
  | "int16"
  | "int32"
  | "int64"
  | "uint"
  | "uint8"
  | "uint16"
  | "uint32"
  | "uint64"
  | "float32"
  | "float64"
  | "bool"
  | "string"
  | "bytes"
  | "slice"
  | "pointer"
  | "any";

/** One parameter of the approved signature the oracle was built from. */
export interface OracleParam {
  /** Parameter name (used for readable case labels). */
  name: string;
  /** Value kind driving boundary generation. */
  kind: OracleParamKind;
  /** Declared type text (kept for diagnostics; unused by generation). */
  typeText?: string;
}

/** The approved signature reduced to what case generation needs. */
export interface OracleSignature {
  /** Function name (diagnostics only). */
  name: string;
  /** Parameters in declaration order. */
  params: OracleParam[];
}

/** One generated differential case: a single argument vector. */
export interface OracleCase {
  /** Stable, seed-derived label (`case-0007-int-min`, …). */
  id: string;
  /** Argument values, in parameter order. */
  args: unknown[];
  /** Human-readable tag describing why this case exists. */
  tag: string;
}

/** Oracle verdicts (D23). See the module header for emission rules. */
export type OracleVerdict = "PROVEN" | "TESTED_ONLY" | "MISMATCH" | "INCONCLUSIVE";

/** The first disagreement, preserved verbatim as a regression input. */
export interface OracleMismatch {
  caseId: string;
  tag: string;
  args: unknown[];
  /** Serialized oracle output (`stableSerialize`). */
  oracleOutput: string;
  /** Serialized candidate output (`stableSerialize`). */
  candidateOutput: string;
}

/** Optional formal-proof claim for `PROVEN` (identical-bytes only). */
export interface OracleProof {
  kind: "identical";
  oracleDigest: string;
  candidateDigest: string;
}

/** Outcome of one differential run. */
export interface OracleComparisonResult {
  verdict: OracleVerdict;
  /** Cases actually compared (0 when INCONCLUSIVE). */
  casesRun: number;
  /** First failing case (MISMATCH only; null otherwise). */
  mismatch: OracleMismatch | null;
  /** Digest of the case-id sequence (regression corpus identity). */
  caseCorpusSha256: string;
  /** Why the verdict is what it is (never empty). */
  rationale: string;
  /** The exact cases that were run (corpus for regression replay). */
  cases: OracleCase[];
}

/** Inputs to {@link runOracleComparison}. */
export interface OracleComparisonInput {
  /** Ground-truth function (harness-side only, D16). */
  oracleFn: ((...args: unknown[]) => unknown) | null;
  /** Candidate reimplementation under test. */
  candidateFn: ((...args: unknown[]) => unknown) | null;
  /** Cases to compare (from `generateOracleCases`). */
  cases: readonly OracleCase[];
  /** Optional identical-bytes proof enabling `PROVEN` (see header). */
  proof?: OracleProof | null;
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

// mulberry32 — tiny seeded PRNG (public domain algorithm). Pure JS
// arithmetic, identical across runtimes for a given seed.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit hash of a string (corpus digest; dependency-free). */
function fnv1a32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Serialize a value deterministically for equality comparison:
 * sorted object keys, NaN/±Infinity/-0 distinguished, `undefined`
 * explicit, bigint suffixed. Two outputs are "equal" for the
 * harness iff their serializations are byte-identical.
 */
export function stableSerialize(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Number.POSITIVE_INFINITY) return "Infinity";
    if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
    if (Object.is(value, -0)) return "-0";
    return String(value);
  }
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(record[k])}`).join(",")}}`;
  }
  return `other:${typeof value}`;
}

function intBounds(kind: OracleParamKind): { min: number; max: number } {
  switch (kind) {
    case "int8":
      return { min: -128, max: 127 };
    case "int16":
      return { min: -32768, max: 32767 };
    case "int32":
      return { min: -2147483648, max: 2147483647 };
    case "uint8":
      return { min: 0, max: 255 };
    case "uint16":
      return { min: 0, max: 65535 };
    case "uint32":
      return { min: 0, max: 4294967295 };
    default:
      // int / int64 / uint / uint64 / pointer: JS numbers are exact
      // to 2^53; use the safe-integer bounds (documented limit).
      return { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER };
  }
}

/** Boundary scalar pool for one parameter kind (deterministic order). */
function boundaryPool(kind: OracleParamKind): unknown[] {
  switch (kind) {
    case "int":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "pointer": {
      const { min, max } = intBounds(kind);
      return [0, 1, -1, 2, -2, min, max, min + 1, max - 1];
    }
    case "uint":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64": {
      const { min, max } = intBounds(kind);
      return [0, 1, 2, min, max, max - 1];
    }
    case "float32":
    case "float64":
      return [
        0,
        -0,
        1,
        -1,
        0.5,
        -0.5,
        Number.EPSILON,
        Number.MAX_VALUE,
        Number.MIN_VALUE,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ];
    case "bool":
      return [true, false];
    case "string":
      return ["", "a", " ", "\u0000", "x".repeat(64), "héllo", "\u0001"];
    case "bytes":
    case "slice":
      return [[], null, [0], [1, 2, 3], ["a"], [[1], [2]]];
    case "any":
      return [null, undefined, 0, "", [], {}, true, "\u0000\ufffdmalformed"];
    default:
      return [null, 0, ""];
  }
}

/** One seeded-random value for a parameter kind (rng-driven). */
function randomValue(kind: OracleParamKind, rng: () => number): unknown {
  switch (kind) {
    case "int":
    case "int8":
    case "int16":
    case "int32":
    case "int64":
    case "pointer": {
      const { min, max } = intBounds(kind);
      return Math.floor(min + rng() * (max - min + 1));
    }
    case "uint":
    case "uint8":
    case "uint16":
    case "uint32":
    case "uint64": {
      const { max } = intBounds(kind);
      return Math.floor(rng() * (max + 1));
    }
    case "float32":
    case "float64":
      return (rng() - 0.5) * 2 * 1e6;
    case "bool":
      return rng() < 0.5;
    case "string": {
      const alphabet = "abcXYZ012 \n\t\x00";
      const len = Math.floor(rng() * 17);
      let out = "";
      for (let i = 0; i < len; i++) {
        out += alphabet[Math.floor(rng() * alphabet.length)] ?? "";
      }
      return out;
    }
    case "bytes":
    case "slice": {
      const len = Math.floor(rng() * 5);
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) out.push(Math.floor(rng() * 256));
      return out;
    }
    default:
      return rng() < 0.5 ? Math.floor(rng() * 1000) : `v${Math.floor(rng() * 1000)}`;
  }
}

/**
 * Generate deterministic differential cases from an approved
 * signature (pure: same `(signature, seed)` ⇒ identical cases
 * on every machine).
 *
 * Layout:
 * - one all-zero-ish baseline case;
 * - per parameter, one case per boundary value with all other
 *   parameters fixed at their first boundary value;
 * - `randomCount` seeded-random cases (default 8);
 * - one malformed case: string-typed params get a NUL-laced
 *   string, numeric params get `NaN`, others get `undefined`.
 *
 * Case ids are `case-<NNNN>-<tag>` so a corpus digest (see
 * {@link runOracleComparison}) identifies the exact suite.
 */
export function generateOracleCases(
  signature: OracleSignature,
  seed: number,
  opts: { randomCount?: number } = {},
): OracleCase[] {
  const randomCount = opts.randomCount ?? 8;
  const rng = mulberry32(seed);
  const cases: OracleCase[] = [];
  let counter = 0;
  const push = (args: unknown[], tag: string): void => {
    cases.push({ id: `case-${String(counter).padStart(4, "0")}-${tag}`, args, tag });
    counter++;
  };

  if (signature.params.length === 0) {
    push([], "no-args");
    for (let i = 0; i < randomCount; i++) push([], "random-no-params");
    return cases;
  }

  const pools = signature.params.map((p) => boundaryPool(p.kind));
  const firsts = pools.map((pool) => pool[0] as unknown);

  push([...firsts], "baseline");
  for (let pi = 0; pi < signature.params.length; pi++) {
    const param = signature.params[pi] as OracleParam;
    const pool = pools[pi] as unknown[];
    for (let vi = 0; vi < pool.length; vi++) {
      const args = [...firsts];
      args[pi] = pool[vi] as unknown;
      push(args, `${param.name}-boundary-${vi}`);
    }
  }

  for (let i = 0; i < randomCount; i++) {
    push(
      signature.params.map((p) => randomValue(p.kind, rng)),
      "random",
    );
  }

  const malformed = signature.params.map((p) => {
    switch (p.kind) {
      case "string":
        return "\u0000\ufffdmalformed";
      case "int":
      case "int8":
      case "int16":
      case "int32":
      case "int64":
      case "uint":
      case "uint8":
      case "uint16":
      case "uint32":
      case "uint64":
      case "float32":
      case "float64":
      case "pointer":
        return Number.NaN;
      default:
        return undefined;
    }
  });
  push(malformed, "malformed");

  return cases;
}

/** Digest of a case corpus (id sequence + serialized args). */
export function caseCorpusDigest(cases: readonly OracleCase[]): string {
  const body = cases.map((c) => `${c.id}=${stableSerialize(c.args)}`).join("\n");
  return fnv1a32(body);
}

/** True iff `proof` claims identical-bytes equality with real digests. */
function proofIsIdentical(proof: OracleProof | null | undefined): boolean {
  return (
    proof !== null &&
    proof !== undefined &&
    proof.kind === "identical" &&
    /^[0-9a-f]{64}$/.test(proof.oracleDigest) &&
    /^[0-9a-f]{64}$/.test(proof.candidateDigest) &&
    proof.oracleDigest === proof.candidateDigest
  );
}

/**
 * Run the differential comparison. Pure and synchronous: both
 * functions are called once per case; a throwing side is compared
 * as `thrown:<message>` so a throw-vs-value mismatch is a real
 * `MISMATCH`, and throw-vs-same-throw is an agreement.
 *
 * Verdicts per the module header — finite passes NEVER yield
 * `PROVEN`; that label requires `proofIsIdentical` plus
 * byte-identical outputs on every case.
 */
export function runOracleComparison(input: OracleComparisonInput): OracleComparisonResult {
  const { oracleFn, candidateFn, cases } = input;
  const caseCorpusSha256 = caseCorpusDigest(cases);

  if (oracleFn === null || candidateFn === null) {
    const missing = [oracleFn === null ? "oracle" : null, candidateFn === null ? "candidate" : null]
      .filter((m) => m !== null)
      .join(" and ");
    return {
      verdict: "INCONCLUSIVE",
      casesRun: 0,
      mismatch: null,
      caseCorpusSha256,
      rationale: `${missing} function not supplied; nothing was compared`,
      cases: [],
    };
  }
  if (cases.length === 0) {
    return {
      verdict: "INCONCLUSIVE",
      casesRun: 0,
      mismatch: null,
      caseCorpusSha256,
      rationale: "no cases supplied; nothing was compared",
      cases: [],
    };
  }

  const call = (fn: (...args: unknown[]) => unknown, args: unknown[]): string => {
    try {
      return `ok:${stableSerialize(fn(...args))}`;
    } catch (cause) {
      return `thrown:${cause instanceof Error ? cause.message : String(cause)}`;
    }
  };

  let run = 0;
  for (const c of cases) {
    const oracleOutput = call(oracleFn, c.args);
    const candidateOutput = call(candidateFn, c.args);
    run++;
    if (oracleOutput !== candidateOutput) {
      return {
        verdict: "MISMATCH",
        casesRun: run,
        mismatch: {
          caseId: c.id,
          tag: c.tag,
          args: [...c.args],
          oracleOutput,
          candidateOutput,
        },
        caseCorpusSha256,
        rationale: `candidate disagrees with oracle on case ${c.id} (${c.tag})`,
        cases: cases.slice(0, run),
      };
    }
  }

  if (proofIsIdentical(input.proof)) {
    return {
      verdict: "PROVEN",
      casesRun: run,
      mismatch: null,
      caseCorpusSha256,
      rationale:
        "identical-byte proof supplied (equal 64-hex digests) and every case agreed; reserved PROVEN label",
      cases: [...cases],
    };
  }
  return {
    verdict: "TESTED_ONLY",
    casesRun: run,
    mismatch: null,
    caseCorpusSha256,
    rationale: `all ${run} finite cases agreed; finite tests never prove equivalence`,
    cases: [...cases],
  };
}

// ---------------------------------------------------------------------------
// Ground-truth scoring (harness-side only, D16)
//
// `scoreStage1` compares agent proposals against verifier-held ground
// truth. Scoring is the simple deterministic scheme the spec's M10
// acceptance describes ("exact name/signature match vs. ground truth"):
// - nameMatch: proposed canonical name === ground-truth name;
// - signatureMatch: normalized signatures equal (whitespace collapsed,
//   trailing semicolons stripped — exact-match *modulo* formatting, not
//   semantic equivalence);
// - per-symbol Jaccard-lite over the union of logical keys scores how
//   much of the expected set was recovered at all.
// ---------------------------------------------------------------------------

/** One ground-truth function (verifier-only source facts, D16). */
export interface GroundTruthFunction {
  /** Canonical Go symbol (logical key). */
  canonicalKey: string;
  /** Expected canonical name. */
  expectedName: string;
  /** Expected signature (Go-style or C-style; normalized before compare). */
  expectedSignature: string;
}

/** One Stage-1 proposal under scoring. */
export interface ScoredProposal {
  /** Logical key the proposal targets. */
  canonicalKey: string;
  /** Proposed canonical name. */
  proposedName: string;
  /** Proposed signature. */
  proposedSignature: string;
}

/** Scoring outcome for one proposal set vs. ground truth. */
export interface Stage1Score {
  /** Proposals scored. */
  total: number;
  /** Exact name matches. */
  nameMatches: number;
  /** Exact (normalized) signature matches. */
  signatureMatches: number;
  /** Both name and signature matched. */
  fullMatches: number;
  /** Jaccard over logical-key sets: matched / (expected ∪ proposed). */
  jaccardLite: number;
  /** Per-proposal detail rows (input order preserved). */
  rows: Array<{
    canonicalKey: string;
    nameMatch: boolean;
    signatureMatch: boolean;
  }>;
}

/** Normalize a signature for exact-match scoring (whitespace/semicolon-blind). */
export function normalizeSignatureForScoring(signature: string): string {
  return signature.trim().replace(/\s+/g, " ").replace(/;+$/, "").trim();
}

/**
 * Score Stage-1 proposals against verifier-held ground truth
 * (exact name/signature match rates + Jaccard-lite coverage).
 * Pure and deterministic; harness-side only (D16) — the ground
 * truth argument must never be passed into an agent bundle.
 */
export function scoreStage1(
  proposals: readonly ScoredProposal[],
  groundTruth: readonly GroundTruthFunction[],
): Stage1Score {
  const truthByKey = new Map<string, GroundTruthFunction>();
  for (const g of groundTruth) truthByKey.set(g.canonicalKey, g);

  let nameMatches = 0;
  let signatureMatches = 0;
  let fullMatches = 0;
  const rows: Stage1Score["rows"] = [];
  const proposedKeys = new Set<string>();

  for (const p of proposals) {
    proposedKeys.add(p.canonicalKey);
    const truth = truthByKey.get(p.canonicalKey);
    const nameMatch = truth !== undefined && p.proposedName === truth.expectedName;
    const signatureMatch =
      truth !== undefined &&
      normalizeSignatureForScoring(p.proposedSignature) ===
        normalizeSignatureForScoring(truth.expectedSignature);
    if (nameMatch) nameMatches++;
    if (signatureMatch) signatureMatches++;
    if (nameMatch && signatureMatch) fullMatches++;
    rows.push({ canonicalKey: p.canonicalKey, nameMatch, signatureMatch });
  }

  const truthKeys = new Set(truthByKey.keys());
  let shared = 0;
  for (const k of proposedKeys) {
    if (truthKeys.has(k)) shared++;
  }
  const union = new Set([...truthKeys, ...proposedKeys]).size;
  const jaccardLite = union === 0 ? 1 : shared / union;

  return {
    total: proposals.length,
    nameMatches,
    signatureMatches,
    fullMatches,
    jaccardLite,
    rows,
  };
}
