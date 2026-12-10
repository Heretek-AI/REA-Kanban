import { existsSync } from "node:fs";
import type { ReaConfig } from "../config";
import {
  type McpInitializeResult,
  mcpInitializeResultSchema,
  mcpToolResultSchema,
  structuredContentOf,
} from "./schema";

/**
 * Minimal stdio JSON-RPC MCP client over `docker exec` (spec §7 M3.1, D3).
 *
 * Proven against the pinned image (`ghcr.io/alexmi256/rea-agent-ghidra`
 * @sha256:085fb81c…) in Spikes C and D-a2: the server speaks line-delimited
 * JSON-RPC 2.0 on the `rea mcp` subprocess's stdio; `initialize` →
 * `notifications/initialized` → `tools/call`. Every spawn is an argv array
 * (`Bun.spawn(["docker","exec","-i",…])`) — no shell strings anywhere
 * (spec §2 hard rule). Budgets are the D-a2 escalated ones that PASSED:
 * 16G Ghidra heap, 3600s startup deadline, 3600s MCP client timeout,
 * 256 MiB response budget, checkpoint dir enabled.
 */

export type ReaEngine = "docker" | "podman";

/** Escalated budgets that passed Spike D-a2 (cold 1484s; warm ~20s). */
export const REA_DEFAULT_TIMEOUT_MS = 3_600_000; // 3600s MCP client timeout

export interface ReaClientOptions {
  /** Per-call timeout in ms (default 3600s — magpie-scale analysis). */
  timeoutMs?: number;
  /** Extra `docker exec -e KEY=value` entries appended after the defaults. */
  extraEnv?: string[];
  /** Host dir bind-mounted read-only at `/targets:z` (SELinux `:z` is
   *  required on this host — M0 Spike C finding). `docker exec` cannot add
   *  mounts, so this is used by `ensureContainer` when (re)creating. */
  targetsDir?: string;
  /** Host dir bind-mounted read-write at `/work-rw:z` (checkpoints). */
  workDir?: string;
  /**
   * In-container checkpoint directory. Default `/work-rw/rea-checkpoints`
   * (the D-a2 warm checkpoint lives there). Checkpoint mode excludes
   * analyzer overrides (D-a2 finding) — we never set
   * `REA_GHIDRA_DISABLED_ANALYZERS`.
   */
  checkpointDir?: string;
}

const DEFAULT_CHECKPOINT_DIR = "/work-rw/rea-checkpoints";
const DEFAULT_TARGETS_MOUNT = "/targets";

/**
 * The escalated env entries (all documented in REA 7.0.0; none invented).
 * Order matches the proven D-a2 driver argv.
 */
export function reaExecEnvEntries(
  extraEnv: string[] = [],
  checkpointDir = DEFAULT_CHECKPOINT_DIR,
): string[] {
  return [
    "GHIDRA_HEADLESS_MAXMEM=16G",
    "REA_GHIDRA_STARTUP_TIMEOUT_MS=3600000",
    `REA_GHIDRA_CHECKPOINT_DIR=${checkpointDir}`,
    "REA_MCP_MAX_RESPONSE_BYTES=268435456",
    ...extraEnv,
  ];
}

/** Build the `docker exec -i -e … <container> rea mcp` argv (argv only). */
export function reaMcpArgv(
  engine: ReaEngine,
  containerName: string,
  extraEnv: string[] = [],
  checkpointDir = DEFAULT_CHECKPOINT_DIR,
): string[] {
  const argv: string[] = [engine, "exec", "-i"];
  for (const entry of reaExecEnvEntries(extraEnv, checkpointDir)) {
    argv.push("-e", entry);
  }
  argv.push(containerName, "rea", "mcp");
  return argv;
}

/**
 * Build the `docker run -d …` argv for (re)creating the REA container with
 * read-only targets + read-write work mounts (both `:z` — SELinux finding
 * from Spike C). uid/gid 1000 per upstream docs (image user `rea`).
 */
export function reaRunArgv(
  engine: ReaEngine,
  image: string,
  containerName: string,
  targetsDir: string,
  workDir: string,
): string[] {
  return [
    engine,
    "run",
    "-d",
    "--name",
    containerName,
    "--user",
    "1000:1000",
    "-v",
    `${targetsDir}:${DEFAULT_TARGETS_MOUNT}:ro,z`,
    "-v",
    `${workDir}:/work-rw:z`,
    image,
    "sleep",
    "infinity",
  ];
}

/** Run an argv array to completion, capturing stdout/stderr (no shell). */
async function runArgv(
  argv: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ensure the REA container exists and is running (idempotent).
 *
 * `docker inspect` on the container name: running → no-op. Absent → create
 * with {@link reaRunArgv} (needs `targetsDir`/`workDir`). Exited → start.
 * A caller that passes mount dirs gets (re)creation; a caller that passes
 * none gets a clear error naming the missing mounts instead of a silent
 * wrong bind.
 */
export async function ensureContainer(
  config: ReaConfig,
  options: ReaClientOptions = {},
): Promise<void> {
  const engine: ReaEngine = config.reaEngine;
  const inspect = await runArgv([engine, "inspect", config.containerName], 30_000);
  if (inspect.exitCode === 0) {
    const running = inspect.stdout.includes('"Running": true');
    if (running) {
      return;
    }
    const started = await runArgv([engine, "start", config.containerName], 60_000);
    if (started.exitCode !== 0) {
      throw new Error(
        `Failed to start REA container ${config.containerName}: ${started.stderr.trim()}`,
      );
    }
    return;
  }
  const targetsDir = options.targetsDir;
  const workDir = options.workDir;
  if (targetsDir === undefined || workDir === undefined) {
    throw new Error(
      `REA container ${config.containerName} is absent and no targetsDir/workDir were supplied to create it`,
    );
  }
  if (!existsSync(targetsDir)) {
    throw new Error(`REA targets directory does not exist: ${targetsDir}`);
  }
  const created = await runArgv(
    reaRunArgv(engine, config.reaImage, config.containerName, targetsDir, workDir),
    120_000,
  );
  if (created.exitCode !== 0) {
    throw new Error(
      `Failed to create REA container ${config.containerName} from ${config.reaImage}: ${created.stderr.trim()}`,
    );
  }
}

/**
 * Stdio JSON-RPC MCP client for one `rea mcp` subprocess session.
 *
 * Framing follows the proven Python drivers (`.scratch/spike-d-rea-a2*.py`):
 * one JSON object per line on stdin/stdout, stderr drained for progress
 * logging, requests correlated by `id`. Responses may arrive out of order
 * on the pipe, so reads are buffered by id; notifications without ids are
 * skipped. A per-call timer aborts the read and kills the process group
 * on timeout (the Python driver's thread-join pattern, in Bun idioms).
 */
/** Bun stdin writer surface used here (spawned with `stdin: "pipe"`). */
interface StdinWriter {
  write(data: string): number | Promise<number>;
  flush(): Promise<void>;
  end(): void;
}

function stdinWriterOf(proc: { stdin: unknown }): StdinWriter {
  const stdin = proc.stdin as StdinWriter | null;
  if (stdin === null || stdin === undefined) {
    throw new Error("REA MCP stdin is not writable");
  }
  return stdin;
}

export class ReaMcpClient {
  // Bun's spawn overloads infer stdin from the options object; with all
  // three streams "pipe" the concrete type is captured via the cast below.
  private proc: {
    stdin: StdinWriter;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exitCode: number | null;
    kill(signal?: number): void;
    exited: Promise<number>;
  };
  private nextId = 1;
  private initialized = false;
  private readonly timeoutMs: number;
  /** Lines already read but not yet matched to a pending request id. */
  private readonly buffered = new Map<number | string, unknown>();
  private reader: AsyncIterable<Uint8Array> | null = null;
  private readBuffer = "";
  private readDone: Promise<void> | null = null;
  private closed = false;

  constructor(config: ReaConfig, options: ReaClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? REA_DEFAULT_TIMEOUT_MS;
    const argv = reaMcpArgv(
      config.reaEngine,
      config.containerName,
      options.extraEnv ?? [],
      options.checkpointDir ?? DEFAULT_CHECKPOINT_DIR,
    );
    this.proc = Bun.spawn(argv, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as ReaMcpClient["proc"];
    // Escalated-budget env travels via `docker exec -e` argv entries above;
    // the host process env stays untouched so concurrent clients differ.
    this.reader = this.proc.stdout as unknown as AsyncIterable<Uint8Array>;
    this.readDone = this.pumpReader();
  }

  /** Pump stdout lines into the id-keyed buffer until EOF. */
  private async pumpReader(): Promise<void> {
    // PR1 #12: ONE streaming decoder for the session — a fresh decoder per
    // chunk mangles multi-byte UTF-8 split across chunk boundaries.
    const decoder = new TextDecoder();
    try {
      for await (const chunk of this.reader as AsyncIterable<Uint8Array>) {
        this.readBuffer += decoder.decode(chunk, { stream: true });
        let nl = this.readBuffer.indexOf("\n");
        while (nl !== -1) {
          const line = this.readBuffer.slice(0, nl).trim();
          this.readBuffer = this.readBuffer.slice(nl + 1);
          if (line.length > 0) {
            try {
              const parsed = JSON.parse(line) as { id?: number | string };
              if (parsed.id !== undefined) {
                this.buffered.set(parsed.id, parsed);
              }
            } catch {
              // Non-JSON progress lines on stdout are ignored; stderr carries logs.
            }
          }
          nl = this.readBuffer.indexOf("\n");
        }
      }
      // Flush any partial multi-byte tail held by the streaming decoder.
      this.readBuffer += decoder.decode();
    } catch {
      // Reader torn down on close(); pending requests time out / fail.
    }
  }

  /** Send one JSON-RPC request and await its id-matched response. */
  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      throw new Error("REA MCP client is closed");
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    const stdin = stdinWriterOf(this.proc);
    await stdin.write(payload);
    await stdin.flush();

    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const hit = this.buffered.get(id);
      if (hit !== undefined) {
        // PR1 #14: a buffered reply that landed after the deadline must
        // not be returned as success — the deadline check comes first.
        if (Date.now() > deadline) {
          this.buffered.delete(id);
          await this.killGroup();
          throw new Error(`REA MCP ${method} timed out after ${this.timeoutMs}ms (id=${id})`);
        }
        this.buffered.delete(id);
        return hit;
      }
      if (Date.now() > deadline) {
        await this.killGroup();
        throw new Error(`REA MCP ${method} timed out after ${this.timeoutMs}ms (id=${id})`);
      }
      await Bun.sleep(25);
      if (this.proc.exitCode !== null) {
        throw new Error(
          `REA MCP ${method} failed: subprocess exited with code ${this.proc.exitCode} before responding`,
        );
      }
    }
  }

  private async notify(method: string): Promise<void> {
    const stdin = stdinWriterOf(this.proc);
    await stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    await stdin.flush();
  }

  /**
   * Kill the subprocess (and its container-side `rea mcp` process group).
   * PR1 #15: BOUNDED cleanup — TERM, grace period, then KILL — so a wedged
   * server can never hang the caller on `proc.exited`/stream drains.
   * (Process-GROUP creation itself is the W4/shared.ts lane; this bounds
   * only the client-side teardown.)
   */
  async killGroup(): Promise<void> {
    this.closed = true;
    try {
      stdinWriterOf(this.proc).end();
    } catch {
      // already closed
    }
    try {
      this.proc.kill(15); // SIGTERM (Bun spawn kill takes signal numbers)
    } catch {
      // already exited
    }
    const EXIT_WAIT_MS = 2_000;
    const KILL_WAIT_MS = 2_000;
    const exitedInTime = await Promise.race([
      this.proc.exited.then(
        () => true,
        () => true,
      ),
      Bun.sleep(EXIT_WAIT_MS).then(() => this.proc.exitCode !== null),
    ]);
    if (!exitedInTime && this.proc.exitCode === null) {
      try {
        this.proc.kill(9); // SIGKILL (grace elapsed)
      } catch {
        // already exited
      }
      await Promise.race([this.proc.exited.catch(() => undefined), Bun.sleep(KILL_WAIT_MS)]);
    }
    // Drain stderr so a wedged server cannot block on a full pipe — bounded.
    try {
      await Promise.race([new Response(this.proc.stderr).text(), Bun.sleep(1_000)]);
    } catch {
      // ignore
    }
    if (this.readDone !== null) {
      await Promise.race([this.readDone.catch(() => undefined), Bun.sleep(1_000)]);
    }
  }

  /** MCP `initialize` + `notifications/initialized` (Spike C handshake). */
  async initialize(): Promise<McpInitializeResult> {
    const response = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "rea-kanban", version: "0.1.0" },
    });
    const result = (response as { result?: unknown }).result;
    const parsed = mcpInitializeResultSchema.parse(result);
    await this.notify("notifications/initialized");
    this.initialized = true;
    return parsed;
  }

  /** MCP `tools/list` — the live catalog (274 tools in the pinned image). */
  async listTools(): Promise<unknown> {
    const response = await this.request("tools/list", {});
    // PR1 #13: decode the JSON-RPC error envelope exactly like callTool —
    // never resolve `undefined` on a server-side failure.
    const envelope = response as { result?: unknown; error?: { message?: string } };
    if (envelope.error !== undefined) {
      throw new Error(
        `REA MCP tools/list JSON-RPC error: ${envelope.error.message ?? JSON.stringify(envelope.error)}`,
      );
    }
    return envelope.result;
  }

  /**
   * Call one REA MCP tool; returns its `structuredContent`.
   * Throws on JSON-RPC error, `isError` tool error (verbatim text), or
   * timeout (which kills the process group — a wedged Ghidra analysis
   * must never be reused).
   */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (!this.initialized) {
      await this.initialize();
    }
    const previous = this.timeoutMs;
    // Per-call override without mutating the client default for later calls.
    const effective = timeoutMs ?? previous;
    const start = Date.now();
    const id = this.nextId;
    this.nextId += 1;
    const stdin = stdinWriterOf(this.proc);
    await stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      })}\n`,
    );
    await stdin.flush();
    const deadline = start + effective;
    for (;;) {
      const hit = this.buffered.get(id);
      if (hit !== undefined) {
        // PR1 #14: buffered-after-deadline replies are timeouts, not hits.
        if (Date.now() > deadline) {
          this.buffered.delete(id);
          await this.killGroup();
          throw new Error(`REA MCP tool ${name} timed out after ${effective}ms (id=${id})`);
        }
        this.buffered.delete(id);
        const envelope = hit as { result?: unknown; error?: { message?: string } };
        if (envelope.error !== undefined) {
          throw new Error(
            `REA MCP tool ${name} JSON-RPC error: ${envelope.error.message ?? JSON.stringify(envelope.error)}`,
          );
        }
        const parsed = mcpToolResultSchema.parse(envelope.result ?? {});
        void parsed;
        return structuredContentOf(envelope.result);
      }
      if (Date.now() > deadline) {
        await this.killGroup();
        throw new Error(`REA MCP tool ${name} timed out after ${effective}ms (id=${id})`);
      }
      await Bun.sleep(25);
      if (this.proc.exitCode !== null) {
        throw new Error(
          `REA MCP tool ${name} failed: subprocess exited with code ${this.proc.exitCode} before responding`,
        );
      }
    }
  }

  /** Graceful close: end stdin, drain, kill leftovers. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.killGroup();
  }
}
