import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import {
  addMember,
  getBinaryByPlatform,
  getLogicalByKey,
  getSymbolByLogical,
  insertBinary,
  insertCallEdge,
  insertFunctionInstance,
  insertLogicalFunction,
  insertSymbol,
} from "../db/queries";
import { slugifySymbol } from "../git/worktree";
import { demoteInconsistentReadyCards, seedInitialCards } from "../scheduler/state-machine";
import { ensureContainer, ReaMcpClient } from "./client";
import {
  type FunctionOrigin,
  fingerprintBinary,
  type PrepassEdge,
  type PrepassFunction,
  runPrepass,
} from "./prepass";
import {
  type BinaryOverviewNormalized,
  type InventoryRecord,
  parseAnalyzeDossier,
  parseBinaryOverview,
  parseInventoryPageRow,
  parseInventorySummary,
  parseOpenBinaryResult,
} from "./schema";

/**
 * Binary importer (spec §7 M3.4, D3/D5/D6/D11/D22/D23).
 *
 * MERGE: pre-pass (unstrip) + REA dump → `binaries` /
 * `function_instances` / `logical_functions` (with `origin`) /
 * `logical_members` / `call_edges`. Canonical key = pre-pass Go symbol
 * path, else `instance:<binary>:<address>` — never guess-merged (D22:
 * cross-binary keys come from the pre-pass, never guessed; PR1 #3 — the
 * REA name is display-only without a proven Go symbol). Evidence
 * (PR1 #1): strings inventories are paged and joined per instance by
 * address, and `analyze_function` dossiers are fetched for OWN-logical
 * instances only (paged batch with progress; a full 38k-dossier fetch
 * at ~8s/function is prohibitive — see the evidence options below);
 * re-import upserts never blank stored evidence (queries.ts CASE).
 *
 * AUTO-RESOLVE (D22): stdlib/runtime/vendor logicals with a recovered
 * signature get `symbols(source='prepass', confidence=1.0)` rows and NO
 * cards. Cards for remaining (`own`) logicals are seeded through the
 * {@link seedCards} seam, which delegates to the M4 scheduler
 * (`scheduler/state-machine.ts: seedInitialCards`): Tarjan wave
 * metadata, per-card unlock readiness (D8), SCC unit-unlock (D9), and
 * `report_depth` assignment (D2).
 *
 * Idempotent: every write is an upsert on its schema UNIQUE/PK, so a
 * re-import of identical inputs yields identical row counts.
 */

/** SHA-256 of a file (hex). Read-only parse; the binary is never executed. */
export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Canonical lowercase `0x…` address (schema comment: lowercase per binary). */
export function toHexAddress(value: number): string {
  return `0x${value.toString(16)}`;
}

/**
 * Deterministic logical id from its canonical key (stable across
 * re-imports). M10 fix: the id is now `lf:<slug>-<shorthash>` where
 * `<slug>` is the D7 path-safe slug (same routine branches use), NOT
 * the raw canonical key. The old `lf:<key>` form embedded `/` for
 * every slashed Go symbol, which made every importer-seeded card id
 * an illegal single path segment for `worktreePathFor` (§8.5) — a
 * latent bug the M3/M7 suites missed because they never composed
 * importer ids with dispatch. The slug alone is NOT collision-free:
 * distinct keys collapse onto one slug (e.g. `a/b.C` and `a-b.C`
 * both slug to `a-b-c`), and `slugifySymbol` only hash-suffixes
 * over-length results. F1 fix: append an 8-hex sha256 of the ORIGINAL
 * key unconditionally, so distinct keys can never share an id
 * (D22 never-guess-merge).
 *
 * PR1 #5: the id is also PROJECT-SCOPED (`lf:<pslug>-<phash8>:<slug>-<hash8>`)
 * — `logical_functions.id` is a global PK, so the bare key-derived id
 * collided across projects (same canonical key in two projects → PK
 * conflict, second import silently merged into the first project's row).
 * The project segment is `slugify(projectId)` + 8-hex sha256 of the raw
 * projectId; the id stays stable within a project across platforms and
 * remains a single path-safe segment for card/worktree ids (`:` is
 * already used by card ids today).
 */
export function logicalIdFor(projectId: string, canonicalKey: string): string {
  const suffix = createHash("sha256").update(canonicalKey).digest("hex").slice(0, 8);
  const projectHash = createHash("sha256").update(projectId).digest("hex").slice(0, 8);
  return `lf:${slugifySymbol(projectId)}-${projectHash}:${slugifySymbol(canonicalKey)}-${suffix}`;
}

/** Deterministic card id (project + logical + stage). */
export function cardIdFor(logicalId: string, stage: number): string {
  return `${logicalId}:s${stage}`;
}

/** One REA inventory instance (a per-binary procedure record). */
export interface ReaInstance {
  address: string;
  name: string;
  isExternal: boolean;
  isThunk: boolean;
  /** `EXTERNAL:0xN` pseudo-addresses are not real VAs — excluded from edges. */
  isExternalPseudo: boolean;
}

/** Normalize one REA inventory record into an importer instance shape. */
export function normalizeReaRecord(record: InventoryRecord): ReaInstance {
  const address = record.address.toLowerCase();
  const isExternal =
    record.procedure?.external ?? record.symbol?.external ?? address.startsWith("external:");
  return {
    address,
    name: record.value,
    isExternal,
    isThunk: record.procedure?.thunk ?? false,
    isExternalPseudo: address.startsWith("external:"),
  };
}

/**
 * Canonical key for a merged instance (D22, never guessed; PR1 #3):
 * Go symbol path from the pre-pass when present (the ONLY cross-binary
 * merge key); else `instance:<binary>:<address>` — strictly per-binary.
 * The REA name is DISPLAY only: two unrelated binaries both carrying a
 * Ghidra name like `main.Hash` (or any shared helper name) must never
 * merge by name alone.
 */
export function canonicalKeyFor(
  binaryId: string,
  rea: ReaInstance,
  goSymbol: string | null,
): string {
  void rea;
  if (goSymbol !== null && goSymbol.length > 0) {
    return goSymbol;
  }
  return `instance:${binaryId}:${rea.address}`;
}

/**
 * Pure merge plan: join REA instances with pre-pass records by address
 * (within one binary; REA lowercase hex == unstrip decimal VA), group by
 * canonical key, and derive logicals + members + edges. Pure and
 * deterministic (sorted output) so offline tests drive it with fixtures
 * — no MCP, no DB, no I/O.
 */
export interface MergeInstance {
  binaryId: string;
  address: string;
  ghidraName: string;
  goSymbol: string | null;
  isExternal: number;
  isThunk: number;
  sizeBytes: number;
  origin: FunctionOrigin;
  signature: string | null;
  file: string | null;
  /** PR1 #1: per-instance evidence (dossier/strings); ""/"[]" when unfetched. */
  decompiledC: string;
  disassembly: string;
  stringsJson: string;
}

export interface MergeLogical {
  id: string;
  canonicalKey: string;
  displayName: string;
  origin: FunctionOrigin;
  /** First recovered signature seen for this logical (membership order). */
  signature: string | null;
  members: Array<{ binaryId: string; address: string }>;
}

export interface MergeEdge {
  binaryId: string;
  callerAddress: string;
  calleeAddress: string;
}

export interface MergePlan {
  instances: MergeInstance[];
  logicals: MergeLogical[];
  edges: MergeEdge[];
}

/**
 * Build the merge plan for ONE binary. `reaByAddress` is the REA inventory
 * (lowercase addresses); `prepassByAddress` keyed by lowercase hex VA.
 * Instances present in only one source are still planned (REA-only:
 * `goSymbol=null`, origin by REA-name heuristic→`own` fallback documented
 * at {@link reaOnlyOrigin}; prepass-only: REA name from the Go symbol).
 * Edges come from pre-pass xrefs restricted to known instance addresses.
 */
/** Build one merged instance row from the REA/pre-pass pair at an address. */
function mergedInstance(
  binaryId: string,
  address: string,
  rea: ReaInstance | undefined,
  pre: PrepassFunction | undefined,
): MergeInstance {
  const goSymbol = pre?.goSymbol ?? null;
  const ghidraName = rea?.name ?? pre?.goSymbol ?? address;
  const origin: FunctionOrigin = pre?.origin ?? reaOnlyOrigin(rea?.name ?? "");
  return {
    binaryId,
    address,
    ghidraName,
    goSymbol,
    isExternal: rea?.isExternal ? 1 : 0,
    isThunk: rea?.isThunk ? 1 : 0,
    sizeBytes: pre?.sizeBytes ?? 0,
    origin,
    signature: pre?.signature ?? null,
    file: pre?.file ?? null,
    decompiledC: "",
    disassembly: "",
    stringsJson: "[]",
  };
}

/** Get-or-create a logical accumulator for one canonical key. */
function logicalFor(
  logicalByKey: Map<string, MergeLogical>,
  projectId: string,
  key: string,
  displayName: string,
  origin: FunctionOrigin,
  signature: string | null,
): MergeLogical {
  let logical = logicalByKey.get(key);
  if (logical === undefined) {
    logical = {
      id: logicalIdFor(projectId, key),
      canonicalKey: key,
      displayName,
      origin,
      signature,
      members: [],
    };
    logicalByKey.set(key, logical);
  }
  return logical;
}

/** Filter/dedupe pre-pass xref edges onto known instance addresses, sorted. */
function mergeEdges(
  binaryId: string,
  known: Set<string>,
  prepassEdges: PrepassEdge[],
): MergeEdge[] {
  const edges: MergeEdge[] = [];
  const seen = new Set<string>();
  for (const e of prepassEdges) {
    const caller = toHexAddress(e.callerAddr);
    const callee = toHexAddress(e.calleeAddr);
    if (!known.has(caller) || !known.has(callee) || caller === callee) {
      continue;
    }
    const k = `${caller}->${callee}`;
    if (seen.has(k)) {
      continue;
    }
    seen.add(k);
    edges.push({ binaryId, callerAddress: caller, calleeAddress: callee });
  }
  edges.sort((a, b) =>
    a.callerAddress === b.callerAddress
      ? a.calleeAddress.localeCompare(b.calleeAddress)
      : a.callerAddress.localeCompare(b.callerAddress),
  );
  return edges;
}

export function planBinaryMerge(
  projectId: string,
  binaryId: string,
  reaInstances: ReaInstance[],
  prepassFunctions: PrepassFunction[],
  prepassEdges: PrepassEdge[],
  evidenceByAddress?: ReadonlyMap<
    string,
    { decompiledC: string; disassembly: string; stringsJson: string }
  >,
): MergePlan {
  const prepassByAddr = new Map<string, PrepassFunction>();
  for (const fn of prepassFunctions) {
    prepassByAddr.set(toHexAddress(fn.address), fn);
  }
  const reaByAddr = new Map<string, ReaInstance>();
  for (const inst of reaInstances) {
    reaByAddr.set(inst.address, inst);
  }
  const allAddresses = new Set<string>([...reaByAddr.keys(), ...prepassByAddr.keys()]);
  const instances: MergeInstance[] = [];
  const logicalByKey = new Map<string, MergeLogical>();

  for (const address of [...allAddresses].sort()) {
    const rea = reaByAddr.get(address);
    const pre = prepassByAddr.get(address);
    const instance = mergedInstance(binaryId, address, rea, pre);
    const evidence = evidenceByAddress?.get(address);
    if (evidence !== undefined) {
      instance.decompiledC = evidence.decompiledC;
      instance.disassembly = evidence.disassembly;
      instance.stringsJson = evidence.stringsJson;
    }
    instances.push(instance);

    // External pseudo-instances (`EXTERNAL:0xN` imports with no pre-pass
    // record) are imports, not functions defined in this binary: they stay
    // as `function_instances` rows but never become logicals/cards (a
    // magpie import carries thousands of `EXTERNAL:` rows — carding them
    // would flood the board with non-code).
    if (rea?.isExternalPseudo === true && pre === undefined) {
      continue;
    }
    const fallback: ReaInstance = rea ?? {
      address,
      name: instance.ghidraName,
      isExternal: false,
      isThunk: false,
      isExternalPseudo: false,
    };
    const key = canonicalKeyFor(binaryId, fallback, instance.goSymbol);
    const logical = logicalFor(
      logicalByKey,
      projectId,
      key,
      instance.goSymbol ?? instance.ghidraName,
      instance.origin,
      pre?.signature ?? null,
    );
    if (logical.signature === null && pre?.signature != null) {
      logical.signature = pre.signature;
    }
    logical.members.push({ binaryId, address });
  }

  const known = new Set(instances.map((i) => i.address));
  const edges = mergeEdges(binaryId, known, prepassEdges);
  const logicals = [...logicalByKey.values()].sort((a, b) =>
    a.canonicalKey.localeCompare(b.canonicalKey),
  );
  return { instances, logicals, edges };
}

/**
 * Origin for a REA-only instance (no pre-pass record). REA carries no
 * origin field, so this is a documented heuristic, applied only where
 * unstrip saw nothing: `runtime.`-prefixed Go names → `runtime`; other
 * real names → `own` (cards; the conservative D22 default — an `own`
 * card costs a session, a wrong auto-resolve silently loses one).
 * `FUN_…`/external names → `own` with an `instance:` key (never merged).
 */
export function reaOnlyOrigin(name: string): FunctionOrigin {
  if (name.startsWith("runtime.")) {
    return "runtime";
  }
  return "own";
}

/** Whether a logical auto-resolves (D22): non-own origin + recovered signature. */
export function isAutoResolvable(logical: {
  origin: FunctionOrigin;
  signature: string | null;
}): boolean {
  return logical.origin !== "own" && logical.signature !== null && logical.signature.length > 0;
}

/** Whether a logical needs cards (everything not auto-resolved and own-class). */
export function needsCards(logical: { origin: FunctionOrigin; signature: string | null }): boolean {
  if (isAutoResolvable(logical)) {
    return false;
  }
  return logical.origin === "own";
}

/**
 * Seed stage cards for every `own` logical (D6: both stages seeded at
 * import; Stage 2 additionally gated on its Stage 1 approval, D9) —
 * DONE(M4): the scheduler owns the caller-aware implementation behind
 * this seam (`scheduler/state-machine.ts: seedInitialCards`): Tarjan
 * SCC/wave metadata persisted on `logical_functions`, Stage 1 `ready`
 * iff every outside-SCC callee is prepass-approved (D22 auto-resolved
 * callees count approved), SCC peers unlocking as a unit (D9), and
 * `report_depth` assignment (D2). Auto-resolved logicals (D22) never
 * seed. Call sites here are unchanged since M3.
 *
 * Returns the number of logicals carded (2 cards each).
 */
export function seedCards(reaDb: ReaDb, projectId: string, config: ReaConfig): number {
  return seedInitialCards(reaDb, projectId, config).logicals;
}

// ---------------------------------------------------------------------------
// REA inventory paging (D-a2c-proven)
// ---------------------------------------------------------------------------

const INVENTORY_PAGE_LIMIT = 2000;

/**
 * Page the full `native-inventory` rows of a retained parent Evidence via
 * `inspect_analysis_view` until `coverage.exhausted` (D-a2c driver shape:
 * `{source:{kind:"retained-evidence",evidence_id}, view:{kind:"native-inventory",offset,limit}}`,
 * rows `{source_index, record}`). `maxRows` bounds the walk for callers
 * that only need counts/identity samples.
 */
export async function pageInventory(
  client: ReaMcpClient,
  parentEvidenceId: string,
  opts: { maxRows?: number; timeoutMs?: number } = {},
): Promise<InventoryRecord[]> {
  const maxRows = opts.maxRows ?? Number.POSITIVE_INFINITY;
  const records: InventoryRecord[] = [];
  let offset = 0;
  for (;;) {
    const sc = await client.callTool(
      "inspect_analysis_view",
      {
        source: { kind: "retained-evidence", evidence_id: parentEvidenceId },
        view: { kind: "native-inventory", offset, limit: INVENTORY_PAGE_LIMIT },
      },
      opts.timeoutMs,
    );
    const nr = (sc as { normalized_result?: unknown }).normalized_result as {
      rows?: unknown;
      coverage?: { exhausted?: boolean };
    };
    // PR1 #7: a malformed later page (missing/non-array rows) is a typed
    // error, never an empty terminal page — silently truncating here would
    // import a partial inventory as if complete.
    if (!Array.isArray(nr?.rows)) {
      throw new Error(
        `REA inventory page at offset ${offset} is malformed: normalized_result.rows is missing or not an array (refusing partial inventory)`,
      );
    }
    const rows = nr.rows;
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      if (records.length >= maxRows) {
        break;
      }
      records.push(parseInventoryPageRow(row).record);
    }
    offset += rows.length;
    if (
      records.length >= maxRows ||
      nr?.coverage?.exhausted === true ||
      rows.length < INVENTORY_PAGE_LIMIT
    ) {
      break;
    }
  }
  return records;
}

/** REA-side inventory for one opened binary (procedures only). */
export interface ReaInventory {
  overview: BinaryOverviewNormalized;
  procedures: InventoryRecord[];
  stringsParentEvidenceId: string | null;
  stringsRowCount: number;
  /** Paged `list_strings` rows (PR1 #1); empty when the strings page failed. */
  strings: ReaStringRow[];
}

/** One paged `list_strings` inventory row (address → string value). */
export interface ReaStringRow {
  address: string;
  value: string;
}

/**
 * Page the `list_strings` retained inventory (PR1 #1): rows carry
 * `{address, value}` per string. Tolerates the summary-less inline shape
 * (small binaries) by reading `normalized_result` rows directly.
 */
export async function pageStringsInventory(
  client: ReaMcpClient,
  parentEvidenceId: string,
  opts: { timeoutMs?: number } = {},
): Promise<ReaStringRow[]> {
  const sc = await client.callTool(
    "inspect_analysis_view",
    {
      source: { kind: "retained-evidence", evidence_id: parentEvidenceId },
      view: { kind: "native-inventory", offset: 0, limit: INVENTORY_PAGE_LIMIT },
    },
    opts.timeoutMs,
  );
  const nr = (sc as { normalized_result?: unknown }).normalized_result as {
    rows?: unknown;
  };
  // Same malformed-page discipline as pageInventory (PR1 #7 principle).
  if (!Array.isArray(nr?.rows)) {
    throw new Error(
      "REA strings inventory page is malformed: normalized_result.rows is missing or not an array",
    );
  }
  const out: ReaStringRow[] = [];
  for (const row of nr.rows) {
    const rec = (row as { record?: { address?: unknown; value?: unknown } }).record;
    if (typeof rec?.address === "string" && typeof rec.value === "string") {
      out.push({ address: rec.address.toLowerCase(), value: rec.value });
    }
  }
  return out;
}

/**
 * Join paged strings to instances by address (PR1 #1, cheap inventory
 * join — no per-function calls). Returns address → JSON string array of
 * that instance's string values (sorted, deduped).
 */
export function joinStringsByAddress(strings: ReaStringRow[]): Map<string, string> {
  const byAddress = new Map<string, Set<string>>();
  for (const s of strings) {
    const key = s.address.toLowerCase();
    const set = byAddress.get(key) ?? new Set<string>();
    set.add(s.value);
    byAddress.set(key, set);
  }
  const out = new Map<string, string>();
  for (const [addr, values] of byAddress) {
    out.set(addr, JSON.stringify([...values].sort()));
  }
  return out;
}

/**
 * Fetch REA procedures for the currently-open binary: `list_procedures`
 * with `detail:"summary"` (PR1 #6 — omitted detail may return the inline
 * array instead of the retained-summary shape the parser expects), then
 * page every `native-inventory` row. `list_strings` is paged for real
 * rows (PR1 #1) so per-instance `strings_json` is populated at import.
 */
export async function fetchReaInventory(
  client: ReaMcpClient,
  opts: { maxProcedures?: number; timeoutMs?: number } = {},
): Promise<ReaInventory> {
  const overviewSc = await client.callTool("binary_overview", {}, opts.timeoutMs);
  const overview = parseBinaryOverview(overviewSc);

  const listSc = await client.callTool("list_procedures", { detail: "summary" }, opts.timeoutMs);
  const summary = parseInventorySummary(listSc);
  const procedures = await pageInventory(client, summary.parent_evidence_id, {
    maxRows: opts.maxProcedures,
    timeoutMs: opts.timeoutMs,
  });

  let stringsParentEvidenceId: string | null = null;
  let stringsRowCount = 0;
  let strings: ReaStringRow[] = [];
  try {
    const stringsSc = await client.callTool("list_strings", { detail: "summary" }, opts.timeoutMs);
    const stringsSummary = parseInventorySummary(stringsSc);
    stringsParentEvidenceId = stringsSummary.parent_evidence_id;
    stringsRowCount = stringsSummary.summary?.row_count ?? 0;
    strings = await pageStringsInventory(client, stringsParentEvidenceId, {
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    // Strings inventory is non-load-bearing for identity; overview count stands.
    stringsRowCount = overview.string_count;
    strings = [];
  }

  return { overview, procedures, stringsParentEvidenceId, stringsRowCount, strings };
}

/**
 * Fetch per-instance dossier evidence for the given addresses via
 * `analyze_function {procedure, detail:"complete"}` (PR1 #1): pseudocode
 * → `decompiled_c`, assembly lines → `disassembly`. Sequential paged
 * batch (the MCP session is single-flight) with progress callbacks;
 * cost is ~8s/function on the tiny-ELF capture (NOTES Spike C), so the
 * live importer fetches dossiers for OWN-logical instances only —
 * 38k own dossiers ≈ 84h at that rate, recorded as residual scope in
 * NOTES (bundle-time lazy fetch is the W2 lane). Failures per function
 * are recorded in {@link DossierFetchReport.failures} and never abort
 * the import (identity/edges already landed).
 */
export interface DossierEvidence {
  decompiledC: string;
  disassembly: string;
}

export interface DossierFetchReport {
  fetched: number;
  failures: Array<{ address: string; error: string }>;
}

export async function fetchDossierEvidence(
  client: ReaMcpClient,
  addresses: string[],
  opts: {
    timeoutMs?: number;
    onProgress?: (done: number, total: number, address: string) => void;
  } = {},
): Promise<{ evidence: Map<string, DossierEvidence>; report: DossierFetchReport }> {
  const evidence = new Map<string, DossierEvidence>();
  const failures: Array<{ address: string; error: string }> = [];
  let done = 0;
  for (const address of addresses) {
    done += 1;
    try {
      const sc = await client.callTool(
        "analyze_function",
        { procedure: address, detail: "complete" },
        opts.timeoutMs,
      );
      const dossier = parseAnalyzeDossier(sc);
      evidence.set(address.toLowerCase(), {
        decompiledC: dossier.pseudocode ?? "",
        disassembly: (dossier.assembly ?? []).join("\n"),
      });
    } catch (cause) {
      failures.push({ address, error: cause instanceof Error ? cause.message : String(cause) });
    }
    opts.onProgress?.(done, addresses.length, address);
  }
  return { evidence, report: { fetched: evidence.size, failures } };
}

// ---------------------------------------------------------------------------
// Live import (MCP + pre-pass → DB)
// ---------------------------------------------------------------------------

export interface ImportReport {
  projectId: string;
  platform: string;
  binaryId: string;
  sha256: string;
  imageBase: string;
  /** Instances written (per-binary procedures). */
  instances: number;
  /** Logicals touched/created by this import. */
  logicals: number;
  /** Logicals auto-resolved with a prepass symbol (D22, no cards). */
  autoResolved: number;
  /** Logicals carded by {@link seedCards} (own only; 2 cards each). */
  cardsSeeded: number;
  /** Call edges written. */
  edges: number;
  /** REA overview procedure count (inventory denominator). */
  reaProcedureCount: number;
  /** REA overview string count. */
  reaStringCount: number;
  /** diec fingerprint seam result (`null` — NOT VERIFIED, see NOTES). */
  fingerprint: ReturnType<typeof fingerprintBinary>;
}

/**
 * Persist one merge plan inside the caller's transaction: binary row
 * (insert-if-absent so re-imports keep the first `imported_at`), instance
 * upserts, logical upserts + member links, D22 auto-resolve symbols, and
 * edges. Returns the number of logicals auto-resolved by this plan.
 */
function persistMergePlan(
  reaDb: ReaDb,
  ctx: {
    projectId: string;
    binaryId: string;
    platform: string;
    binaryPath: string;
    sha256: string;
    imageBase: string;
    now: string;
    plan: MergePlan;
  },
): number {
  const existingBinary = getBinaryByPlatform(reaDb, ctx.projectId, ctx.platform);
  // PR1 #4: a DIFFERENT-bytes binary under an occupied (project, platform)
  // slot must reject — upserting under the old binary id would silently
  // mix two binaries' instances. Identical sha = idempotent re-import.
  // (Explicit replacement workflow is future work; typed reject here.)
  if (existingBinary !== null && existingBinary.sha256 !== ctx.sha256) {
    throw new Error(
      `binary sha256 mismatch for project ${ctx.projectId} platform ${ctx.platform}: stored ${existingBinary.sha256} vs incoming ${ctx.sha256} (different bytes for the same slot — explicit replacement required, refusing to merge)`,
    );
  }
  if (existingBinary === null) {
    insertBinary(reaDb, {
      id: ctx.binaryId,
      project_id: ctx.projectId,
      platform: ctx.platform,
      source_path: ctx.binaryPath,
      sha256: ctx.sha256,
      image_base: ctx.imageBase,
      imported_at: ctx.now,
    });
  }
  for (const inst of ctx.plan.instances) {
    insertFunctionInstance(reaDb, {
      binary_id: inst.binaryId,
      address: inst.address,
      ghidra_name: inst.ghidraName,
      go_symbol: inst.goSymbol,
      is_external: inst.isExternal,
      is_thunk: inst.isThunk,
      size_bytes: inst.sizeBytes,
      decompiled_c: inst.decompiledC,
      disassembly: inst.disassembly,
      strings_json: inst.stringsJson,
    });
  }
  let autoResolved = 0;
  for (const logical of ctx.plan.logicals) {
    insertLogicalFunction(reaDb, {
      id: logical.id,
      project_id: ctx.projectId,
      canonical_key: logical.canonicalKey,
      display_name: logical.displayName,
      origin: logical.origin,
    });
    const stored = getLogicalByKey(reaDb, ctx.projectId, logical.canonicalKey);
    const logicalId = stored?.id ?? logical.id;
    for (const member of logical.members) {
      addMemberIfAbsent(reaDb, {
        project_id: ctx.projectId,
        logical_function_id: logicalId,
        binary_id: member.binaryId,
        address: member.address,
      });
    }
    if (isAutoResolvable(logical)) {
      // PR1 CR2 (Major): never overwrite a reviewer-approved agent
      // symbol with a prepass upsert. A later platform import may
      // recover a signature for a canonical key a reviewer already
      // approved for an unresolved vendor function (carded via W3 #19);
      // the unconditional upsert would downgrade it to source='prepass',
      // version 1, approved_by_card_id=NULL. Agent-approved rows win;
      // prepass rows may still refresh prepass-owned rows.
      const existing = getSymbolByLogical(reaDb, ctx.projectId, logicalId);
      if (existing !== null && existing.source !== "prepass") {
        // Reviewer-approved symbol preserved verbatim (no downgrade).
      } else {
        insertSymbol(reaDb, {
          project_id: ctx.projectId,
          logical_function_id: logicalId,
          kind: "function",
          canonical_name: logical.canonicalKey,
          c_signature: logical.signature ?? "",
          confidence: 1.0,
          source: "prepass",
          updated_at: ctx.now,
        });
        autoResolved += 1;
      }
    }
  }
  for (const edge of ctx.plan.edges) {
    insertEdgeIfAbsent(reaDb, edge.binaryId, edge.callerAddress, edge.calleeAddress);
  }
  return autoResolved;
}

/**
 * Import one binary into a project (spec §7 M3.4):
 * SHA-256 → pre-pass (unstrip functions + xrefs) → REA `open_binary` +
 * inventory page → pure merge → upserts (binaries, instances, logicals,
 * members, edges) → auto-resolve (D22) → {@link seedCards} seam.
 * The binary file is only read/parsed, never executed. Idempotent.
 *
 * `containerPath` is the in-container path of the binary (bind-mounted
 * read-only at `/targets`, `:z` per the Spike C SELinux finding).
 * `mountDirs` are passed to {@link ensureContainer} so a missing
 * container is (re)created with the right binds.
 */
export async function importBinary(
  reaDb: ReaDb,
  config: ReaConfig,
  projectId: string,
  binaryPath: string,
  platform: string,
  opts: {
    containerPath?: string;
    /** In-container targets mount root (PR1 #9); default `/targets`. */
    targetsMount?: string;
    targetsDir?: string;
    workDir?: string;
    maxProcedures?: number;
    timeoutMs?: number;
    /**
     * Evidence at import (PR1 #1): strings are always joined when the
     * strings inventory pages cleanly; dossiers (`analyze_function`
     * complete) fetch for OWN-logical instances only when this is true
     * (default true — sequential, progress via `onEvidenceProgress`).
     * Set false for identity-only fast imports (evidence then lazy-fills
     * at bundle time, W2 lane).
     */
    fetchEvidence?: boolean;
    /** Progress callback for the dossier batch (done/total/address). */
    onEvidenceProgress?: (done: number, total: number, address: string) => void;
    /**
     * Seed-once seam (PR1 #20): `importProject` imports every binary
     * first, then seeds + reconciles ONCE over the complete merged
     * graph. Direct `importBinary` callers leave this unset (seed+demote
     * run per binary, as before, for single-binary imports).
     */
    skipSeed?: boolean;
    /** Pre-pass override (tests / offline fixtures); live default runs unstrip. */
    prepassOverride?: {
      functions: PrepassFunction[];
      edges: PrepassEdge[];
      mainModule: string | null;
    };
    /** REA inventory override (offline tests); live default drives the container. */
    reaOverride?: {
      procedures: InventoryRecord[];
      imageBase: string;
      procedureCount: number;
      stringCount: number;
      /** Offline evidence fixture (PR1 #1 tests): address → evidence. */
      evidenceByAddress?: ReadonlyMap<
        string,
        { decompiledC: string; disassembly: string; stringsJson: string }
      >;
    };
  } = {},
): Promise<ImportReport> {
  const sha256 = sha256File(binaryPath);
  const binaryId = `bin:${projectId}:${platform}`;
  // PR1 #9: derive the in-container path from the configured mount +
  // the SELECTED binary's basename (never from the platform string —
  // `live-magpie-smoke.sh` mounts files by basename under /targets).
  const targetsMount = opts.targetsMount ?? "/targets";
  const containerPath = opts.containerPath ?? `${targetsMount}/${basename(binaryPath)}`;

  // Pre-pass (D22) — pinned unstrip, argv spawn; pure-normalized records.
  const prepass = opts.prepassOverride ?? (await runPrepass(binaryPath));

  // REA inventory (D3) — open + page; or the offline override.
  let reaProcedures: InventoryRecord[];
  let imageBase = "";
  let reaProcedureCount = 0;
  let reaStringCount = 0;
  const evidenceByAddress: Map<
    string,
    { decompiledC: string; disassembly: string; stringsJson: string }
  > = new Map();
  if (opts.reaOverride !== undefined) {
    reaProcedures = opts.reaOverride.procedures;
    imageBase = opts.reaOverride.imageBase;
    reaProcedureCount = opts.reaOverride.procedureCount;
    reaStringCount = opts.reaOverride.stringCount;
    // Offline evidence fixture (tests): merged verbatim into the plan.
    for (const [addr, ev] of opts.reaOverride.evidenceByAddress ?? []) {
      evidenceByAddress.set(addr.toLowerCase(), ev);
    }
  } else {
    await ensureContainer(config, { targetsDir: opts.targetsDir, workDir: opts.workDir });
    const client = new ReaMcpClient(config, { timeoutMs: opts.timeoutMs });
    try {
      await client.initialize();
      const openSc = await client.callTool("open_binary", {
        path: containerPath,
        provider_id: "ghidra",
      });
      // PR1 #2: the REA-opened digest must equal the host digest BEFORE
      // any inventory fetch or DB write — a wrong/mismatched file in the
      // container fails here, never mid-import.
      const opened = parseOpenBinaryResult(openSc);
      if (opened.sha256.toLowerCase() !== sha256.toLowerCase()) {
        throw new Error(
          `REA-opened binary sha256 mismatch: REA reports ${opened.sha256}, host file ${binaryPath} hashes to ${sha256} (refusing inventory fetch)`,
        );
      }
      const inventory = await fetchReaInventory(client, {
        maxProcedures: opts.maxProcedures,
        timeoutMs: opts.timeoutMs,
      });
      reaProcedures = inventory.procedures;
      imageBase = inventory.overview.image_base;
      reaProcedureCount = inventory.overview.procedure_count;
      reaStringCount = inventory.overview.string_count;
      // PR1 #1 (strings, cheap): paged list_strings joined by address.
      const stringsByAddress = joinStringsByAddress(inventory.strings);
      for (const [addr, stringsJson] of stringsByAddress) {
        const existing = evidenceByAddress.get(addr);
        if (existing !== undefined) {
          existing.stringsJson = stringsJson;
        } else {
          evidenceByAddress.set(addr, { decompiledC: "", disassembly: "", stringsJson });
        }
      }
      // PR1 #1 (dossiers): fetch complete dossiers for OWN-logical
      // instances only — sequential batch with progress. The own set is
      // pre-derived here by the same origin rule the merge applies
      // (prepass origin, else reaOnlyOrigin).
      if (opts.fetchEvidence !== false) {
        const prepassByAddr = new Map<string, PrepassFunction>();
        for (const fn of prepass.functions) {
          prepassByAddr.set(toHexAddress(fn.address), fn);
        }
        const ownAddresses: string[] = [];
        const seenOwn = new Set<string>();
        for (const rec of reaProcedures) {
          const inst = normalizeReaRecord(rec);
          if (inst.isExternalPseudo) continue;
          const pre = prepassByAddr.get(inst.address);
          const origin = pre?.origin ?? reaOnlyOrigin(inst.name);
          if (origin === "own" && !seenOwn.has(inst.address)) {
            seenOwn.add(inst.address);
            ownAddresses.push(inst.address);
          }
        }
        if (ownAddresses.length > 0) {
          const { evidence } = await fetchDossierEvidence(client, ownAddresses, {
            timeoutMs: opts.timeoutMs,
            onProgress: opts.onEvidenceProgress,
          });
          for (const [addr, dossier] of evidence) {
            const existing = evidenceByAddress.get(addr);
            if (existing !== undefined) {
              existing.decompiledC = dossier.decompiledC;
              existing.disassembly = dossier.disassembly;
            } else {
              evidenceByAddress.set(addr, {
                decompiledC: dossier.decompiledC,
                disassembly: dossier.disassembly,
                stringsJson: "[]",
              });
            }
          }
        }
      }
      await client.callTool("close_binary", {}).catch(() => undefined);
    } finally {
      await client.close();
    }
  }

  const reaInstances = reaProcedures.map(normalizeReaRecord);
  const plan = planBinaryMerge(
    projectId,
    binaryId,
    reaInstances,
    prepass.functions,
    prepass.edges,
    evidenceByAddress,
  );
  const now = new Date().toISOString();

  const autoResolved = reaDb.immediateTransaction(() =>
    persistMergePlan(reaDb, {
      projectId,
      binaryId,
      platform,
      binaryPath,
      sha256,
      imageBase,
      now,
      plan,
    }),
  );

  // PR1 #20: seed (and reconcile) here for single-binary imports; the
  // project path passes skipSeed so seeding happens ONCE over the
  // complete merged graph instead of per-binary order-dependent passes.
  const cardsSeeded =
    opts.skipSeed === true
      ? 0
      : reaDb.immediateTransaction(() => {
          const n = seedCards(reaDb, projectId, config);
          demoteInconsistentReadyCards(reaDb, projectId);
          return n;
        });

  return {
    projectId,
    platform,
    binaryId,
    sha256,
    imageBase,
    instances: plan.instances.length,
    logicals: plan.logicals.length,
    autoResolved,
    cardsSeeded,
    edges: plan.edges.length,
    reaProcedureCount,
    reaStringCount,
    fingerprint: fingerprintBinary(binaryPath),
  };
}

/** Insert a member iff absent (re-import idempotency; PK conflict = same link). */
function addMemberIfAbsent(reaDb: ReaDb, member: Parameters<typeof addMember>[1]): void {
  const existing = reaDb.db
    .query(
      "SELECT 1 AS x FROM logical_members WHERE project_id = ? AND logical_function_id = ? AND binary_id = ? AND address = ?",
    )
    .get(member.project_id, member.logical_function_id, member.binary_id, member.address) as {
    x: number;
  } | null;
  if (existing !== null) {
    return;
  }
  addMember(reaDb, member);
}

/** Insert a call edge iff absent (re-import idempotency). */
function insertEdgeIfAbsent(reaDb: ReaDb, binaryId: string, caller: string, callee: string): void {
  const existing = reaDb.db
    .query(
      "SELECT 1 AS x FROM call_edges WHERE binary_id = ? AND caller_address = ? AND callee_address = ?",
    )
    .get(binaryId, caller, callee) as { x: number } | null;
  if (existing !== null) {
    return;
  }
  insertCallEdge(reaDb, binaryId, caller, callee);
}

/** Import result for a whole project (one or both binaries). */
export interface ProjectImportReport {
  projectId: string;
  binaries: ImportReport[];
  totalInstances: number;
  totalLogicals: number;
}

/**
 * Import every binary of a project (D5: one project, both binaries).
 * Each binary imports through {@link importBinary} with `skipSeed`;
 * cards are seeded + reconciled ONCE after all binaries land (PR1 #20:
 * per-binary seeding made readiness order-dependent — a caller seeded
 * `ready` against the Linux-only graph could be wrong once Windows
 * edges arrived). Cross-binary merging happens by canonical Go-symbol
 * key in the upserts (second binary's members join the first's logicals).
 */
export async function importProject(
  reaDb: ReaDb,
  config: ReaConfig,
  projectId: string,
  binaries: Array<{
    binaryPath: string;
    platform: string;
    opts?: Parameters<typeof importBinary>[5];
  }>,
): Promise<ProjectImportReport> {
  const reports: ImportReport[] = [];
  for (const b of binaries) {
    reports.push(
      await importBinary(reaDb, config, projectId, b.binaryPath, b.platform, {
        ...(b.opts ?? {}),
        skipSeed: true,
      }),
    );
  }
  // Seed-once over the complete merged graph + reconcile (PR1 #20/#21).
  const cardsSeeded = reaDb.immediateTransaction(() => {
    const n = seedCards(reaDb, projectId, config);
    demoteInconsistentReadyCards(reaDb, projectId);
    return n;
  });
  for (const report of reports) {
    report.cardsSeeded = cardsSeeded;
  }
  return {
    projectId,
    binaries: reports,
    totalInstances: reports.reduce((s, r) => s + r.instances, 0),
    totalLogicals: reports.reduce((s, r) => s + r.logicals, 0),
  };
}
