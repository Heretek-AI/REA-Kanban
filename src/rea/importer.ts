import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ReaConfig } from "../config";
import type { ReaDb } from "../db/client";
import {
  addMember,
  getBinaryByPlatform,
  getLogicalByKey,
  insertBinary,
  insertCallEdge,
  insertFunctionInstance,
  insertLogicalFunction,
  insertSymbol,
} from "../db/queries";
import { slugifySymbol } from "../git/worktree";
import { seedInitialCards } from "../scheduler/state-machine";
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
 * path, else REA name, else `instance:<binary>:<address>` — never
 * guess-merged (D22: cross-binary keys come from the pre-pass, never
 * guessed). REA evidence is sliced per function at bundle time (D11);
 * the importer stores identity + edges + inventory, plus per-function
 * dossier evidence only where already fetched cheaply.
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
 */
export function logicalIdFor(canonicalKey: string): string {
  const suffix = createHash("sha256").update(canonicalKey).digest("hex").slice(0, 8);
  return `lf:${slugifySymbol(canonicalKey)}-${suffix}`;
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
 * Canonical key for a merged instance (D22, never guessed):
 * Go symbol path from the pre-pass when present; else the REA name (when
 * it is a real name, not `FUN_…`); else `instance:<binary>:<address>`.
 * `FUN_…`/external-pseudo names never merge across binaries — an
 * `instance:` key is strictly per-binary.
 */
export function canonicalKeyFor(
  binaryId: string,
  rea: ReaInstance,
  goSymbol: string | null,
): string {
  if (goSymbol !== null && goSymbol.length > 0) {
    return goSymbol;
  }
  if (!rea.isExternalPseudo && rea.name.length > 0 && !rea.name.startsWith("FUN_")) {
    return rea.name;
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
  };
}

/** Get-or-create a logical accumulator for one canonical key. */
function logicalFor(
  logicalByKey: Map<string, MergeLogical>,
  key: string,
  displayName: string,
  origin: FunctionOrigin,
  signature: string | null,
): MergeLogical {
  let logical = logicalByKey.get(key);
  if (logical === undefined) {
    logical = {
      id: logicalIdFor(key),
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
  binaryId: string,
  reaInstances: ReaInstance[],
  prepassFunctions: PrepassFunction[],
  prepassEdges: PrepassEdge[],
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
      rows?: unknown[];
      coverage?: { exhausted?: boolean };
    };
    const rows = Array.isArray(nr?.rows) ? nr.rows : [];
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
}

/**
 * Fetch REA procedures for the currently-open binary: `list_procedures`
 * (summary + retained parent), then page every `native-inventory` row.
 * `list_strings` is called for its parent/count (strings are attached to
 * instances at bundle time per D11, not stored whole at import).
 */
export async function fetchReaInventory(
  client: ReaMcpClient,
  opts: { maxProcedures?: number; timeoutMs?: number } = {},
): Promise<ReaInventory> {
  const overviewSc = await client.callTool("binary_overview", {}, opts.timeoutMs);
  const overview = parseBinaryOverview(overviewSc);

  const listSc = await client.callTool("list_procedures", {}, opts.timeoutMs);
  const summary = parseInventorySummary(listSc);
  const procedures = await pageInventory(client, summary.parent_evidence_id, {
    maxRows: opts.maxProcedures,
    timeoutMs: opts.timeoutMs,
  });

  let stringsParentEvidenceId: string | null = null;
  let stringsRowCount = 0;
  try {
    const stringsSc = await client.callTool("list_strings", {}, opts.timeoutMs);
    const stringsSummary = parseInventorySummary(stringsSc);
    stringsParentEvidenceId = stringsSummary.parent_evidence_id;
    stringsRowCount = stringsSummary.summary?.row_count ?? 0;
  } catch {
    // Strings inventory is non-load-bearing for identity; overview count stands.
    stringsRowCount = overview.string_count;
  }

  return { overview, procedures, stringsParentEvidenceId, stringsRowCount };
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
      strings_json: "[]",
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
    targetsDir?: string;
    workDir?: string;
    maxProcedures?: number;
    timeoutMs?: number;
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
    };
  } = {},
): Promise<ImportReport> {
  const sha256 = sha256File(binaryPath);
  const binaryId = `bin:${projectId}:${platform}`;
  const containerPath = opts.containerPath ?? `/targets/${platform}`;

  // Pre-pass (D22) — pinned unstrip, argv spawn; pure-normalized records.
  const prepass = opts.prepassOverride ?? (await runPrepass(binaryPath));

  // REA inventory (D3) — open + page; or the offline override.
  let reaProcedures: InventoryRecord[];
  let imageBase = "";
  let reaProcedureCount = 0;
  let reaStringCount = 0;
  if (opts.reaOverride !== undefined) {
    reaProcedures = opts.reaOverride.procedures;
    imageBase = opts.reaOverride.imageBase;
    reaProcedureCount = opts.reaOverride.procedureCount;
    reaStringCount = opts.reaOverride.stringCount;
  } else {
    await ensureContainer(config, { targetsDir: opts.targetsDir, workDir: opts.workDir });
    const client = new ReaMcpClient(config, { timeoutMs: opts.timeoutMs });
    try {
      await client.initialize();
      const openSc = await client.callTool("open_binary", {
        path: containerPath,
        provider_id: "ghidra",
      });
      parseOpenBinaryResult(openSc);
      const inventory = await fetchReaInventory(client, {
        maxProcedures: opts.maxProcedures,
        timeoutMs: opts.timeoutMs,
      });
      reaProcedures = inventory.procedures;
      imageBase = inventory.overview.image_base;
      reaProcedureCount = inventory.overview.procedure_count;
      reaStringCount = inventory.overview.string_count;
      await client.callTool("close_binary", {}).catch(() => undefined);
    } finally {
      await client.close();
    }
  }

  const reaInstances = reaProcedures.map(normalizeReaRecord);
  const plan = planBinaryMerge(binaryId, reaInstances, prepass.functions, prepass.edges);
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

  const cardsSeeded = reaDb.immediateTransaction(() => seedCards(reaDb, projectId, config));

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
 * Each binary imports independently through {@link importBinary};
 * cross-binary logical merging happens by canonical Go-symbol key in the
 * upserts (second binary's members join the first's logicals).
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
      await importBinary(reaDb, config, projectId, b.binaryPath, b.platform, b.opts ?? {}),
    );
  }
  return {
    projectId,
    binaries: reports,
    totalInstances: reports.reduce((s, r) => s + r.instances, 0),
    totalLogicals: reports.reduce((s, r) => s + r.logicals, 0),
  };
}
