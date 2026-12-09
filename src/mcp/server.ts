import type { ReaDb } from "../db/client";
import { listExportedSymbols } from "../symbols/exporter";
import { type ProposeResult, proposeSymbol, type SymbolProposalInput } from "../symbols/registry";

/**
 * REA-Kanban board MCP server (spec §7 M5.5) — OUR tools for agent
 * sessions, distinct from the upstream REA MCP (`src/rea/client.ts`
 * speaks to `rea mcp` in the container; this server speaks to the
 * board database).
 *
 * Framing mirrors the proven driver pattern in `src/rea/client.ts`:
 * line-delimited JSON-RPC 2.0 on stdio, requests correlated by `id`,
 * `notifications/initialized` after `initialize`. Tools are thin
 * wrappers over the registry/queries — all validation and
 * transactions live there (D23).
 *
 * Tools:
 * - `rea_get_symbol(address|go_symbol)` — by instance address (any
 *   binary) or by Go symbol path (canonical key / go_symbol /
 *   canonical name).
 * - `rea_search_symbols(query)` — substring search over canonical
 *   names/keys/signatures/summaries (deterministic sort).
 * - `rea_list_callee_symbols(logicalId)` — approved symbols of the
 *   logical's direct callees.
 * - `rea_propose_symbol(...)` — thin wrapper over `proposeSymbol`.
 */

export const BOARD_MCP_TOOLS = [
  {
    name: "rea_get_symbol",
    description: "Look up a symbol by instance address (0x…) or Go symbol path.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Instance address in any binary, e.g. 0x401000" },
        go_symbol: {
          type: "string",
          description: "Go symbol path (canonical key), e.g. main.main",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rea_search_symbols",
    description: "Substring search over canonical names, keys, signatures, summaries.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Case-insensitive substring to match" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "rea_list_callee_symbols",
    description: "Approved symbols of the direct callees of a logical function.",
    inputSchema: {
      type: "object",
      properties: {
        logicalId: { type: "string", description: "Logical function id" },
      },
      required: ["logicalId"],
      additionalProperties: false,
    },
  },
  {
    name: "rea_propose_symbol",
    description:
      "Propose a canonical symbol (name/signature/evidence). Anchors must resolve (D23); returns the computed confidence. Thin wrapper over the registry.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string" },
        kind: { type: "string", enum: ["function", "global", "struct", "enum"] },
        proposedName: { type: "string" },
        cSignature: { type: "string" },
        summary: { type: "string" },
        algorithmNotes: { type: "string" },
        typesJson: { type: "string" },
        evidence: { type: "object" },
        confidenceAdvisory: { type: "number" },
      },
      required: ["cardId", "kind", "proposedName", "evidence"],
      additionalProperties: false,
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Handle one JSON-RPC request object; returns the response (or null for notifications). */
export function handleBoardMcpRequest(
  reaDb: ReaDb,
  projectId: string,
  request: JsonRpcRequest,
): JsonRpcResponse | null {
  const id = request.id ?? null;
  const method = request.method ?? "";

  if (method.startsWith("notifications/")) return null;

  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });

  try {
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: "2024-11-05",
          serverInfo: { name: "rea-kanban-board", version: "0.1.0" },
          capabilities: { tools: {} },
        });
      case "tools/list":
        return ok({ tools: BOARD_MCP_TOOLS });
      case "tools/call": {
        const params = (request.params ?? {}) as Record<string, unknown>;
        const name = typeof params.name === "string" ? params.name : "";
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const toolResult = callBoardTool(reaDb, projectId, name, args);
        return ok(toolResult);
      }
      case "ping":
        return ok({});
      default:
        return err(-32601, `Method not found: ${method}`);
    }
  } catch (cause) {
    return err(-32603, cause instanceof Error ? cause.message : String(cause));
  }
}

/** MCP tool-result envelope: text content + structuredContent. */
function toolOk(payload: unknown): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: { result: payload },
  };
}

function toolError(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/** Dispatch one tool call to the registry/queries. */
export function callBoardTool(
  reaDb: ReaDb,
  projectId: string,
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  switch (name) {
    case "rea_get_symbol":
      return toolGetSymbol(reaDb, projectId, args);
    case "rea_search_symbols":
      return toolSearchSymbols(reaDb, projectId, args);
    case "rea_list_callee_symbols":
      return toolListCalleeSymbols(reaDb, projectId, args);
    case "rea_propose_symbol":
      return toolProposeSymbol(reaDb, projectId, args);
    default:
      return toolError(`unknown tool: ${name}`);
  }
}

function toolGetSymbol(
  reaDb: ReaDb,
  projectId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const address = typeof args.address === "string" ? args.address : undefined;
  const goSymbol = typeof args.go_symbol === "string" ? args.go_symbol : undefined;
  if (address === undefined && goSymbol === undefined) {
    return toolError("rea_get_symbol requires address or go_symbol");
  }
  const symbols = listExportedSymbols(reaDb, projectId);
  let found: (typeof symbols)[number] | undefined;
  if (address !== undefined) {
    const needle = address.toLowerCase();
    found = symbols.find((s) => s.instances.some((i) => i.address.toLowerCase() === needle));
  } else if (goSymbol !== undefined) {
    found = symbols.find(
      (s) =>
        s.canonical_key === goSymbol ||
        s.canonical_name === goSymbol ||
        s.instances.some((i) => i.go_symbol === goSymbol),
    );
  }
  return toolOk(found ?? null);
}

function toolSearchSymbols(
  reaDb: ReaDb,
  projectId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const query = typeof args.query === "string" ? args.query.toLowerCase() : "";
  if (query.length === 0) return toolError("rea_search_symbols requires a non-empty query");
  const symbols = listExportedSymbols(reaDb, projectId).filter(
    (s) =>
      s.canonical_name.toLowerCase().includes(query) ||
      s.canonical_key.toLowerCase().includes(query) ||
      s.c_signature.toLowerCase().includes(query) ||
      s.summary.toLowerCase().includes(query),
  );
  return toolOk(symbols);
}

function toolListCalleeSymbols(
  reaDb: ReaDb,
  projectId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const logicalId = typeof args.logicalId === "string" ? args.logicalId : "";
  if (logicalId.length === 0) return toolError("rea_list_callee_symbols requires logicalId");
  const rows = reaDb.db
    .prepare(
      `SELECT DISTINCT lm2.logical_function_id AS logical_function_id
       FROM logical_members lm1
       JOIN call_edges ce ON ce.binary_id = lm1.binary_id AND ce.caller_address = lm1.address
       JOIN logical_members lm2 ON lm2.binary_id = ce.binary_id AND lm2.address = ce.callee_address
       WHERE lm1.logical_function_id = ?
       ORDER BY lm2.logical_function_id`,
    )
    .all(logicalId) as Array<{ logical_function_id: string }>;
  const calleeIds = new Set(rows.map((r) => r.logical_function_id));
  // Approved symbols only (D22 prepass or agent-approved); unapproved
  // callees are the caller's pending work, not board knowledge yet.
  const symbols = listExportedSymbols(reaDb, projectId).filter((s) =>
    calleeIds.has(s.logical_function_id),
  );
  return toolOk(symbols);
}

function toolProposeSymbol(
  reaDb: ReaDb,
  _projectId: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const invalid = (msg: string): Record<string, unknown> => toolError(msg);
  if (typeof args.cardId !== "string") return invalid("rea_propose_symbol requires cardId");
  const kind = args.kind;
  if (kind !== "function" && kind !== "global" && kind !== "struct" && kind !== "enum") {
    return invalid("rea_propose_symbol requires kind ∈ function|global|struct|enum");
  }
  if (typeof args.proposedName !== "string")
    return invalid("rea_propose_symbol requires proposedName");
  if (args.evidence === undefined) return invalid("rea_propose_symbol requires evidence");
  const input: SymbolProposalInput = {
    cardId: args.cardId,
    kind,
    proposedName: args.proposedName,
    cSignature: typeof args.cSignature === "string" ? args.cSignature : undefined,
    summary: typeof args.summary === "string" ? args.summary : undefined,
    algorithmNotes: typeof args.algorithmNotes === "string" ? args.algorithmNotes : undefined,
    typesJson: typeof args.typesJson === "string" ? args.typesJson : undefined,
    evidence: args.evidence as SymbolProposalInput["evidence"],
    confidenceAdvisory:
      typeof args.confidenceAdvisory === "number" ? args.confidenceAdvisory : undefined,
  };
  const result: ProposeResult = proposeSymbol(reaDb, input);
  if (!result.ok) {
    return {
      content: [{ type: "text", text: `${result.code}: ${result.reason}` }],
      isError: true,
      structuredContent: { result },
    };
  }
  return toolOk(result);
}

// ---------------------------------------------------------------------------
// stdio loop
// ---------------------------------------------------------------------------

/**
 * Run the board MCP server on stdio until stdin closes (line-delimited
 * JSON-RPC, mirroring `src/rea/client.ts` framing on the server side).
 * Binds `projectId` for read tools; propose calls derive the project
 * from the card. Exported separately from the handler so tests can
 * drive {@link handleBoardMcpRequest} without a subprocess.
 */
export async function runBoardMcpServer(reaDb: ReaDb, projectId: string): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line.length === 0) continue;
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(line) as JsonRpcRequest;
      } catch {
        continue;
      }
      const response = handleBoardMcpRequest(reaDb, projectId, request);
      if (response !== null) {
        await Bun.stdout.write(`${JSON.stringify(response)}\n`);
      }
    }
  }
}
