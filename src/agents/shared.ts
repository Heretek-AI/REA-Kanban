import type { AgentEvent, AgentUsage, RawLine, RunOpts } from "./types";

/**
 * Shared subprocess plumbing + NDJSON normalization for the live
 * runners (spec §7 M6.2/M6.3, §5.3 traps). Both adapters feed raw
 * parsed lines through their normalizer here; this module owns:
 *
 * - argv-array spawn (`Bun.spawn`, never a shell string — spec §2);
 * - line-buffered stdout reading (chunks may split mid-line);
 * - timeout → SIGTERM then SIGKILL of the **process group**
 *   (`detached` is not a Bun option — verified against the installed
 *   bun-types — so the child is spawned under `setsid -w` when
 *   available, making `proc.pid` the process-group leader and
 *   `kill -TERM -<pgid>` reliable for the whole tree; without setsid
 *   we fall back to `proc.kill()` on the direct child only, which
 *   cannot reach grandchildren); abort() does the same with its own
 *   grace escalation, independent of the reader loop;
 * - the timeout timer lives until the process has exited AND both
 *   output drains have settled (bounded), so a stdout EOF while the
 *   process is still alive never loses the deadline;
 * - terminal `error` events for spawn failure / timeout / abort /
 *   non-zero exit without a `done` (all `'infra'` per D23);
 * - stderr tail captured into the error message (bounded).
 *
 * Sub-subagent containment: children are spawned in the worktree
 * (`cwd`), with `stdin: "ignore"` — neither CLI needs stdin.
 */

const DEFAULT_TIMEOUT_MS = 300_000;
const STDERR_TAIL_LINES = 20;

/** Narrow `unknown` to a plain record (JSON object) or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Normalize an OpenCode `tokens` object → {@link AgentUsage}. */
export function opencodeUsage(tokens: unknown): AgentUsage | undefined {
  const t = asRecord(tokens);
  if (t === null) return undefined;
  const cache = asRecord(t.cache) ?? {};
  return {
    inputTokens: num(t.input),
    outputTokens: num(t.output),
    reasoningTokens: num(t.reasoning),
    cacheReadTokens: num(cache.read),
    cacheWriteTokens: num(cache.write),
  };
}

/** Normalize a Claude `usage` object → {@link AgentUsage}. */
export function claudeUsage(usage: unknown): AgentUsage | undefined {
  const u = asRecord(usage);
  if (u === null) return undefined;
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    reasoningTokens: 0,
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
  };
}

/**
 * Normalize one **OpenCode** NDJSON line → 0..n events.
 *
 * Fixture-pinned branches (opencode 2.5.0 sample): `step-start` →
 * step_start; `text` part → text; `step-finish` → done(usage,cost).
 * `tool` parts (absent from the fixture) map state running→tool_use,
 * completed/error→tool_result. Everything else → `system` (preserved,
 * never invented). Non-JSON lines → `system` with the text.
 */
export function normalizeOpencodeLine(line: RawLine): AgentEvent[] {
  if ("text" in line) return [{ type: "system", raw: line.text }];
  const obj = asRecord(line.parsed);
  if (obj === null) return [{ type: "system", raw: line.parsed }];
  const part = asRecord(obj.part);
  const partType = part !== null ? str(part.type) : str(obj.type);
  if (partType === "step-start") return [{ type: "step_start" }];
  if (partType === "text") {
    const text = part !== null ? str(part.text) : "";
    return text.length > 0 ? [{ type: "text", text }] : [];
  }
  if (partType === "step-finish") {
    const ev: AgentEvent = {
      type: "done",
      reason: part !== null ? str(part.reason) || undefined : undefined,
    };
    const usage = part !== null ? opencodeUsage(part.tokens) : undefined;
    if (usage !== undefined) ev.usage = usage;
    const cost = part !== null ? part.cost : undefined;
    if (typeof cost === "number") ev.costUsd = cost;
    return [ev];
  }
  if (partType === "tool" && part !== null) {
    const state = asRecord(part.state) ?? {};
    const name = str(part.tool);
    const status = str(state.status);
    if (status === "running" || status === "pending") {
      return [{ type: "tool_use", name, input: state.input }];
    }
    return [
      {
        type: "tool_result",
        name,
        content: state.output ?? state.error,
        isError: status === "error" ? true : undefined,
      },
    ];
  }
  // Unknown/opaque line: preserve verbatim (transcript fidelity).
  return [{ type: "system", raw: line.parsed }];
}

/**
 * Normalize one **Claude Code** stream-json line → 0..n events.
 *
 * Fixture-pinned branches (claude 2.1.332 sample): `system` lines
 * (hook_started/hook_response/init) are lifecycle noise — **dropped**,
 * except `init` which is preserved as `system` once (session context);
 * `assistant` message text blocks → text; `tool_use` blocks →
 * tool_use; `user` tool_result blocks → tool_result; `result` success
 * → done(usage). **`result` with `is_error:true` → error('infra',
 * result text)** — a failed turn is transport/model failure, not a
 * code failure. The `result` text is never re-emitted as `text`
 * (it duplicates the assistant text in the fixture).
 */
export function normalizeClaudeLine(line: RawLine): AgentEvent[] {
  if ("text" in line) return [{ type: "system", raw: line.text }];
  const obj = asRecord(line.parsed);
  if (obj === null) return [{ type: "system", raw: line.parsed }];
  const type = str(obj.type);
  if (type === "system") {
    const subtype = str(obj.subtype);
    if (subtype === "init") return [{ type: "system", raw: line.parsed }];
    return []; // hook_started / hook_response: dropped (fixture: 8 lines)
  }
  if (type === "assistant") {
    const msg = asRecord(obj.message);
    if (msg === null) return [];
    const content = Array.isArray(msg.content) ? msg.content : [];
    const events: AgentEvent[] = [];
    for (const block of content) {
      const b = asRecord(block);
      if (b === null) continue;
      const bt = str(b.type);
      if (bt === "text") {
        const text = str(b.text);
        if (text.length > 0) events.push({ type: "text", text });
      } else if (bt === "tool_use") {
        events.push({
          type: "tool_use",
          name: str(b.name),
          input: b.input,
          id: str(b.id) || undefined,
        });
      }
    }
    return events;
  }
  if (type === "user") {
    const msg = asRecord(obj.message);
    const content = msg !== null && Array.isArray(msg.content) ? msg.content : [];
    const events: AgentEvent[] = [];
    for (const block of content) {
      const b = asRecord(block);
      if (b === null || str(b.type) !== "tool_result") continue;
      events.push({
        type: "tool_result",
        toolUseId: str(b.tool_use_id) || undefined,
        content: b.content,
        isError: b.is_error === true ? true : undefined,
      });
    }
    return events;
  }
  if (type === "result") {
    const isError = obj.is_error === true;
    if (isError) {
      return [
        {
          type: "error",
          message: `claude result error: ${str(obj.result) || str(obj.subtype) || "turn failed"}`,
          failureClass: "infra",
        },
      ];
    }
    const ev: AgentEvent = { type: "done", reason: str(obj.subtype) || "success" };
    const usage = claudeUsage(obj.usage);
    if (usage !== undefined) ev.usage = usage;
    return [ev];
  }
  return [{ type: "system", raw: line.parsed }];
}

/**
 * argv prefix that puts the child in its own session/process group,
 * resolved once: `setsid -w` (wait + same exit status; the wrapper
 * execs the program, so the spawned pid IS the group leader).
 * Bun has no `detached` spawn option (verified against the installed
 * bun-types), so this is the only way group kills are reliable.
 * Without setsid the direct child is still killed via `proc.kill()`,
 * but grandchildren holding the pipes cannot be reached.
 */
export const SETSID_PREFIX: string[] = ((): string[] => {
  if (typeof Bun.which !== "function") return [];
  const found = Bun.which("setsid");
  // Absolute path: bare `setsid` can ENOENT under Bun.spawn when the
  // supervisor's PATH differs from the shell's (linuxbrew shims).
  return found !== null ? [found, "-w"] : [];
})();

/**
 * Kill a spawned child tree: `kill` argv against the negative pgid
 * first (reliable only when the child was spawned under
 * {@link SETSID_PREFIX}, so `proc.pid` is the group leader), then
 * always `Bun`'s own `proc.kill(signal)` on the direct child as the
 * unconditional fallback. Argv-only, no shell.
 */
export async function killProcessTree(
  proc: { kill(signal?: number | string): void; pid: number },
  signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): Promise<void> {
  if (SETSID_PREFIX.length > 0) {
    try {
      const killer = Bun.spawn(["kill", `-${signal}`, `-${proc.pid}`], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
      });
      await killer.exited;
    } catch {
      // No such process group (already dead) — `proc.kill()` below covers it.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // already exited
  }
}

async function killTree(proc: {
  kill(signal?: number | string): void;
  pid: number;
}): Promise<void> {
  await killProcessTree(proc, "SIGTERM");
}

/**
 * Generalized argv-subprocess runner shared by both live adapters.
 * Streams normalized events; guarantees a terminal `done`/`error`
 * (exactly one) on every path — a stream that ends without one gets
 * an `error` synthesis from the exit code/stderr tail. `abort()` is
 * wired by the caller through `ctl.aborted` (checked after every
 * chunk + timer) and `ctl.proc` (killed on abort).
 */
export interface ProcCtl {
  proc: { kill(signal?: number | string): void; pid: number; exited: Promise<number> } | null;
  aborted: boolean;
  timedOut: boolean;
  /**
   * Raw NDJSON lines exactly as the CLI emitted them — one push per
   * line, in stream order (M10 replay seam closure, M7 debt). The
   * adapters expose this array as `lastRawLines`; dispatch's
   * `maybeRecordTranscript` persists it via `recordRun` keyed by
   * bundle sha, so `ReplayRunner` replays real bytes. Reset at run
   * start (`runLiveProcess` clears it).
   */
  rawLines: string[];
}

export async function* runLiveProcess(
  argv: string[],
  opts: RunOpts,
  normalize: (line: RawLine) => AgentEvent[],
  ctl: ProcCtl,
): AsyncIterable<AgentEvent> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Bun's spawn overloads infer stream types from the options literal;
  // a declared `ReturnType<typeof Bun.spawn>` would be the wrong
  // (inherit-stdin) specialization. Capture the concrete pipe type
  // via a structural interface instead (same seam as rea/client.ts).
  let proc: {
    pid: number;
    kill(signal?: number | string): void;
    exited: Promise<number>;
    stdout: unknown;
    stderr: unknown;
  };
  // Transcript buffer reset BEFORE spawn: a failed spawn must never
  // attribute the previous run's raw lines to the new bundle.
  ctl.rawLines.length = 0;
  try {
    proc = Bun.spawn([...SETSID_PREFIX, ...argv], {
      cwd: opts.cwd,
      ...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    }) as unknown as typeof proc;
  } catch (cause) {
    yield {
      type: "error",
      message: `spawn failed for ${argv[0]}: ${cause instanceof Error ? cause.message : String(cause)}`,
      failureClass: "infra",
    };
    return;
  }
  ctl.proc = proc as unknown as ProcCtl["proc"];
  ctl.aborted = false;
  ctl.timedOut = false;

  const stderrChunks: string[] = [];
  const stderrDrain = (async (): Promise<void> => {
    try {
      const text = await new Response(proc.stderr as unknown as ReadableStream<Uint8Array>).text();
      stderrChunks.push(text);
    } catch {
      // stderr gone — tail stays whatever arrived
    }
  })();

  // The deadline timer stays armed until the process exits AND both
  // drains settle (see the cleanup below): a stdout EOF while the
  // process is still alive (e.g. a grandchild inherits the pipe, or
  // the CLI closes stdout but keeps running) must not lose the
  // deadline. Escalation is TERM (tree) → KILL (tree) after a grace
  // period, independent of the reader loop.
  const killerRef = {
    kill(s?: number | string): void {
      (proc as unknown as { kill(signal?: number | string): void }).kill(s);
    },
    pid: proc.pid,
  };
  let killEscalation: ReturnType<typeof setTimeout> | null = null;
  const timer = setTimeout(() => {
    ctl.timedOut = true;
    void killTree(killerRef).then(() => {
      killEscalation = setTimeout(() => {
        void killProcessTree(killerRef, "SIGKILL");
      }, 2_000);
    });
  }, timeoutMs);

  const decoder = new TextDecoder();
  let buffer = "";
  let sawTerminal = false;
  try {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      if (ctl.aborted || ctl.timedOut) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const trimmed = rawLine.trim();
        if (trimmed.length > 0) {
          let line: RawLine;
          try {
            line = { parsed: JSON.parse(trimmed) as unknown };
          } catch {
            line = { text: trimmed };
          }
          ctl.rawLines.push(trimmed);
          for (const ev of normalize(line)) {
            if (ev.type === "done" || ev.type === "error") sawTerminal = true;
            yield ev;
          }
        }
        nl = buffer.indexOf("\n");
      }
    }
    // Flush any trailing partial line.
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.length > 0) {
      let line: RawLine;
      try {
        line = { parsed: JSON.parse(tail) as unknown };
      } catch {
        line = { text: tail };
      }
      ctl.rawLines.push(tail);
      for (const ev of normalize(line)) {
        if (ev.type === "done" || ev.type === "error") sawTerminal = true;
        yield ev;
      }
    }
  } catch (cause) {
    if (!sawTerminal) {
      yield {
        type: "error",
        message: `agent stream failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        failureClass: "infra",
      };
      sawTerminal = true;
    }
  } finally {
    // NOTE: the deadline timer is deliberately NOT cleared here — the
    // read loop ending (stdout EOF / abort / timeout break) does not
    // mean the process is gone. It is cleared after the exit + drain
    // settle below.
  }

  // Bounded settle: wait for exit + the stderr drain, but never hang
  // forever on a grandchild holding the stderr pipe open (the KILL
  // escalation above targets the tree; the timer still fires during
  // this wait because it was not cleared in the finally).
  const exitedP = proc.exited.then(() => undefined);
  const settled = await Promise.race([
    Promise.all([exitedP, stderrDrain]).then(() => "settled" as const),
    new Promise<"bounded">((resolve) => setTimeout(() => resolve("bounded"), 10_000)),
  ]);
  clearTimeout(timer);
  if (killEscalation !== null) clearTimeout(killEscalation);
  void settled;
  const exitCode = await proc.exited;
  if (ctl.aborted) {
    if (!sawTerminal) {
      yield { type: "error", message: "agent run aborted", failureClass: "infra" };
    }
    return;
  }
  if (ctl.timedOut) {
    if (!sawTerminal) {
      yield {
        type: "error",
        message: `agent timed out after ${timeoutMs}ms (exit ${exitCode})`,
        failureClass: "infra",
      };
    }
    return;
  }
  if (!sawTerminal) {
    const tail = stderrChunks
      .join("")
      .trim()
      .split("\n")
      .slice(-STDERR_TAIL_LINES)
      .join("\n")
      .trim();
    if (exitCode !== 0) {
      yield {
        type: "error",
        message: `agent exited ${exitCode} without a done event${tail.length > 0 ? `: ${tail}` : ""}`,
        failureClass: "infra",
      };
    } else {
      yield {
        type: "error",
        message: `agent exited 0 without a done event${tail.length > 0 ? `: ${tail}` : ""}`,
        failureClass: "infra",
      };
    }
  }
  ctl.proc = null;
}

/** Grace between abort's SIGTERM and the SIGKILL escalation (ms). */
const ABORT_GRACE_MS = 2_000;

/**
 * Stop the in-flight process (if any) through the shared ctl. Sets
 * the aborted flag and starts an independent grace escalation
 * (TERM tree → KILL tree) that does not depend on the reader loop
 * ever noticing the flag — a reader blocked on a silent pipe still
 * gets its process KILLed.
 */
export async function abortCtl(ctl: ProcCtl): Promise<void> {
  ctl.aborted = true;
  const proc = ctl.proc;
  if (proc !== null) {
    await killTree(proc);
    setTimeout(() => {
      void killProcessTree(proc, "SIGKILL");
    }, ABORT_GRACE_MS).unref?.();
  }
}
