import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
 * works standalone in a Ghidra scripting context. The payload is
 * base64-embedded (PR1 W1 #11: a `'''` sequence or non-ASCII text in
 * a summary can never break the generated source), each instance
 * carries its binary SHA-256 so the script refuses to apply addresses
 * to a different program (PR1 W1 #13), and names/signatures are
 * applied through the real Ghidra 12.2 API surface
 * (`SourceType.IMPORTED`, `ApplyFunctionSignatureCmd` — PR1 W1 #14;
 * failures are surfaced, never swallowed).
 *
 * Publication is all-or-restore (PR1 W1 #15): the full file set is
 * staged to temp files, then renamed into place; on any failure the
 * previous contents are restored (or created files removed), so a
 * failed export never leaves a half-published `rea/` directory.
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
  binary_sha256: string;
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
              b.sha256 AS binary_sha256,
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
  instances: Array<{
    platform: string;
    /** Binary SHA-256 the instance address belongs to (PR1 W1 #13). */
    binary_sha256: string;
    address: string;
    go_symbol: string | null;
  }>;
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
      binary_sha256: i.binary_sha256,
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
 *
 * PR1 W1 #12: the per-instance comments are LINE comments (`//`),
 * never nested block comments — an outer block comment wrapping
 * per-instance block comments is invalid C (C block comments do not
 * nest; the first terminator closes the outer comment and the rest
 * becomes stray tokens).
 */
export function renderSymbolsHeader(symbols: ExportedSymbol[]): string {
  const lines: string[] = [
    "#pragma once",
    "/* rea_symbols.h — generated by REA-Kanban (D12). Do not edit by hand. */",
    "",
  ];
  for (const s of symbols) {
    const sig = s.c_signature.length > 0 ? s.c_signature : `void ${s.canonical_name}(void)`;
    lines.push(
      `/* ${s.canonical_key} — ${s.canonical_name} (${s.kind}, confidence ${s.confidence.toFixed(2)}) */`,
    );
    for (const i of s.instances) {
      lines.push(`// ${i.platform} ${i.address} binary:${i.binary_sha256}`);
    }
    lines.push(`${sig};`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Byte-deterministic `import_symbols_ghidra.py` (Py2/3-compatible):
 * embeds the symbol table (stable JSON), sets names/signatures at
 * runtime. No f-strings, no pathlib (spec §8.6).
 *
 * PR1 W1 #11: the payload is base64-encoded UTF-8 JSON, decoded
 * before `json.loads` — a summary containing `'''` (or any non-ASCII
 * text) can never terminate/break the generated literal.
 *
 * PR1 W1 #13: every instance carries `binary_sha256`; the script
 * compares `currentProgram.getExecutableSHA256()` against it and
 * reports (never applies) mismatches — addresses from one binary are
 * never resolved against another program.
 *
 * PR1 W1 #14: real Ghidra 12.2 API surface —
 * `SourceType.IMPORTED` from `ghidra.program.model.symbol` (a raw
 * integer `1` is not a `SourceType` and throws), and signatures via
 * `ApplyFunctionSignatureCmd` with `CParserUtils.parseSignature`
 * (there is no `Function.setSignature` method). Failures are
 * reported via `println` and counted — no bare `except: pass`.
 */
export function renderGhidraImportScript(symbols: ExportedSymbol[]): string {
  const embedded = stableStringify({ schema: "rea-kanban/symbols/v1", symbols });
  const payloadB64 = Buffer.from(embedded, "utf8").toString("base64");
  const lines: string[] = [
    "# import_symbols_ghidra.py — generated by REA-Kanban (D12).",
    "# Py2/3-compatible on purpose (spec 8.6): no f-strings, no pathlib.",
    "# Applies canonical names/signatures from the embedded symbol table",
    "# (rea-kanban/symbols/v1) to the open Ghidra program.",
    "# Payload: base64(utf8(json)) — cannot be broken by quotes/non-ASCII.",
    "import base64",
    "import json",
    "",
    "SYMBOLS_B64 = '__SYMBOLS_B64__'",
    "",
    "def _decode_payload():",
    "    return json.loads(base64.b64decode(SYMBOLS_B64).decode('utf-8'))",
    "",
    "def _apply():",
    "    from ghidra.app.cmd.function import ApplyFunctionSignatureCmd",
    "    from ghidra.app.util.cparser.C import CParserUtils",
    "    from ghidra.program.model.symbol import SourceType",
    "    data = _decode_payload()",
    "    fm = currentProgram.getFunctionManager()",
    "    try:",
    "        prog_sha = currentProgram.getExecutableSHA256()",
    "    except Exception as exc:",
    "        println('import_symbols_ghidra: cannot read program SHA-256: ' + str(exc))",
    "        prog_sha = None",
    "    applied = 0",
    "    skipped = 0",
    "    failed = 0",
    "    for entry in data.get('symbols', []):",
    "        name = entry.get('canonical_name')",
    "        sig = entry.get('c_signature') or ''",
    "        for inst in entry.get('instances', []):",
    "            addr = inst.get('address')",
    "            if not addr or not name:",
    "                continue",
    "            inst_sha = inst.get('binary_sha256')",
    "            if prog_sha is None or inst_sha != prog_sha:",
    "                println('import_symbols_ghidra: SKIP ' + str(name) + ' @ ' + str(addr) +",
    "                        ' (binary digest mismatch: program=' + str(prog_sha) +",
    "                        ' instance=' + str(inst_sha) + ')')",
    "                skipped += 1",
    "                continue",
    "            try:",
    "                a = toAddr(addr)",
    "            except Exception as exc:",
    "                println('import_symbols_ghidra: FAIL ' + str(name) + ' @ ' + str(addr) +",
    "                        ': bad address: ' + str(exc))",
    "                failed += 1",
    "                continue",
    "            fn = fm.getFunctionAt(a)",
    "            if fn is None:",
    "                fn = fm.getFunctionContaining(a)",
    "            if fn is None:",
    "                println('import_symbols_ghidra: SKIP ' + str(name) + ' @ ' + str(addr) +",
    "                        ': no function at address')",
    "                skipped += 1",
    "                continue",
    "            try:",
    "                fn.setName(name, SourceType.IMPORTED)",
    "            except Exception as exc:",
    "                println('import_symbols_ghidra: FAIL setName ' + str(name) + ' @ ' +",
    "                        str(addr) + ': ' + str(exc))",
    "                failed += 1",
    "                continue",
    "            if sig:",
    "                try:",
    "                    parsed = CParserUtils.parseSignature(None, currentProgram, sig)",
    "                    cmd = ApplyFunctionSignatureCmd(fn.getEntryPoint(), parsed,",
    "                                                    SourceType.IMPORTED)",
    "                    if not cmd.applyTo(currentProgram, monitor):",
    "                        println('import_symbols_ghidra: FAIL signature ' + str(name) +",
    "                                ' @ ' + str(addr) + ': ApplyFunctionSignatureCmd refused')",
    "                        failed += 1",
    "                        continue",
    "                except Exception as exc:",
    "                    println('import_symbols_ghidra: FAIL signature ' + str(name) + ' @ ' +",
    "                            str(addr) + ': ' + str(exc))",
    "                    failed += 1",
    "                    continue",
    "            applied += 1",
    "    println('import_symbols_ghidra: applied=' + str(applied) +",
    "            ' skipped=' + str(skipped) + ' failed=' + str(failed))",
    "    if failed > 0:",
    "        raise RuntimeError('import_symbols_ghidra: ' + str(failed) + ' instance(s) failed')",
    "",
    "_apply()",
    "",
  ];
  return lines.join("\n").replace("__SYMBOLS_B64__", payloadB64);
}

/**
 * Regenerate the three export files into `<target_repo>/rea/` for a
 * project (D12). Creates `rea/` if absent. Returns per-file digests.
 * Throws on unknown project.
 *
 * PR1 W1 #15 (all-or-restore publication): the full set is staged to
 * temp files inside `rea/` first; only when every temp write
 * succeeds are the files renamed into place. On ANY failure the
 * previously published contents are restored (files that did not
 * exist before are removed), so the directory never holds a partial
 * new set. Approval recovery needs no special path: exports are
 * deterministic from the `symbols` table, so re-running
 * `exportArtifacts` after a failure republishes the correct set.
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
  const stamp = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const staged = new Map<string, string>();
  const backups = new Map<string, string | null>();
  try {
    // Stage the full set to temp files first (no live file touched yet).
    for (const name of EXPORT_FILES) {
      const tmpPath = join(reaDir, `.${name}.tmp.${stamp}`);
      writeFileSync(tmpPath, contents[name] as string, "utf8");
      staged.set(name, tmpPath);
    }
    // Snapshot current contents for restore-on-failure.
    for (const name of EXPORT_FILES) {
      const live = join(reaDir, name);
      backups.set(name, existsSync(live) ? readFileSync(live, "utf8") : null);
    }
    // Publish all-or-restore: rename every staged file into place.
    for (const name of EXPORT_FILES) {
      renameSync(staged.get(name) as string, join(reaDir, name));
    }
  } catch (cause) {
    // Restore previous contents and drop staged temps, then rethrow.
    // A name with NO snapshot (`backups.has` false — snapshot itself
    // failed) is never touched: deleting a live file we failed to
    // snapshot would be data loss, strictly worse than the failure.
    // A snapshot of `null` means the file did not exist before, so a
    // partially published new file is removed.
    for (const name of EXPORT_FILES) {
      const live = join(reaDir, name);
      if (backups.has(name)) {
        const prev = backups.get(name) as string | null;
        try {
          if (prev === null) {
            if (existsSync(live)) rmSync(live, { force: true });
          } else {
            writeFileSync(live, prev, "utf8");
          }
        } catch {
          // Best-effort restore; the original error still propagates.
        }
      }
      const tmpPath = staged.get(name);
      if (tmpPath !== undefined) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    throw cause;
  }
  const digests: Record<string, string> = {};
  for (const name of EXPORT_FILES) {
    digests[name] = sha256(contents[name] as string);
  }
  return { reaDir, files: [...EXPORT_FILES], sha256: digests };
}
