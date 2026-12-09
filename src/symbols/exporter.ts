import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stableStringify } from "../context/assembler";
import type { ReaDb } from "../db/client";
import { getProject } from "../db/queries";

/**
 * Deterministic symbol exporter (spec §7 M5.4, D12).
 *
 * Regenerates `<target_repo>/rea/{symbols.json, rea_symbols.h,
 * import_symbols_ghidra.py}` from the canonical `symbols` table.
 * Byte-deterministic: every collection is sorted (`canonical_key`,
 * then address/platform), JSON is 2-space indent + trailing newline,
 * and no timestamps or run-varying data are embedded — repeated
 * exports over unchanged state are byte-identical (SHA-256 test
 * pinned in `tests/symbols.test.ts`).
 *
 * The Python script is Py2/3-compatible (no f-strings, no pathlib,
 * spec §8.6) and reads an EMBEDDED copy of the symbol table, so it
 * works standalone in a Ghidra scripting context.
 */

// ---------------------------------------------------------------------------
// Row reads
// ---------------------------------------------------------------------------

interface ExportSymbolRow {
  logical_function_id: string;
  canonical_key: string;
  kind: string;
  canonical_name: string;
  c_signature: string;
  summary: string;
  confidence: number;
  source: string;
  version: number;
}

interface ExportInstanceRow {
  logical_function_id: string;
  platform: string;
  address: string;
  go_symbol: string | null;
}

interface ExporterCache {
  symbols: ReturnType<ReaDb["db"]["prepare"]>;
  instances: ReturnType<ReaDb["db"]["prepare"]>;
}

const exporterByDb = new WeakMap<ReaDb, ExporterCache>();

function exporterCacheFor(reaDb: ReaDb): ExporterCache {
  const existing = exporterByDb.get(reaDb);
  if (existing !== undefined) return existing;
  const db = reaDb.db;
  const cache: ExporterCache = {
    symbols: db.prepare(
      `SELECT s.logical_function_id AS logical_function_id, lf.canonical_key AS canonical_key,
              s.kind AS kind, s.canonical_name AS canonical_name, s.c_signature AS c_signature,
              s.summary AS summary, s.confidence AS confidence, s.source AS source,
              s.version AS version
       FROM symbols s
       JOIN logical_functions lf ON lf.id = s.logical_function_id
       WHERE s.project_id = ?
       ORDER BY lf.canonical_key, s.kind, s.canonical_name`,
    ),
    instances: db.prepare(
      `SELECT lm.logical_function_id AS logical_function_id, b.platform AS platform,
              fi.address AS address, fi.go_symbol AS go_symbol
       FROM logical_members lm
       JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address
       JOIN binaries b ON b.id = fi.binary_id
       WHERE lm.project_id = ?
       ORDER BY lm.logical_function_id, b.platform, fi.address`,
    ),
  };
  exporterByDb.set(reaDb, cache);
  return cache;
}

// ---------------------------------------------------------------------------
// Export shape
// ---------------------------------------------------------------------------

export interface ExportedSymbol {
  canonical_key: string;
  logical_function_id: string;
  kind: string;
  canonical_name: string;
  c_signature: string;
  summary: string;
  confidence: number;
  source: string;
  version: number;
  instances: Array<{ platform: string; address: string; go_symbol: string | null }>;
}

export interface ExportResult {
  /** `<target_repo>/rea` directory the files were written to. */
  reaDir: string;
  /** Sorted file names written (`import_symbols_ghidra.py`, `rea_symbols.h`, `symbols.json`). */
  files: string[];
  /** Per-file SHA-256 hex digests (byte-determinism evidence). */
  sha256: Record<string, string>;
}

/** File names in the canonical (sorted) export order. */
export const EXPORT_FILES = ["import_symbols_ghidra.py", "rea_symbols.h", "symbols.json"] as const;

/**
 * Read the project's canonical symbols + instances (sorted, deterministic).
 * Exported for the MCP read tools and tests.
 */
export function listExportedSymbols(reaDb: ReaDb, projectId: string): ExportedSymbol[] {
  const cache = exporterCacheFor(reaDb);
  const rows = cache.symbols.all(projectId) as ExportSymbolRow[];
  const instRows = cache.instances.all(projectId) as ExportInstanceRow[];
  const byLogical = new Map<string, ExportInstanceRow[]>();
  for (const r of instRows) {
    const list = byLogical.get(r.logical_function_id) ?? [];
    list.push(r);
    byLogical.set(r.logical_function_id, list);
  }
  return rows.map((r) => {
    const insts = (byLogical.get(r.logical_function_id) ?? []).map((i) => ({
      platform: i.platform,
      address: i.address,
      go_symbol: i.go_symbol,
    }));
    return {
      canonical_key: r.canonical_key,
      logical_function_id: r.logical_function_id,
      kind: r.kind,
      canonical_name: r.canonical_name,
      c_signature: r.c_signature,
      summary: r.summary,
      confidence: r.confidence,
      source: r.source,
      version: r.version,
      instances: insts,
    };
  });
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Byte-deterministic `symbols.json` payload (2-space indent + trailing newline). */
export function renderSymbolsJson(symbols: ExportedSymbol[]): string {
  const payload = {
    schema: "rea-kanban/symbols/v1",
    symbols,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Byte-deterministic `rea_symbols.h`: `#pragma once` include guard,
 * forward declarations sorted by canonical key, and a trailing
 * `// 0x<addr>` comment per instance address.
 */
export function renderSymbolsHeader(symbols: ExportedSymbol[]): string {
  const lines: string[] = [
    "#pragma once",
    "/* rea_symbols.h — generated by REA-Kanban (D12). Do not edit by hand. */",
    "",
  ];
  for (const s of symbols) {
    const sig = s.c_signature.length > 0 ? s.c_signature : `void ${s.canonical_name}(void)`;
    const instComments = s.instances.map((i) => `/* ${i.platform} ${i.address} */`).join(" ");
    lines.push(
      `/* ${s.canonical_key} — ${s.canonical_name} (${s.kind}, confidence ${s.confidence.toFixed(2)}) ${instComments} */`,
    );
    lines.push(`${sig};`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Byte-deterministic `import_symbols_ghidra.py` (Py2/3-compatible):
 * embeds the symbol table (stable JSON), sets names/signatures at
 * runtime. No f-strings, no pathlib (spec §8.6).
 */
export function renderGhidraImportScript(symbols: ExportedSymbol[]): string {
  const embedded = stableStringify({ schema: "rea-kanban/symbols/v1", symbols });
  const lines: string[] = [
    "# import_symbols_ghidra.py — generated by REA-Kanban (D12).",
    "# Py2/3-compatible on purpose (spec 8.6): no f-strings, no pathlib.",
    "# Applies canonical names/signatures from the embedded symbol table",
    "# (rea-kanban/symbols/v1) to the open Ghidra program.",
    "import json",
    "",
    "SYMBOLS_JSON = r'''__SYMBOLS_JSON__'''",
    "",
    "def _apply():",
    "    data = json.loads(SYMBOLS_JSON)",
    "    fm = currentProgram.getFunctionManager()",
    "    for entry in data.get('symbols', []):",
    "        name = entry.get('canonical_name')",
    "        sig = entry.get('c_signature') or ''",
    "        for inst in entry.get('instances', []):",
    "            addr = inst.get('address')",
    "            if not addr or not name:",
    "                continue",
    "            try:",
    "                a = toAddr(addr)",
    "            except Exception:",
    "                continue",
    "            fn = fm.getFunctionAt(a)",
    "            if fn is None:",
    "                fn = fm.getFunctionContaining(a)",
    "            if fn is None:",
    "                continue",
    "            fn.setName(name, 1)  # SOURCE_IMPORT_GUESS equivalent",
    "            if sig:",
    "                try:",
    "                    fn.setSignature(sig)",
    "                except Exception:",
    "                    pass",
    "",
    "_apply()",
    "",
  ];
  return lines.join("\n").replace("__SYMBOLS_JSON__", embedded);
}

/**
 * Regenerate the three export files into `<target_repo>/rea/` for a
 * project (D12). Creates `rea/` if absent. Returns per-file digests.
 * Throws on unknown project.
 */
export function exportArtifacts(reaDb: ReaDb, projectId: string): ExportResult {
  const project = getProject(reaDb, projectId);
  if (project === null) throw new Error(`exportArtifacts: unknown project ${projectId}`);
  const symbols = listExportedSymbols(reaDb, projectId);
  const reaDir = join(project.target_repo_path, "rea");
  mkdirSync(reaDir, { recursive: true });

  const contents: Record<string, string> = {
    "symbols.json": renderSymbolsJson(symbols),
    "rea_symbols.h": renderSymbolsHeader(symbols),
    "import_symbols_ghidra.py": renderGhidraImportScript(symbols),
  };
  const digests: Record<string, string> = {};
  for (const name of EXPORT_FILES) {
    const text = contents[name] as string;
    writeFileSync(join(reaDir, name), text, "utf8");
    digests[name] = sha256(text);
  }
  return { reaDir, files: [...EXPORT_FILES], sha256: digests };
}
