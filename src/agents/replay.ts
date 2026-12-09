import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BundleTask } from "../context/assembler";
import { normalizeClaudeLine, normalizeOpencodeLine } from "./shared";
import type { AgentEvent, AgentRunner, RunOpts } from "./types";

/**
 * Transcript recording + replay (spec §7 M6.4, D11/D23).
 *
 * Every live run's **raw** NDJSON lines are persisted keyed by bundle
 * `sha256`: `<dataDir>/replays/<sha>.ndjson` — one raw line per line,
 * byte-identical to what the CLI emitted (this is what lets the M10
 * golden suite replay "real shapes, zero model calls").
 *
 * `ReplayRunner.run` re-reads the recording for the bundle in
 * `<cwd>/.rea-context/task.json` (`bundle_sha256`), re-normalizes it
 * through the SAME per-CLI normalizers the live adapters use, and
 * streams the identical `AgentEvent` sequence. Which normalizer to
 * use is sniffed from the first non-empty line (`type`/`part.type`
 * present → opencode if it has `part`, claude otherwise) — recordings
 * are per-bundle and per-CLI in practice, and sniffing keeps replay
 * usable for both without a sidecar manifest.
 *
 * Missing recording ⇒ terminal `error('infra', …)` event. Replay
 * **never** falls through to a live CLI — a missing recording is a
 * test-infrastructure failure, and silently going live would burn
 * quota and break determinism (D23).
 *
 * `recordRun` is the write half: M7 dispatch calls it with the raw
 * lines captured during a live run. It is idempotent — re-recording
 * the same content is a no-op rewrite; recording twice never appends
 * duplicates (the file is rewritten wholesale).
 */

/** Path of the recording for a bundle sha under `dataDir`. */
export function replayPathFor(dataDir: string, bundleSha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(bundleSha256)) {
    throw new Error(`replayPathFor: bundle sha must be 64-hex, got: ${bundleSha256}`);
  }
  return join(dataDir, "replays", `${bundleSha256}.ndjson`);
}

/**
 * Persist raw NDJSON lines for `bundleSha256` under `dataDir`
 * (`<dataDir>/replays/<sha>.ndjson`). Returns the path written.
 * Lines are stored verbatim (trailing newline guaranteed).
 */
export function recordRun(dataDir: string, bundleSha256: string, rawLines: string[]): string {
  const path = replayPathFor(dataDir, bundleSha256);
  mkdirSync(join(dataDir, "replays"), { recursive: true });
  const body = rawLines.length > 0 ? `${rawLines.join("\n").replace(/\n+$/, "")}\n` : "";
  writeFileSync(path, body, "utf8");
  return path;
}

/** Sniff which CLI produced a recording from its first non-empty line. */
function sniffCli(lines: string[]): "opencode" | "claude" {
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj === "object" && obj !== null && "part" in obj) return "opencode";
      return "claude";
    } catch {
      return "claude";
    }
  }
  return "claude";
}

export interface ReplayRunnerOptions {
  /** Data dir holding `replays/<sha>.ndjson` (same root as `recordRun`). */
  dataDir: string;
}

export class ReplayRunner implements AgentRunner {
  readonly name = "replay" as const;
  private readonly dataDir: string;
  private aborted = false;

  constructor(opts: ReplayRunnerOptions) {
    this.dataDir = opts.dataDir;
  }

  async *run(runOpts: RunOpts): AsyncIterable<AgentEvent> {
    this.aborted = false;
    const taskPath = join(runOpts.cwd, ".rea-context", "task.json");
    if (!existsSync(taskPath)) {
      yield {
        type: "error",
        message: `ReplayRunner: no bundle at ${taskPath} (assembleBundle must run first)`,
        failureClass: "infra",
      };
      return;
    }
    let task: BundleTask;
    try {
      task = JSON.parse(readFileSync(taskPath, "utf8")) as BundleTask;
    } catch (cause) {
      yield {
        type: "error",
        message: `ReplayRunner: task.json is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        failureClass: "code",
      };
      return;
    }
    const sha = task.bundle_sha256;
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) {
      yield {
        type: "error",
        message: "ReplayRunner: bundle_sha256 missing or malformed in task.json",
        failureClass: "code",
      };
      return;
    }
    const path = replayPathFor(this.dataDir, sha);
    if (!existsSync(path)) {
      yield {
        type: "error",
        message: `ReplayRunner: no recording for bundle ${sha} at ${path} (never falls through to a live CLI)`,
        failureClass: "infra",
      };
      return;
    }
    const rawLines = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const normalize =
      sniffCli(rawLines) === "opencode" ? normalizeOpencodeLine : normalizeClaudeLine;
    for (const raw of rawLines) {
      if (this.aborted) {
        yield { type: "error", message: "replay aborted", failureClass: "infra" };
        return;
      }
      let line: { parsed: unknown } | { text: string };
      try {
        line = { parsed: JSON.parse(raw) as unknown };
      } catch {
        line = { text: raw.trim() };
      }
      yield* normalize(line);
    }
  }

  abort(): void {
    this.aborted = true;
  }
}
