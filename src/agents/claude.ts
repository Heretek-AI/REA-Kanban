import { abortCtl, normalizeClaudeLine, type ProcCtl, runLiveProcess } from "./shared";
import type { AgentEvent, AgentRunner, RunOpts } from "./types";

/**
 * Claude Code live adapter (spec §5.3, D18).
 *
 * argv (exactly):
 * `["claude","-p","--output-format","stream-json","--verbose",
 *   "--permission-mode","acceptEdits", prompt]`
 *
 * **Hard trap (§5.3): `--verbose` is REQUIRED with stream-json** —
 * without it claude emits nothing (or errors). Every argv built here
 * carries it; the tests pin the argv shape.
 */
export interface ClaudeRunnerOptions {
  /** Permission mode flag value (default `acceptEdits`, per dispatch). */
  permissionMode?: string;
  /** Injectable argv builder for tests (defaults to the §5.3 shape). */
  buildArgv?: (opts: RunOpts) => string[];
}

/** Build the §5.3 argv for `claude -p`. Exported for test pinning. */
export function claudeArgv(opts: RunOpts, permissionMode = "acceptEdits"): string[] {
  return [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
    opts.prompt,
  ];
}

export class ClaudeRunner implements AgentRunner {
  readonly name = "claude" as const;
  private readonly ctl: ProcCtl = { proc: null, aborted: false, timedOut: false, rawLines: [] };

  /**
   * Raw NDJSON lines from the most recent run (M10 replay seam
   * closure). Dispatch persists this via `recordRun` keyed by bundle
   * sha; `ReplayRunner` replays the identical bytes.
   */
  get lastRawLines(): string[] {
    return this.ctl.rawLines;
  }
  private readonly opts: ClaudeRunnerOptions;

  constructor(options: ClaudeRunnerOptions = {}) {
    this.opts = options;
  }

  async *run(opts: RunOpts): AsyncIterable<AgentEvent> {
    const build = this.opts.buildArgv ?? ((o: RunOpts) => claudeArgv(o, this.opts.permissionMode));
    yield* runLiveProcess(build(opts), opts, normalizeClaudeLine, this.ctl);
  }

  abort(): void {
    void abortCtl(this.ctl);
  }
}
