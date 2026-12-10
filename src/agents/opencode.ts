import { abortCtl, normalizeOpencodeLine, type ProcCtl, runLiveProcess } from "./shared";
import type { AgentEvent, AgentRunner, RunOpts } from "./types";

/**
 * OpenCode live adapter (spec §5.3, D18).
 *
 * argv (exactly): `["opencode","run","--format","json", prompt]`.
 * Optional `--attach <url>` is appended ONLY when `opts.attach` is set
 * (spec §5.3: `--attach http://127.0.0.1:4096`).
 *
 * **Hard trap (§5.3): `--command` is NEVER passed with `--format json`**
 * — it suppresses JSON output. There is no code path here that adds it.
 */
export interface OpencodeRunnerOptions {
  /** Optional `--attach <url>` appended when set (never `--command`). */
  attach?: string;
  /** Injectable argv builder for tests (defaults to the §5.3 shape). */
  buildArgv?: (opts: RunOpts) => string[];
}

/** Build the §5.3 argv for `opencode run`. Exported for test pinning. */
export function opencodeArgv(opts: RunOpts, attach?: string): string[] {
  const argv = ["opencode", "run", "--format", "json"];
  if (attach !== undefined && attach.length > 0) argv.push("--attach", attach);
  argv.push(opts.prompt);
  return argv;
}

export class OpencodeRunner implements AgentRunner {
  readonly name = "opencode" as const;
  private readonly ctl: ProcCtl = { proc: null, aborted: false, timedOut: false, rawLines: [] };

  /**
   * Raw NDJSON lines from the most recent run (M10 replay seam
   * closure). Dispatch persists this via `recordRun` keyed by bundle
   * sha; `ReplayRunner` replays the identical bytes.
   */
  get lastRawLines(): string[] {
    return this.ctl.rawLines;
  }
  private readonly opts: OpencodeRunnerOptions;

  constructor(options: OpencodeRunnerOptions = {}) {
    this.opts = options;
  }

  async *run(opts: RunOpts): AsyncIterable<AgentEvent> {
    const build = this.opts.buildArgv ?? ((o: RunOpts) => opencodeArgv(o, this.opts.attach));
    yield* runLiveProcess(build(opts), opts, normalizeOpencodeLine, this.ctl);
  }

  abort(): void {
    void abortCtl(this.ctl);
  }
}
