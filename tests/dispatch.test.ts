import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StubRunner } from "../src/agents/stub";
import type { AgentEvent, AgentRunner, RunOpts } from "../src/agents/types";
import { type ReaConfig, reaConfigSchema } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getCard,
  insertBinary,
  insertCard,
  insertDiffComment,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  listPendingProposalsByCard,
} from "../src/db/queries";
import {
  createDispatcher,
  IllegalCardStartError,
  type RunReport,
  runCard,
} from "../src/dispatch/runner";
import { transitionCard } from "../src/scheduler/state-machine";

/**
 * M7 dispatch suite (spec §7 M7 acceptance, D10): StubRunner +
 * temp git target repo + temp DB, `gateCommands=[]` hermetic —
 * **no real CLIs** (D20). Scenarios pin:
 * - happy path: ready → stub → gates pass → in_review, attempt
 *   failure_class NULL, proposal pending;
 * - infra exhaustion: always-infra stub → exactly 5 attempts →
 *   parked (direct in_progress→parked), worktree/branch reused;
 * - code failure: `debugger;` staged by a writing stub → stop-gate
 *   rejects → gate_failed after EXACTLY 1 attempt, class code;
 * - manual re-run from gate_failed consumes diff_comments (body in
 *   the bundle, consumed_at stamped), gate output fed back;
 * - concurrency: maxConcurrency=1 with one in_progress card → the
 *   second run returns at_capacity untouched;
 * - illegal start: blocked card → typed error, zero attempts.
 * Infra/code separation is consumed from `GateResult`/agent events
 * (M6 verifier note), never re-derived by exit code here either.
 */

const TS = "2026-12-09T00:00:00.000Z";
const LINUX_SHA = "aa".repeat(32);
const WIN_SHA = "bb".repeat(32);

/** Always-infra double: terminal error event, failureClass infra. */
class AlwaysInfraStub implements AgentRunner {
  readonly name = "stub" as const;
  calls = 0;
  async *run(_opts: RunOpts): AsyncIterable<AgentEvent> {
    this.calls++;
    yield { type: "text", text: "trying…" };
    yield { type: "error", message: "container hiccup (simulated)", failureClass: "infra" };
  }
  abort(): void {
    // no in-flight process
  }
}

/** Writing double: stages a `debugger;` file the stop-gate rejects. */
class DebuggerStub implements AgentRunner {
  readonly name = "stub" as const;
  async *run(opts: RunOpts): AsyncIterable<AgentEvent> {
    yield { type: "text", text: "writing bad code…" };
    const path = join(opts.cwd, "bad.ts");
    writeFileSync(path, "const x = 1;\ndebugger;\n", "utf8");
    // Stage it: the stop-gate scans staged+unstaged diffs alike, but
    // staging also proves the gate's staged-file path (M6 suite).
    const proc = Bun.spawn(["git", "-C", opts.cwd, "add", "bad.ts"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    await new Response(proc.stdout).text();
    await new Response(proc.stderr).text();
    await proc.exited;
    yield { type: "done", reason: "stop" };
  }
  abort(): void {
    // no in-flight process
  }
}

async function runGit(argv: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(argv, {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${argv.slice(1).join(" ")} failed (${code}): ${err}${out}`);
}

let tmp: string;
let reaDb: ReaDb;
let config: ReaConfig;
let targetRepo: string;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m7-"));
  reaDb = openDatabase(join(tmp, "board.db"));
  // Hermetic: defaults with dataDir pinned to the temp dir; gateCommands
  // empty (loadConfig-equivalent via the schema; NEVER mutates a file).
  config = reaConfigSchema.parse({ dataDir: join(tmp, "data"), gateCommands: [] });

  // Real temp git target repo (worktrees register against it, D17).
  targetRepo = join(tmp, "target");
  mkdirSync(targetRepo, { recursive: true });
  await runGit(["git", "init", "--quiet", targetRepo]);
  await runGit(["git", "-C", targetRepo, "config", "user.email", "m7@test.local"]);
  await runGit(["git", "-C", targetRepo, "config", "user.name", "M7 Test"]);
  writeFileSync(join(targetRepo, "hello.txt"), "hello\n", "utf8");
  await runGit(["git", "-C", targetRepo, "add", "hello.txt"]);
  await runGit(["git", "-C", targetRepo, "commit", "--quiet", "-m", "initial"]);

  insertProject(reaDb, {
    id: "p1",
    name: "fixture",
    target_repo_path: targetRepo,
    target_language: "go",
    created_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-linux",
    project_id: "p1",
    platform: "linux-amd64",
    source_path: "fixture-linux",
    sha256: LINUX_SHA,
    imported_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-windows",
    project_id: "p1",
    platform: "windows-amd64",
    source_path: "fixture-windows",
    sha256: WIN_SHA,
    imported_at: TS,
  });
  insertLogicalFunction(reaDb, {
    id: "lf-1",
    project_id: "p1",
    canonical_key: "github.com/x/y.Fn",
    display_name: "Fn",
    origin: "own",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: "0x401000",
    ghidra_name: "yFn",
    go_symbol: "github.com/x/y.Fn",
    decompiled_c: "int yFn(void) { return 1; }",
    disassembly: "00401000: push rbp\n00401001: mov eax, 1\n00401003: pop rbp\n00401004: ret\n",
    strings_json: JSON.stringify(["hello-world"]),
  });
  addMember(reaDb, {
    project_id: "p1",
    logical_function_id: "lf-1",
    binary_id: "b-linux",
    address: "0x401000",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-windows",
    address: "0x140001000",
    ghidra_name: "yFn",
    go_symbol: "github.com/x/y.Fn",
    decompiled_c: "int yFn(void) { return 1; }",
    disassembly: "0000000140001000: push rbp\n",
    strings_json: "[]",
  });
  addMember(reaDb, {
    project_id: "p1",
    logical_function_id: "lf-1",
    binary_id: "b-windows",
    address: "0x140001000",
  });
});

afterEach(() => {
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

function insertReadyCard(id = "lf-1:s1", stage = 1, logicalId = "lf-1"): string {
  insertCard(reaDb, {
    id,
    project_id: "p1",
    logical_function_id: logicalId,
    stage,
    status: "ready",
    updated_at: TS,
  });
  return id;
}

function attemptsOf(cardId: string): Array<Record<string, unknown>> {
  return reaDb.db
    .prepare("SELECT * FROM task_attempts WHERE card_id = ? ORDER BY attempt_no")
    .all(cardId) as Array<Record<string, unknown>>;
}

function statusOf(cardId: string): string {
  return getCard(reaDb, cardId)?.status ?? "(missing)";
}

function worktreeOf(cardId: string): string {
  return join(config.dataDir, "worktrees", cardId);
}

describe("runCard — happy path (D10/D15)", () => {
  test("ready card → StubRunner → gates pass → in_review; proposal pending; attempt failure_class NULL", async () => {
    const cardId = insertReadyCard();
    const stub = new StubRunner(reaDb);
    const seen: string[] = [];
    const report = await runCard(reaDb, config, cardId, {
      runner: stub,
      onEvent: (ev) => {
        seen.push(ev.type);
      },
    });

    expect(report).toMatchObject({
      cardId,
      projectId: "p1",
      started: true,
      outcome: "in_review",
      attempts: 1,
      agent: "stub",
      failureClass: null,
    });
    expect(report.bundleSha256s.length).toBe(1);
    expect(report.bundleSha256s[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toContain("done");

    expect(statusOf(cardId)).toBe("in_review");
    const card = getCard(reaDb, cardId);
    expect(card?.attempt_count).toBe(1);
    expect(card?.infra_retry_count).toBe(0);
    expect(card?.worktree_path).toBe(worktreeOf(cardId));
    expect(card?.branch_name).toBe("rea/fn-github-com-x-y-fn-s1");

    const attempts = attemptsOf(cardId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]?.agent).toBe("stub");
    expect(attempts[0]?.failure_class).toBeNull();
    expect(attempts[0]?.attempt_no).toBe(1);
    expect(attempts[0]?.finished_at).not.toBeNull();
    const gate = JSON.parse(attempts[0]?.gate_json as string) as {
      passed: boolean;
      failureClass: string | null;
    };
    expect(gate.passed).toBe(true);
    expect(gate.failureClass).toBeNull();

    // StubRunner's deterministic proposal is pending (M5 registry).
    const pending = listPendingProposalsByCard(reaDb, cardId);
    expect(pending.length).toBe(1);
    expect(pending[0]?.proposed_name).toBe("y_Fn");

    // Worktree + hooks + bundle actually exist on disk.
    expect(existsSync(join(worktreeOf(cardId), ".git"))).toBe(true);
    expect(existsSync(join(worktreeOf(cardId), ".claude", "settings.local.json"))).toBe(true);
    expect(existsSync(join(worktreeOf(cardId), ".rea-context", "task.json"))).toBe(true);
  }, 60_000);
});

describe("runCard — infra-only retry exhaustion (D10)", () => {
  test("always-infra stub → parked after exactly 5 attempts, all infra, same worktree/branch reused", async () => {
    const cardId = insertReadyCard();
    const infra = new AlwaysInfraStub();
    const report: RunReport = await runCard(reaDb, config, cardId, { runner: infra });

    expect(infra.calls).toBe(5);
    expect(report.outcome).toBe("parked");
    expect(report.attempts).toBe(5);
    expect(report.failureClass).toBe("infra");
    expect(report.bundleSha256s.length).toBe(5);
    // Feedback changes each bundle after the first (log tail appended).
    expect(new Set(report.bundleSha256s).size).toBeGreaterThan(1);

    // Parked DIRECTLY from in_progress (never via gate_failed, §6.2).
    expect(statusOf(cardId)).toBe("parked");
    const card = getCard(reaDb, cardId);
    expect(card?.infra_retry_count).toBe(5);
    expect(card?.attempt_count).toBe(5);

    const attempts = attemptsOf(cardId);
    expect(attempts.map((a) => a.attempt_no)).toEqual([1, 2, 3, 4, 5]);
    for (const a of attempts) {
      expect(a.failure_class).toBe("infra");
      expect(a.agent).toBe("stub");
      // Infra agent failures record no gate JSON (synthetic JSON is
      // code-class only); the log tail carries the evidence forward.
      expect(a.gate_json).toBeNull();
      expect(String(a.log_path)).toContain("attempt-");
      expect(existsSync(String(a.log_path))).toBe(true);
    }

    // Worktree reused: one directory, one branch, same head throughout.
    expect(existsSync(join(worktreeOf(cardId), ".git"))).toBe(true);
    expect(card?.worktree_path).toBe(worktreeOf(cardId));
    expect(card?.branch_name).toBe("rea/fn-github-com-x-y-fn-s1");
    const proc = Bun.spawn(["git", "-C", worktreeOf(cardId), "rev-parse", "--abbrev-ref", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const branch = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    expect(branch).toBe("rea/fn-github-com-x-y-fn-s1");

    // Later bundles carry the prior attempt's log tail (feedback loop).
    const task = JSON.parse(
      readFileSync(join(worktreeOf(cardId), ".rea-context", "task.json"), "utf8"),
    ) as { feedback?: { agent_log_tail?: string } };
    expect(task.feedback?.agent_log_tail).toContain("container hiccup");
  }, 60_000);
});

describe("runCard — code failure, no retry (D10/D15)", () => {
  test("debugger; staged by agent → gate_failed after EXACTLY 1 attempt, failure_class code", async () => {
    const cardId = insertReadyCard();
    const report = await runCard(reaDb, config, cardId, { runner: new DebuggerStub() });

    expect(report.outcome).toBe("gate_failed");
    expect(report.attempts).toBe(1);
    expect(report.failureClass).toBe("code");

    expect(statusOf(cardId)).toBe("gate_failed");
    const card = getCard(reaDb, cardId);
    expect(card?.infra_retry_count).toBe(0);
    expect(card?.attempt_count).toBe(1);
    // last_gate_json stored for the manual re-run bundle (D10).
    expect(card?.last_gate_json).toContain("stop-verify-gate");

    const attempts = attemptsOf(cardId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]?.failure_class).toBe("code");
    const gate = JSON.parse(attempts[0]?.gate_json as string) as {
      passed: boolean;
      failureClass: string | null;
    };
    expect(gate.passed).toBe(false);
    expect(gate.failureClass).toBe("code");
  }, 60_000);
});

describe("runCard — manual re-run from gate_failed consumes feedback + comments (D10/D21)", () => {
  test("gate_failed → insert diff comment → re-run: comment consumed, gate output + comment body in bundle, then in_review", async () => {
    const cardId = insertReadyCard();
    const first = await runCard(reaDb, config, cardId, { runner: new DebuggerStub() });
    expect(first.outcome).toBe("gate_failed");

    insertDiffComment(reaDb, {
      id: "c-m7-1",
      card_id: cardId,
      attempt_no: 1,
      file_path: "bad.ts",
      line_no: 2,
      body: "remove the debugger statement please",
      created_at: TS,
    });
    const before = attemptsOf(cardId).length;
    expect(before).toBe(1);

    // Manual re-run with a clean stub. The worktree still holds the
    // staged bad.ts; the stub does not clean it, so delete it first
    // (simulating the human fixing triage state before re-running).
    rmSync(join(worktreeOf(cardId), "bad.ts"), { force: true });
    await runGit(["git", "-C", worktreeOf(cardId), "reset", "--quiet", "HEAD", "--", "bad.ts"]);

    const stub = new StubRunner(reaDb);
    const second = await runCard(reaDb, config, cardId, { runner: stub });
    expect(second.outcome).toBe("in_review");
    expect(second.attempts).toBe(1);
    expect(statusOf(cardId)).toBe("in_review");

    const attempts = attemptsOf(cardId);
    expect(attempts.length).toBe(2);
    expect(attempts.map((a) => a.attempt_no)).toEqual([1, 2]);
    expect(attempts[1]?.failure_class).toBeNull();

    // Comment consumed exactly once (assembler stamps consumed_at).
    const comment = reaDb.db
      .prepare("SELECT consumed_at FROM diff_comments WHERE id = ?")
      .get("c-m7-1") as { consumed_at: string | null };
    expect(comment.consumed_at).not.toBeNull();

    // Bundle text carries the comment body AND the prior gate output.
    const bundleText = [
      readFileSync(join(worktreeOf(cardId), ".rea-context", "task.json"), "utf8"),
      readFileSync(join(worktreeOf(cardId), ".rea-context", "PROMPT.md"), "utf8"),
    ].join("\n");
    expect(bundleText).toContain("remove the debugger statement please");
    expect(bundleText).toContain("stop-verify-gate");
  }, 60_000);
});

describe("runCard — concurrency (D10)", () => {
  test("maxConcurrency=1 with one in_progress card → second run returns at_capacity, no transition, no attempt", async () => {
    const firstId = insertReadyCard("lf-1:s1", 1);
    // Second logical+card so the cap is hit by a DIFFERENT card.
    insertLogicalFunction(reaDb, {
      id: "lf-2",
      project_id: "p1",
      canonical_key: "github.com/x/y.Gn",
      display_name: "Gn",
      origin: "own",
    });
    insertFunctionInstance(reaDb, {
      binary_id: "b-linux",
      address: "0x402000",
      ghidra_name: "yGn",
      go_symbol: "github.com/x/y.Gn",
      decompiled_c: "int yGn(void) { return 2; }",
      disassembly: "00402000: ret\n",
      strings_json: "[]",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      binary_id: "b-linux",
      address: "0x402000",
    });
    const secondId = insertReadyCard("lf-2:s1", 1, "lf-2");

    const capped = reaConfigSchema.parse({
      dataDir: config.dataDir,
      gateCommands: [],
      maxConcurrency: 1,
    });
    // Occupy the single slot.
    transitionCard(reaDb, firstId, "in_progress");
    expect(statusOf(firstId)).toBe("in_progress");

    const report = await runCard(reaDb, capped, secondId, { runner: new StubRunner(reaDb) });
    expect(report.started).toBe(false);
    expect(report.reason).toBe("at_capacity");
    expect(report.outcome).toBe("at_capacity");
    expect(report.attempts).toBe(0);
    expect(report.bundleSha256s).toEqual([]);

    // Untouched: still ready, zero attempts, no worktree created.
    expect(statusOf(secondId)).toBe("ready");
    expect(attemptsOf(secondId).length).toBe(0);
    expect(existsSync(worktreeOf(secondId))).toBe(false);
    expect(statusOf(firstId)).toBe("in_progress");
  }, 60_000);
});

describe("runCard — illegal start (§6.2 legal map)", () => {
  test("blocked card → IllegalCardStartError, no attempt rows, status unchanged", async () => {
    insertCard(reaDb, {
      id: "lf-1:s1",
      project_id: "p1",
      logical_function_id: "lf-1",
      stage: 1,
      status: "blocked",
      updated_at: TS,
    });
    let caught: unknown;
    try {
      await runCard(reaDb, config, "lf-1:s1", { runner: new StubRunner(reaDb) });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IllegalCardStartError);
    expect((caught as Error).message).toContain("blocked");
    expect(attemptsOf("lf-1:s1").length).toBe(0);
    expect(statusOf("lf-1:s1")).toBe("blocked");
    expect(existsSync(worktreeOf("lf-1:s1"))).toBe(false);
  }, 60_000);

  test("createDispatcher binds db+config; unknown card is a typed error", async () => {
    const dispatcher = createDispatcher({
      db: reaDb,
      config,
      runners: { stub: new StubRunner(reaDb) },
    });
    const cardId = insertReadyCard();
    const report = await dispatcher.runCard(cardId, { agent: "stub" });
    expect(report.outcome).toBe("in_review");

    await expect(dispatcher.runCard("lf-nope:s1")).rejects.toThrow(/unknown card/);
  }, 60_000);
});
