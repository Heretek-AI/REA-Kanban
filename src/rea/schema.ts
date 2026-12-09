import { z } from "zod";

/**
 * REA MCP dump/tool-result validation (spec §7 M3.2, D3/D24).
 *
 * Every schema here is derived ONLY from captured M0 artifacts — the
 * 274-tool catalog (`tests/fixtures/rea-tools-list.json`), the tiny-ELF
 * round-trip transcripts (`.scratch/mcp-tiny-raw.ndjson`,
 * `.scratch/mcp-analyze-complete.ndjson`), and the Spike D-a2 magpie
 * dumps (`.scratch/rea-da2-*.ndjson`). Nothing is invented: where REA
 * promotes inventory rows into a retained-Evidence parent (the 84,719-row
 * magpie `list_procedures` case), the schema models the delivered summary
 * projection AND the paged inventory rows the D-a2c driver read back via
 * `inspect_analysis_view` (`{source_index, record:{address, value, ...}}`).
 *
 * Parse helpers THROW `ZodError` on mismatch — tests and the importer
 * rely on loud failure over silent coercion (spec §2: never guess shapes).
 */

/** JSON-RPC 2.0 envelope as REA emits it on stdio (line-delimited). */
export const jsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.union([z.number(), z.string()]),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .passthrough()
    .optional(),
});
export type JsonRpcResponse = z.output<typeof jsonRpcResponseSchema>;

/** MCP `initialize` result (Spike C: protocolVersion 2024-11-05). */
export const mcpInitializeResultSchema = z.object({
  protocolVersion: z.string().min(1),
  serverInfo: z
    .object({
      name: z.string().min(1),
      version: z.string(),
    })
    .passthrough(),
  capabilities: z.record(z.unknown()).optional(),
});
export type McpInitializeResult = z.output<typeof mcpInitializeResultSchema>;

/** MCP `tools/call` result envelope: content[] + structuredContent. */
export const mcpToolResultSchema = z.object({
  content: z
    .array(
      z
        .object({
          type: z.string(),
          text: z.string().optional(),
        })
        .passthrough(),
    )
    .default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
export type McpToolResult = z.output<typeof mcpToolResultSchema>;

/**
 * `open_binary` result (Spike C tiny ELF + D-a2 magpie, verbatim shape):
 * `{"result":{"path":…,"sha256":…,"kind":"executable","format":"elf","architecture":"x86_64"}}`
 * inside `structuredContent.result`.
 */
export const openBinaryResultSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  kind: z.string().min(1),
  format: z.string(),
  architecture: z.string(),
});
export type OpenBinaryResult = z.output<typeof openBinaryResultSchema>;

/**
 * One inventory row — the record inside a paged `inspect_analysis_view`
 * page (`{source_index, record}`) and, in the tiny-ELF capture, the
 * direct `normalized_result` entries. Shape pinned from
 * `.scratch/mcp-tiny-raw.ndjson` (id=3) and the D-a2c `SAMPLE_ROW`:
 * `{address, value, symbol:{primary,dynamic,external,type,source},
 *   procedure:{external,thunk,thunk_target}}`.
 * `address` is either a lowercase `0x…` VA or `EXTERNAL:0xN`.
 */
export const inventoryRecordSchema = z.object({
  address: z.string().min(1),
  value: z.string(),
  symbol: z
    .object({
      primary: z.boolean(),
      dynamic: z.boolean(),
      external: z.boolean(),
      type: z.string(),
      source: z.string(),
    })
    .passthrough()
    .optional(),
  procedure: z
    .object({
      external: z.boolean(),
      thunk: z.boolean(),
      thunk_target: z.string().nullable().optional(),
    })
    .passthrough()
    .optional(),
});
export type InventoryRecord = z.output<typeof inventoryRecordSchema>;

/** Paged inventory row wrapper (`inspect_analysis_view` native-inventory). */
export const inventoryPageRowSchema = z.object({
  source_index: z.number().int().nonnegative(),
  record: inventoryRecordSchema,
});
export type InventoryPageRow = z.output<typeof inventoryPageRowSchema>;

/**
 * Coverage block on inventory summaries (D-a2 verbatim):
 * `{"status":"complete-within-view","examined":84719,"total":84719,
 *   "next_offset":null,"exhausted":true}`.
 */
export const coverageSchema = z.object({
  status: z.string(),
  examined: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable().optional(),
  exhausted: z.boolean().optional(),
});
export type Coverage = z.output<typeof coverageSchema>;

/**
 * Inventory summary projection — what `list_procedures`/`list_strings`
 * actually deliver in the response body at magpie scale (D-a2: 9,766-byte
 * summary; the 84,719 rows are retained Evidence behind
 * `normalized_result.parent_evidence_id`). `normalized_result` carries
 * `{kind:"summary", view:{kind:"summary"}, parent_evidence_id, coverage,
 *  summary:{collection,row_count,discovery_coverage,selectable_fields}}`.
 */
export const inventorySummaryNormalizedSchema = z.object({
  kind: z.string().optional(),
  view: z.object({ kind: z.string() }).passthrough().optional(),
  parent_evidence_id: z.string().min(1),
  artifact: z.object({ path: z.string(), sha256: z.string() }).passthrough().optional(),
  coverage: coverageSchema.optional(),
  summary: z
    .object({
      collection: z.string(),
      row_count: z.number().int().nonnegative(),
      discovery_coverage: z.string().optional(),
      selectable_fields: z.array(z.string()).optional(),
    })
    .passthrough()
    .optional(),
  parent_operation: z.string().optional(),
});
export type InventorySummaryNormalized = z.output<typeof inventorySummaryNormalizedSchema>;

/**
 * `binary_overview` normalized_result (D-a2 verbatim):
 * `{document, image_base:"0x400000", segments[], segment_count,
 *   procedure_count:84719, string_count:152395, inventory_coverage}`.
 */
export const binaryOverviewNormalizedSchema = z.object({
  document: z.string(),
  image_base: z.string(),
  segments: z
    .array(
      z
        .object({
          name: z.string(),
          start: z.string(),
          end: z.string(),
          length: z.number().int().nonnegative(),
          image_base: z.string().optional(),
          address_space: z.string().optional(),
        })
        .passthrough(),
    )
    .default([]),
  segment_count: z.number().int().nonnegative(),
  procedure_count: z.number().int().nonnegative(),
  string_count: z.number().int().nonnegative(),
  inventory_coverage: z.record(z.unknown()).optional(),
});
export type BinaryOverviewNormalized = z.output<typeof binaryOverviewNormalizedSchema>;

/**
 * `analyze_function` dossier procedure object (Spike C complete capture;
 * `procedure.signature = "int main(void)"`).
 */
export const dossierProcedureSchema = z.object({
  address: z.string().min(1),
  name: z.string(),
  signature: z.string().optional(),
  symbol: z.record(z.unknown()).optional(),
  classification: z.record(z.unknown()).optional(),
  body: z.record(z.unknown()).optional(),
  locals: z.array(z.record(z.unknown())).optional(),
});
export type DossierProcedure = z.output<typeof dossierProcedureSchema>;

/** Reference entry inside a dossier (`incoming_`/`outgoing_references`). */
export const dossierReferenceSchema = z
  .object({
    source_address: z.string().optional(),
    target_address: z.string().optional(),
    source_procedure: dossierProcedureSchema.nullable().optional(),
    target_procedure: dossierProcedureSchema.nullable().optional(),
  })
  .passthrough();
export type DossierReference = z.output<typeof dossierReferenceSchema>;

/**
 * `analyze_function detail:"complete"` normalized_result (Spike C
 * verbatim keys): procedure, pseudocode, assembly, comments, callers,
 * callees, incoming_references, outgoing_references, unresolved_calls,
 * referenced_strings, referenced_names, basic_blocks, native_api,
 * native_value_flow, facet_availability, limitation_codes, limitations.
 * (Dossier facets `native_value_flow` carry REA's only p-code — no
 * standalone p-code/HighSymbol tools exist in the 274-tool catalog.)
 */
export const analyzeFunctionDossierSchema = z.object({
  procedure: dossierProcedureSchema,
  pseudocode: z.string().optional(),
  assembly: z.array(z.string()).optional(),
  comments: z.array(z.record(z.unknown())).optional(),
  callers: z.array(dossierProcedureSchema).optional(),
  callees: z.array(dossierProcedureSchema).optional(),
  incoming_references: z.array(dossierReferenceSchema).optional(),
  outgoing_references: z.array(dossierReferenceSchema).optional(),
  unresolved_calls: z.array(z.unknown()).optional(),
  referenced_strings: z.array(z.unknown()).optional(),
  referenced_names: z.array(z.record(z.unknown())).optional(),
  basic_blocks: z.array(z.record(z.unknown())).optional(),
  native_api: z.record(z.unknown()).optional(),
  native_value_flow: z.record(z.unknown()).optional(),
  facet_availability: z.record(z.unknown()).optional(),
  limitation_codes: z.array(z.string()).optional(),
  limitations: z.array(z.string()).optional(),
});
export type AnalyzeFunctionDossier = z.output<typeof analyzeFunctionDossierSchema>;

/**
 * unstrip 2.2.0 `-f json` document (verified live in M3 against the pinned
 * binary: top keys `schema_version, container, arch, pclntab_offset,
 * pclntab_size, text_start, function_count, functions[]`; each function
 * `{address,end,size,name,file,start_line,signature?,signature_source?,
 * signature_release?}`). Addresses are decimal integers.
 */
export const unstripFunctionSchema = z.object({
  address: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  name: z.string().min(1),
  file: z.string().optional(),
  start_line: z.number().int().nonnegative().optional(),
  signature: z.string().optional(),
  signature_source: z.enum(["reflection", "stdlib"]).optional(),
  signature_release: z.string().optional(),
});
export type UnstripFunction = z.output<typeof unstripFunctionSchema>;

export const unstripDocumentSchema = z.object({
  schema_version: z.number(),
  container: z.string().optional(),
  arch: z.string().optional(),
  pclntab_offset: z.number().int().nonnegative().optional(),
  pclntab_size: z.number().int().nonnegative().optional(),
  text_start: z.number().int().nonnegative().optional(),
  function_count: z.number().int().nonnegative(),
  functions: z.array(unstripFunctionSchema),
});
export type UnstripDocument = z.output<typeof unstripDocumentSchema>;

/**
 * unstrip 2.2.0 `-f json --xrefs` document (verified live in M3):
 * `{schema_version:1, edges:[{call_site, caller_addr, caller_name,
 * callee_addr, callee_name}]}` — 670,595 edges on magpie Linux.
 */
export const unstripXrefEdgeSchema = z.object({
  call_site: z.number().int().nonnegative(),
  caller_addr: z.number().int().nonnegative(),
  caller_name: z.string(),
  callee_addr: z.number().int().nonnegative(),
  callee_name: z.string(),
});
export type UnstripXrefEdge = z.output<typeof unstripXrefEdgeSchema>;

export const unstripXrefsDocumentSchema = z.object({
  schema_version: z.number(),
  edges: z.array(unstripXrefEdgeSchema),
});
export type UnstripXrefsDocument = z.output<typeof unstripXrefsDocumentSchema>;

/**
 * Extract `structuredContent` from a tool-call result, throwing on shape
 * mismatch (missing envelope, error flag). REA signals tool failure two
 * ways (D-a captures): `result.isError` with a JSON error in `content`,
 * or a top-level JSON-RPC `error`. Both become thrown Errors carrying the
 * verbatim text — the importer never guesses past a failed call.
 */
export function structuredContentOf(result: unknown): Record<string, unknown> {
  const parsed = mcpToolResultSchema.parse(result);
  if (parsed.isError === true) {
    const text = parsed.content[0]?.text ?? "";
    throw new Error(`REA tool error: ${text}`);
  }
  const sc = parsed.structuredContent;
  if (typeof sc !== "object" || sc === null || Array.isArray(sc)) {
    throw new Error("REA tool result missing structuredContent object");
  }
  return sc as Record<string, unknown>;
}

/** Parse an `open_binary` structuredContent (`{result:{…}}`). */
export function parseOpenBinaryResult(
  structuredContent: Record<string, unknown>,
): OpenBinaryResult {
  return openBinaryResultSchema.parse(structuredContent.result);
}

/** Parse a `binary_overview` normalized_result out of structuredContent. */
export function parseBinaryOverview(
  structuredContent: Record<string, unknown>,
): BinaryOverviewNormalized {
  return binaryOverviewNormalizedSchema.parse(structuredContent.normalized_result);
}

/**
 * Parse an inventory summary (`list_procedures`/`list_strings` at scale):
 * returns the parent Evidence id to page plus coverage/row counts.
 */
export function parseInventorySummary(
  structuredContent: Record<string, unknown>,
): InventorySummaryNormalized {
  return inventorySummaryNormalizedSchema.parse(structuredContent.normalized_result);
}

/** Parse one paged inventory row (`{source_index, record}`). */
export function parseInventoryPageRow(value: unknown): InventoryPageRow {
  return inventoryPageRowSchema.parse(value);
}

/** Parse an `analyze_function` dossier normalized_result. */
export function parseAnalyzeDossier(
  structuredContent: Record<string, unknown>,
): AnalyzeFunctionDossier {
  return analyzeFunctionDossierSchema.parse(structuredContent.normalized_result);
}

/** Parse a full unstrip document; throws ZodError on schema drift. */
export function parseUnstripDocument(value: unknown): UnstripDocument {
  return unstripDocumentSchema.parse(value);
}

/** Parse a full unstrip xrefs document; throws ZodError on schema drift. */
export function parseUnstripXrefs(value: unknown): UnstripXrefsDocument {
  return unstripXrefsDocumentSchema.parse(value);
}
