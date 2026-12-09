/**
 * Agent runner contract (spec §7 M6.1, D18, §5.3).
 *
 * Normalized `AgentEvent` union derived ONLY from the two real NDJSON
 * fixtures captured in M0 Spike E on the installed CLIs
 * (OpenCode 2.5.0 / Claude Code 2.1.332):
 *
 * OpenCode (`tests/fixtures/opencode-sample.ndjson`, 3 lines) emits
 * JSON objects whose `part.type` drives the shape:
 * - `step-start`   {id, messageID, sessionID, snapshot, type}
 * - `text`         {id, messageID, sessionID, text, time, type}  → `ok`
 * - `step-finish`  {cost, tokens:{input,output,reasoning,cache:{read,write}}, reason:"stop", …}
 *
 * Claude Code (`tests/fixtures/claude-sample.ndjson`, 11 lines) emits:
 * - `system`/`hook_started` ×4, `system`/`hook_response` ×4 → **dropped**.
 * - `system`/`init` ×1 → preserved as one `system` event (replay fidelity).
 * - `assistant` with `message.content:[{type:"text",text:"ok"}]`
 *   and `message.usage:{input_tokens,output_tokens}` → `ok` text event.
 *   Content blocks of type `tool_use` (name/input) and `tool_result`
 *   map to their own variants below (the fixture's `reply ok` turn has
 *   none; the mapping is the documented claude stream-json shape and is
 *   unit-tested synthetically — it never invents a live-call requirement).
 * - `result` subtype `success`, `is_error:false`,
 *   `usage:{input_tokens:31131,output_tokens:23}`, `result:"ok"` →
 *   terminal `done` event carrying usage. The assistant message's
 *   trailing text (`ok`) is NOT re-emitted from `result` (it duplicates
 *   the assistant text event).
 *
 * Tool events are absent from both fixtures (a plain-text turn); the
 * `tool_use` / `tool_result` variants exist so M7 dispatch can surface
 * them without a contract change, and the claude `tool_use` mapping is
 * pinned by synthetic tests. OpenCode `tool` parts (unseen in fixture)
 * are normalized the same way when `part.type === "tool"` if present;
 * unknown shapes fall through to the raw-preserving `system` variant
 * rather than being guessed at.
 */

/** Normalized token usage (both CLIs mapped onto one shape). */
export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  /** Present on OpenCode step-finish; 0 when the source omits it. */
  reasoningTokens: number;
  /** Present on OpenCode step-finish; 0 when the source omits it. */
  cacheReadTokens: number;
  /** Present on OpenCode step-finish; 0 when the source omits it. */
  cacheWriteTokens: number;
}

/**
 * Normalized stream event. Every live runner and `ReplayRunner` emit
 * exactly this union (D23: identical bundle ⇒ identical events).
 */
export type AgentEvent =
  /** Assistant text chunk/delta. */
  | { type: "text"; text: string }
  /** A tool invocation the agent requested. */
  | { type: "tool_use"; name: string; input?: unknown; id?: string }
  /** The result of a tool invocation. */
  | { type: "tool_result"; toolUseId?: string; name?: string; content?: unknown; isError?: boolean }
  /**
   * Session/step boundary. OpenCode `step-start` → `step_start`
   * (usage absent); `step-finish` + claude `result` success → `done`
   * (usage attached). `message_stop` is kept as an alias discriminant
   * for consumers that need the literal name; live runners emit `done`.
   */
  | { type: "step_start" }
  | { type: "done"; usage?: AgentUsage; costUsd?: number; reason?: string }
  | { type: "message_stop"; usage?: AgentUsage }
  /**
   * Lifecycle line with no normalized meaning (claude `system` init,
   * unknown/opaque lines). Preserved for transcript fidelity; never
   * counted as progress. `raw` is the parsed line when JSON, else the
   * trimmed text line.
   */
  | { type: "system"; raw: unknown }
  /**
   * Terminal failure (spawn failure, timeout, abort, non-JSON stdout
   * garbage failure). `failureClass` is the D10/D23 classification:
   * `'infra'` for crash/timeout/transport/container, `'code'` for
   * schema/gate/oracle failures — the runner-side default is `'infra'`;
   * {@link classifyFailure} in `src/gates/runner.ts` owns the table.
   */
  | { type: "error"; message: string; failureClass: "infra" | "code" };

/** Options for one agent run. `cwd` is always the card worktree. */
export interface RunOpts {
  /** Prompt text (the assembled bundle PROMPT.md body; runner decides argv). */
  prompt: string;
  /** Working directory — the card's worktree. */
  cwd: string;
  /** Wall-clock budget; on expiry the process group is killed → error event. */
  timeoutMs?: number;
  /** Extra env merged over `process.env` for the child. */
  env?: Record<string, string>;
}

/** The thin argv-subprocess agent interface (D18). */
export interface AgentRunner {
  /** Stable adapter name (`opencode` | `claude` | `stub` | `replay`). */
  readonly name: string;
  /** Stream normalized events until `done`/`error`, then end iteration. */
  run(opts: RunOpts): AsyncIterable<AgentEvent>;
  /** Kill the in-flight run (if any). Safe to call when idle. */
  abort(): void;
}

/** A raw NDJSON line (already JSON-parsed when possible). */
export type RawLine = { parsed: unknown } | { text: string };
