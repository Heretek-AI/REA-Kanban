import { existsSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { killProcessTree, SETSID_PREFIX } from "../agents/shared";
import type { ReaConfig } from "../config";

/**
 * Deterministic quality gates (spec §7 M6.2/M6.3, D15/D23).
 *
 * `runQualityGate(worktreePath, config)` runs sequential **argv-array**
 * checks in the worktree — never a shell string (spec §2). Order:
 *
 * 1. **No staged `.rea-context/`** — `git diff --cached --name-only`
 *    argv; any staged path under `.rea-context/` fails (bundle must
 *    never be committed, §8.10). This is the L1 backstop for the M5
 *    `.git/info/exclude`.
 * 2. **Fleet stop-verify gate** — `stop-verify-gate.sh` with
 *    `CLAUDE_PROJECT_DIR=<worktree>` and stdin
 *    `{"stop_hook_active":false}`. The script is resolved from the
 *    **REA-Kanban repo root** (`import.meta.dir/../../.claude/hooks/…`)
 *    because a card worktree is a linked worktree of the TARGET repo
 *    and may not carry fleet hooks at `.claude/hooks/`; the resolved
 *    copy is the fleet-managed one synced into this repo (M1). When
 *    the resolved script does not exist the check is recorded as a
 *    failure with `failureClass='infra'` (missing gate infrastructure
 *    is not a code fault — but it must never silently pass either).
 * 3. **Lefthook** — when `lefthook.yml` exists in the worktree:
 *    `lefthook run pre-commit` with `LEFTHOOK_STRICT=1` (missing tools
 *    then fail instead of degrading, D15). Absent lefthook config ⇒
 *    check skipped (recorded `ok:true` with a note) — targets without
 *    lefthook rely on `gateCommands`.
 * 4. **`config.gateCommands`** — each argv array sequentially
 *    (Go targets: pinned `go vet` / `staticcheck` argv via config,
 *    D24 — tools are NEVER installed by this module; config-driven
 *    only, and `golangci-lint` is prohibited without legal review).
 *
 * The gate is **fail-fast per check but collects all check results**
 * (later checks still run so the report is complete; `passed` is the
 * AND of every check). Exit≠0 on any check ⇒ `passed:false`.
 *
 * Failure classification (D23 rule table, {@link classifyFailure}):
 * - exit/timeout/transport/container/spawn ⇒ `'infra'`
 * - schema-validation / gate rejection / oracle mismatch ⇒ `'code'`
 *
 * `GateResult.failureClass` is `'code'` when any failed check is a
 * code failure; `'infra'` when all failures are infra; `null` when
 * the gate passed. M7 dispatch consumes this for the retry decision
 * (D10: infra-only auto-retry; code → `gate_failed`). This module
 * contains NO retry logic (M7 owns it).
 */

// ---------------------------------------------------------------------------
// Failure classification (D23 rule table)
// ---------------------------------------------------------------------------

/** The two failure classes persisted to `task_attempts.failure_class`. */
export type FailureClass = "infra" | "code";

/**
 * Machine-readable failure kinds the rule table discriminates on.
 * Callers map their concrete failure onto one kind; the table below
 * is the single authority (D23).
 */
export type FailureKind =
  | "timeout"
  | "spawn_enoent"
  | "transport"
  | "container"
  | "agent_crash"
  | "exit_nonzero"
  | "schema_validation"
  | "gate_rejection"
  | "oracle_mismatch"
  | "anchor_unresolvable"
  | "name_conflict";

/**
 * The D23 rule table as data: kind → class. Kept exported and pure so
 * the unit tests pin every row and M7 reuses the same mapping.
 */
export const FAILURE_CLASS_TABLE: Readonly<Record<FailureKind, FailureClass>> = {
  // Infrastructure: the environment failed, retry may succeed (D10).
  timeout: "infra",
  spawn_enoent: "infra",
  transport: "infra",
  container: "infra",
  agent_crash: "infra",
  // A bare non-zero exit from a gate/build command is…'infra' or
  // 'code'? D23 wording: "exit/timeout/container/transport ⇒ infra"
  // for the AGENT process; for gate commands a non-zero exit is a
  // gate rejection (the code failed the gate) ⇒ 'code'. The dispatch
  // prompt narrows this to "killed agent ⇒ infra" vs "gate exit≠0 ⇒
  // code". `exit_nonzero` here is the GATE-COMMAND exit (caller
  // distinguishes agent-process exits by using `agent_crash`), so it
  // maps to 'code'. See classifyFailure docs.
  exit_nonzero: "code",
  // Code: the artifact is wrong; retrying identical work burns quota.
  schema_validation: "code",
  gate_rejection: "code",
  oracle_mismatch: "code",
  anchor_unresolvable: "code",
  name_conflict: "code",
};

/**
 * Classify one failure onto the D23 rule table (pure function).
 *
 * Inputs carry enough provenance for the table to discriminate:
 * - `kind` (preferred — explicit caller mapping), or
 * - `exitCode` + `timedOut` + `spawnError` + `checkName` for the
 *   automatic path used by {@link runQualityGate}:
 *   spawn error (ENOENT etc.) ⇒ infra; timeout ⇒ infra; a failed
 *   `stop-verify-gate` / `lefthook` / gate-command check (exit≠0) ⇒
 *   code (gate rejection); `oracle_mismatch`/`schema_validation`
 *   hints in the error text map to code; otherwise exit≠0 ⇒ code.
 *
 * Agent-process classification (M7): a killed/timed-out agent is
 * `agent_crash`/`timeout` ⇒ infra; a gate-failed agent run is
 * `gate_rejection` ⇒ code.
 */
export interface FailureInput {
  kind?: FailureKind;
  exitCode?: number | null;
  timedOut?: boolean;
  spawnError?: string | null;
  checkName?: string;
  message?: string;
}

export function classifyFailure(failure: FailureInput): FailureClass {
  if (failure.kind !== undefined) return FAILURE_CLASS_TABLE[failure.kind];
  if (
    failure.spawnError !== undefined &&
    failure.spawnError !== null &&
    failure.spawnError.length > 0
  ) {
    return "infra";
  }
  if (failure.timedOut === true) return "infra";
  const text = (failure.message ?? "").toLowerCase();
  if (
    text.includes("oracle") ||
    text.includes("schema") ||
    text.includes("zod") ||
    text.includes("anchor") ||
    text.includes("unresolvable")
  ) {
    return "code";
  }
  if (
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("enoent") ||
    text.includes("transport") ||
    text.includes("container") ||
    text.includes("econnrefused") ||
    text.includes("broken pipe")
  ) {
    return "infra";
  }
  if (failure.exitCode !== undefined && failure.exitCode !== null && failure.exitCode !== 0) {
    return "code";
  }
  // No signal at all: a failure we cannot attribute. Fail toward
  // 'code' (human triage) rather than burning infra retries on what
  // may be a real artifact defect.
  return "code";
}

// ---------------------------------------------------------------------------
// Gate runner
// ---------------------------------------------------------------------------

export interface GateCheckResult {
  name: string;
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Classification of THIS check's failure (absent when ok). */
  failureClass?: FailureClass;
  /** Diagnostic note (e.g. skipped-because-absent). */
  note?: string;
}

export interface GateResult {
  passed: boolean;
  checks: GateCheckResult[];
  failureClass: FailureClass | null;
}

export interface GateRunOptions {
  /** Per-command timeout (ms). Default 600_000 (10 min). */
  timeoutMs?: number;
  /** Override the stop-verify-gate script path (tests). */
  stopGateScript?: string;
  /** Skip the stop-verify-gate check entirely (hermetic tests only). */
  skipStopGate?: boolean;
}

const DEFAULT_GATE_TIMEOUT_MS = 600_000;

/** Fleet stop-verify-gate script resolved from THIS repo (see header). */
export function defaultStopGateScript(): string {
  return join(import.meta.dir, "..", "..", ".claude", "hooks", "stop-verify-gate.sh");
}

interface ArgvResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError: string | null;
}

/** Run one argv array to completion with timeout (argv only, no shell). */
async function runArgv(
  argv: string[],
  cwd: string,
  opts: { timeoutMs: number; env?: Record<string, string>; stdin?: string },
): Promise<ArgvResult> {
  // Structural capture, same seam as rea/client.ts (Bun's overloads
  // infer from the literal; `ReturnType` would pick inherit-stdin).
  let proc: {
    pid: number;
    kill(signal?: number | string): void;
    exited: Promise<number>;
    stdout: unknown;
    stderr: unknown;
    stdin: unknown;
  };
  try {
    proc = Bun.spawn([...SETSID_PREFIX, ...argv], {
      cwd,
      ...(opts.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
    }) as unknown as typeof proc;
  } catch (cause) {
    return {
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      spawnError: cause instanceof Error ? cause.message : String(cause),
    };
  }
  if (opts.stdin !== undefined) {
    const writer = (
      proc as unknown as { stdin: { write(s: string): number | Promise<number>; end(): void } }
    ).stdin;
    await writer.write(opts.stdin);
    writer.end();
  }
  let timedOut = false;
  let killEscalation: ReturnType<typeof setTimeout> | null = null;
  const treeRef = {
    kill(s?: number | string): void {
      (proc as unknown as { kill(signal?: number | string): void }).kill(s);
    },
    pid: proc.pid,
  };
  const timer = setTimeout(() => {
    timedOut = true;
    // Kill the whole process tree (the child runs under setsid, so
    // the group kill reaches descendants that hold the pipes open);
    // escalate to SIGKILL after a grace period. Independent of the
    // drain below — a descendant holding stdout open must not hang
    // this runner forever (bounded cleanup wait follows).
    void killProcessTree(treeRef, "SIGTERM").then(() => {
      killEscalation = setTimeout(() => {
        void killProcessTree(treeRef, "SIGKILL");
      }, 2_000);
    });
  }, opts.timeoutMs);
  try {
    const drains = Promise.all([
      new Response(proc.stdout as unknown as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as unknown as ReadableStream<Uint8Array>).text(),
    ]);
    // Bounded wait: if descendants keep the pipes open past the KILL
    // escalation, stop waiting and report what arrived (the timer
    // above guarantees the tree was TERM→KILLed).
    const [stdout, stderr] = await Promise.race([
      drains,
      new Promise<readonly [string, string]>((resolvePromise) =>
        setTimeout(() => resolvePromise(["", ""] as const), opts.timeoutMs + 15_000),
      ),
    ]);
    const exitCode = await proc.exited;
    // (#2/#7) Under setsid, a missing binary reports as setsid exit 127
    // rather than a spawn throw — surface it as a spawn error so the
    // caller classifies ENOENT as infra (same as direct spawn).
    if (SETSID_PREFIX.length > 0 && exitCode === 127 && stderr.includes("failed to execute")) {
      return {
        stdout,
        stderr,
        exitCode,
        timedOut,
        spawnError: `spawn ${argv[0]} ENOENT`,
      };
    }
    return { stdout, stderr, exitCode, timedOut, spawnError: null };
  } finally {
    clearTimeout(timer);
    if (killEscalation !== null) clearTimeout(killEscalation);
  }
}

/**
 * Under the setsid wrapper a missing binary does not throw at
 * spawn — setsid exits 127 with `failed to execute …` on stderr.
 * Map that back to a spawn error so ENOENT classifies as infra
 * exactly like a direct-spawn failure.
 */
function setsidSpawnError(argv0: string, r: ArgvResult): string | null {
  if (SETSID_PREFIX.length === 0) return null;
  if (r.exitCode === 127 && r.stderr.includes(`failed to execute ${argv0}`)) {
    return `spawn ${argv0} ENOENT`;
  }
  return null;
}

function toCheck(name: string, r: ArgvResult, kindOnFail: FailureKind): GateCheckResult {
  const spawnErr = r.spawnError ?? setsidSpawnError(name.split(":").pop() ?? name, r);
  const ok = spawnErr === null && !r.timedOut && r.exitCode === 0;
  const check: GateCheckResult = {
    name,
    ok,
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode,
  };
  if (!ok) {
    check.failureClass = classifyFailure({
      kind: kindOnFail,
      timedOut: r.timedOut,
      spawnError: spawnErr,
      exitCode: r.exitCode,
      checkName: name,
      message: spawnErr ?? r.stderr,
    });
    // classifyFailure prefers explicit kind; the automatic signals
    // (timeout/spawn) must win over the nominal kind mapping.
    if (r.timedOut) check.failureClass = "infra";
    else if (spawnErr !== null) check.failureClass = "infra";
    if (spawnErr !== null) check.note = `spawn failed: ${spawnErr}`;
  }
  return check;
}

/**
 * Run the full L1+L2 gate sequence in `worktreePath` (see module
 * header for order and failure semantics). Sequential, argv-array
 * only. Never installs tools; never shells out.
 */
export async function runQualityGate(
  worktreePathInput: string,
  config: ReaConfig,
  opts: GateRunOptions = {},
): Promise<GateResult> {
  // Absolute resolution at entry: every cwd / `git -C` /
  // CLAUDE_PROJECT_DIR use below inherits this value, so a relative
  // caller path can never silently break against a different cwd.
  const worktreePath = resolve(worktreePathInput);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  const checks: GateCheckResult[] = [];

  // (a) No staged .rea-context/ — git argv. `-z` gives NUL-delimited
  // raw pathnames (no display quoting): a non-ASCII name such as
  // `.rea-context/café.txt` is reported verbatim, so the segment
  // check below cannot be bypassed by quoting.
  {
    const r = await runArgv(
      ["git", "-C", worktreePath, "diff", "--cached", "--name-only", "-z"],
      worktreePath,
      { timeoutMs },
    );
    if (r.spawnError !== null || r.timedOut || r.exitCode !== 0) {
      const failed = toCheck("no-staged-rea-context", r, "gate_rejection");
      if (r.exitCode !== 0 && r.spawnError === null && !r.timedOut) {
        failed.note = `git diff --cached failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 500)}`;
      }
      checks.push(failed);
    } else {
      // NUL records; exact segment check per the path-containment
      // rule (rel!=="" && rel!==".." && !startsWith(".."+sep) &&
      // !isAbsolute). `.rea-context/café` must match: the first
      // segment is `.rea-context`.
      const staged = r.stdout.split("\0").filter((p) => p.length > 0 && !p.startsWith('"'));
      const offending = staged.filter((p) => {
        if (isAbsolute(p) || p === ".." || p.startsWith(`..${sep}`)) return true;
        return p === ".rea-context" || p.startsWith(".rea-context/");
      });
      if (offending.length > 0) {
        checks.push({
          name: "no-staged-rea-context",
          ok: false,
          stdout: r.stdout,
          stderr: `staged .rea-context files: ${offending.join(", ")}`,
          exitCode: r.exitCode ?? 0,
          failureClass: "code",
          note: "bundle must never be committed (D11/D16)",
        });
      } else {
        checks.push({
          name: "no-staged-rea-context",
          ok: true,
          stdout: r.stdout,
          stderr: r.stderr,
          exitCode: r.exitCode,
        });
      }
    }
  }

  // (b) Fleet stop-verify-gate (REA-Kanban-repo copy; see header).
  if (!opts.skipStopGate) {
    const script = opts.stopGateScript ?? defaultStopGateScript();
    if (!existsSync(script)) {
      checks.push({
        name: "stop-verify-gate",
        ok: false,
        stdout: "",
        stderr: `stop-verify-gate.sh not found at ${script}`,
        exitCode: null,
        failureClass: "infra",
        note: "missing gate infrastructure — never silently passes",
      });
    } else {
      const r = await runArgv(["bash", script], worktreePath, {
        timeoutMs,
        env: { CLAUDE_PROJECT_DIR: worktreePath },
        stdin: '{"stop_hook_active":false}',
      });
      checks.push(toCheck("stop-verify-gate", r, "gate_rejection"));
    }
  }

  // (c) Lefthook when the worktree carries lefthook.yml.
  if (existsSync(join(worktreePath, "lefthook.yml"))) {
    const r = await runArgv(["lefthook", "run", "pre-commit"], worktreePath, {
      timeoutMs,
      env: { LEFTHOOK_STRICT: "1" },
    });
    checks.push(toCheck("lefthook-pre-commit", r, "gate_rejection"));
  } else {
    checks.push({
      name: "lefthook-pre-commit",
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: 0,
      note: "skipped: no lefthook.yml in worktree",
    });
  }

  // (d) Configured gateCommands (argv arrays; Go: go vet/staticcheck via config).
  const gateCommands = config.gateCommands ?? [];
  for (let i = 0; i < gateCommands.length; i++) {
    const argv = gateCommands[i] as string[];
    const label = argv[0] ?? "gate";
    const r = await runArgv(argv, worktreePath, { timeoutMs });
    checks.push(toCheck(`gate-command-${i}:${label}`, r, "exit_nonzero"));
  }

  const passed = checks.every((c) => c.ok);
  let failureClass: FailureClass | null = null;
  if (!passed) {
    failureClass = checks.some((c) => !c.ok && c.failureClass === "code") ? "code" : "infra";
  }
  return { passed, checks, failureClass };
}
