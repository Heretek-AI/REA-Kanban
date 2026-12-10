import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
    expect(card?.branch_name).toBe(
      `rea/fn-github-com-x-y-fn-${createHash("sha256").update("github.com/x/y.Fn").digest("hex").slice(0, 8)}-s1`,
    );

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
    expect(card?.branch_name).toBe(
      `rea/fn-github-com-x-y-fn-${createHash("sha256").update("github.com/x/y.Fn").digest("hex").slice(0, 8)}-s1`,
    );
    const proc = Bun.spawn(["git", "-C", worktreeOf(cardId), "rev-parse", "--abbrev-ref", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const branch = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    expect(branch).toBe(
      `rea/fn-github-com-x-y-fn-${createHash("sha256").update("github.com/x/y.Fn").digest("hex").slice(0, 8)}-s1`,
    );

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

// ---------------------------------------------------------------------------
// PR1 fix W2 regressions (dispatch + board MCP)
// ---------------------------------------------------------------------------

import { insertSymbol } from "../src/db/queries";
import {
  extractAgentReportJson,
  ForeignWorktreeError,
  isRegisteredWorktree,
} from "../src/dispatch/runner";
import { branchNameFor } from "../src/git/worktree";
import { callBoardTool, handleBoardMcpRequest } from "../src/mcp/server";

/** Stage-1 agent double that ONLY emits its JSON report as text (F20). */
class JsonReportStub implements AgentRunner {
  readonly name = "stub" as const;
  async *run(_opts: RunOpts): AsyncIterable<AgentEvent> {
    const report = {
      proposed_name: "y_Fn_json",
      c_signature: "int y_Fn_json(void)",
      summary: "json-only proposal",
      evidence_json: {
        anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 }],
      },
      confidence_advisory: 0.9,
    };
    yield { type: "text", text: "final report:\n```json\n" + JSON.stringify(report) + "\n```" };
    yield { type: "done", reason: "stop" };
  }
  abort(): void {
    // no in-flight process
  }
}

/** Stage-2 double: writes the contract target file (untracked) then done. */
class Stage2WriterStub implements AgentRunner {
  readonly name = "stub" as const;
  async *run(opts: RunOpts): AsyncIterable<AgentEvent> {
    const task = JSON.parse(readFileSync(join(opts.cwd, ".rea-context", "task.json"), "utf8")) as {
      output_contract: { target_file_path: string };
    };
    const target = join(opts.cwd, task.output_contract.target_file_path);
    writeFileSync(target, "package main\n\nfunc yFnStage2() {}\n", "utf8");
    yield { type: "text", text: `wrote ${task.output_contract.target_file_path}` };
    yield { type: "done", reason: "stop" };
  }
  abort(): void {
    // no in-flight process
  }
}

/** Runner whose transcript recording always throws (F10 seam). */
class ThrowingRecordStub implements AgentRunner {
  readonly name = "stub" as const;
  readonly lastRawLines: string[] = ["not-a-real-line"];
  async *run(_opts: RunOpts): AsyncIterable<AgentEvent> {
    // No proposal, no file: a clean pass through the gate if recording
    // does not abort the attempt (F10 regression shape).
    yield { type: "text", text: "ok" };
    yield { type: "done", reason: "stop" };
  }
  abort(): void {
    // no in-flight process
  }
}

describe("PR1 W2 — JSON fallback proposal (F20)", () => {
  test("extractAgentReportJson finds fenced + bare reports, null when absent", () => {
    expect(extractAgentReportJson('x ```json\n{"a":1}\n``` y')).toEqual({ a: 1 });
    expect(extractAgentReportJson('prefix {"b":2} suffix')).toEqual({ b: 2 });
    expect(extractAgentReportJson("no json here")).toBeNull();
  });

  test("json-only agent → fallback proposal pending; card in_review", async () => {
    const cardId = insertReadyCard();
    const report = await runCard(reaDb, config, cardId, {
      runner: new JsonReportStub(),
    });
    expect(report.outcome).toBe("in_review");
    const pending = listPendingProposalsByCard(reaDb, cardId);
    expect(pending.length).toBe(1);
    expect(pending[0]?.proposed_name).toBe("y_Fn_json");
  }, 60_000);
});

describe("PR1 W2 — Stage-2 artifact committed before in_review (F12)", () => {
  test("validated target file lands on the card branch; branch==card branch_name", async () => {
    // Stage-2 requires an approved Stage-1 card for the same logical.
    insertCard(reaDb, {
      id: "lf-1:s1",
      project_id: "p1",
      logical_function_id: "lf-1",
      stage: 1,
      status: "approved",
      updated_at: TS,
    });
    const cardId = insertReadyCard("lf-1:s2", 2);
    const report = await runCard(reaDb, config, cardId, {
      runner: new Stage2WriterStub(),
    });
    expect(report.outcome).toBe("in_review");
    const card = getCard(reaDb, cardId);
    const branch = card?.branch_name ?? "";
    expect(branch).toBe(branchNameFor("github.com/x/y.Fn", 2));
    // The artifact is IN the branch (cat-file), not only on disk.
    const target = (
      JSON.parse(readFileSync(join(worktreeOf(cardId), ".rea-context", "task.json"), "utf8")) as {
        output_contract: { target_file_path: string };
      }
    ).output_contract.target_file_path;
    const proc = Bun.spawn(["git", "-C", targetRepo, "cat-file", "-e", `${branch}:${target}`], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    await proc.exited;
    expect(proc.exitCode).toBe(0);
    const show = Bun.spawn(["git", "-C", targetRepo, "show", `${branch}:${target}`], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const body = await new Response(show.stdout).text();
    await show.exited;
    expect(body).toContain("yFnStage2");
  }, 60_000);
});

describe("PR1 W2 — setup failure never strands in_progress (F2)", () => {
  test("bundle-write failure → card requeued, comments stay pending, attempt infra", async () => {
    const cardId = insertReadyCard();
    insertDiffComment(reaDb, {
      id: "c-w2-setup",
      card_id: cardId,
      file_path: "x.go",
      line_no: 1,
      body: "setup failure comment",
      created_at: TS,
    });
    // Poison the bundle write: make .rea-context/task.json a directory
    // so assembleBundle's write fails AFTER folding the comment in.
    // First create the worktree by running once with an infra stub? No:
    // pre-create via the same path dispatch will use.
    const wt = worktreeOf(cardId);
    mkdirSync(join(wt, ".rea-context", "task.json"), { recursive: true });
    // .git must exist for the reuse branch? No .git → dispatch creates
    // a worktree there; creation into an existing dir fails → typed error.
    // Instead: create a real worktree, then poison task.json as a dir.
    rmSync(join(wt, ".rea-context"), { recursive: true, force: true });
    const branch = branchNameFor("github.com/x/y.Fn", 1);
    await runGit(["git", "-C", targetRepo, "worktree", "add", "-b", branch, wt, "HEAD"]);
    mkdirSync(join(wt, ".rea-context", "task.json"), { recursive: true });

    let caught: unknown;
    try {
      await runCard(reaDb, config, cardId, { runner: new StubRunner(reaDb) });
    } catch (e) {
      caught = e;
    }
    // Setup failure releases the card (never stuck in_progress); the
    // run either returns a requeued/parked report or throws typed —
    // either way the card must NOT be in_progress and the comment
    // must remain unconsumed for the retry.
    expect(statusOf(cardId)).not.toBe("in_progress");
    const comment = reaDb.db
      .prepare("SELECT consumed_at FROM diff_comments WHERE id = ?")
      .get("c-w2-setup") as { consumed_at: string | null };
    expect(comment.consumed_at).toBeNull();
    void caught;
  }, 60_000);
});

describe("PR1 W2 — foreign-worktree registration + refusal ownership (F8/F9)", () => {
  test("standalone repo at the worktree path is refused (not registered)", async () => {
    const cardId = insertReadyCard();
    const wt = worktreeOf(cardId);
    // Standalone repo sitting exactly at the card worktree path.
    mkdirSync(wt, { recursive: true });
    await runGit(["git", "init", "--quiet", wt]);
    await runGit(["git", "-C", wt, "config", "user.email", "f8@test.local"]);
    await runGit(["git", "-C", wt, "config", "user.name", "F8 Test"]);
    writeFileSync(join(wt, "foreign.txt"), "foreign\n", "utf8");
    await runGit(["git", "-C", wt, "add", "foreign.txt"]);
    await runGit(["git", "-C", wt, "commit", "--quiet", "-m", "foreign"]);

    expect(await isRegisteredWorktree(targetRepo, wt, branchNameFor("github.com/x/y.Fn", 1))).toBe(
      false,
    );

    let caught: unknown;
    try {
      await runCard(reaDb, config, cardId, { runner: new StubRunner(reaDb) });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ForeignWorktreeError);
    // F9: a second run must STILL refuse a dirty foreign tree — the
    // refusal row must not count as ownership evidence.
    let caught2: unknown;
    try {
      await runCard(reaDb, config, cardId, { runner: new StubRunner(reaDb) });
    } catch (e) {
      caught2 = e;
    }
    expect(caught2).toBeInstanceOf(ForeignWorktreeError);
    const attempts = attemptsOf(cardId);
    expect(attempts.length).toBe(2);
    for (const a of attempts) {
      expect(String(a.gate_json)).toContain("worktree-refusal");
      expect(String(a.log_path)).toStartWith("refused:");
    }
  }, 60_000);
});

describe("PR1 W2 — recordRun failure never skips gate/attempt (F10)", () => {
  test("throwing lastRawLines recording still records the attempt + transitions", async () => {
    const cardId = insertReadyCard();
    // Poison the replay dir: make replays/<sha>.ndjson unwritable by
    // pre-creating it as a directory for every plausible sha? Instead
    // point dataDir/replays at a FILE so mkdir fails.
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(join(config.dataDir, "replays"), "not a dir\n", "utf8");
    const report = await runCard(reaDb, config, cardId, {
      runner: new ThrowingRecordStub(),
    });
    // The attempt persisted and the card transitioned (not stuck).
    expect(statusOf(cardId)).not.toBe("in_progress");
    expect(attemptsOf(cardId).length).toBeGreaterThanOrEqual(1);
    void report;
  }, 60_000);
});

describe("PR1 W2 — board MCP hardening (F16/F17/F18/F19)", () => {
  function seedSymbolAndInstances(): void {
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-1",
      kind: "function",
      canonical_name: "yFn",
      c_signature: "int yFn(void)",
      summary: "seeded",
      confidence: 1,
      updated_at: TS,
    });
  }

  test("null / non-object requests → invalid-request, loop survives (F17)", () => {
    seedSymbolAndInstances();
    const n1 = handleBoardMcpRequest(reaDb, "p1", null);
    expect(n1?.error?.code).toBe(-32600);
    const n2 = handleBoardMcpRequest(reaDb, "p1", "garbage");
    expect(n2?.error?.code).toBe(-32600);
    const n3 = handleBoardMcpRequest(reaDb, "p1", { jsonrpc: "2.0", id: 7 });
    expect(n3?.error?.code).toBe(-32600);
    // And the server still answers afterwards.
    const ok = handleBoardMcpRequest(reaDb, "p1", {
      jsonrpc: "2.0",
      id: 8,
      method: "ping",
    });
    expect(ok?.result).toEqual({});
  });

  test("propose rejects cross-project cards (F16) and null evidence (F18)", () => {
    seedSymbolAndInstances();
    insertReadyCard();
    // Card in p1, server bound to p-other → rejected before any write.
    const cross = callBoardTool(reaDb, "p-other", "rea_propose_symbol", {
      cardId: "lf-1:s1",
      kind: "function",
      proposedName: "yFn",
      evidence: { anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 }] },
    });
    expect(cross.isError).toBe(true);
    expect(listPendingProposalsByCard(reaDb, "lf-1:s1").length).toBe(0);

    // evidence:null → validation error, no crash, no proposal.
    const badEv = callBoardTool(reaDb, "p1", "rea_propose_symbol", {
      cardId: "lf-1:s1",
      kind: "function",
      proposedName: "yFn",
      evidence: null,
    });
    expect(badEv.isError).toBe(true);
    expect(JSON.stringify(badEv.content)).toContain("evidence");
    expect(listPendingProposalsByCard(reaDb, "lf-1:s1").length).toBe(0);
  });

  test("ambiguous address without selector errors; unique match works (F19)", () => {
    seedSymbolAndInstances();
    // Second logical sharing the linux address 0x401000.
    insertLogicalFunction(reaDb, {
      id: "lf-amb",
      project_id: "p1",
      canonical_key: "github.com/x/y.Amb",
      display_name: "Amb",
      origin: "own",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-amb",
      binary_id: "b-linux",
      address: "0x401000",
    });
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-amb",
      kind: "function",
      canonical_name: "yAmb",
      c_signature: "int yAmb(void)",
      summary: "amb",
      confidence: 1,
      updated_at: TS,
    });
    const amb = callBoardTool(reaDb, "p1", "rea_get_symbol", { address: "0x401000" });
    expect(amb.isError).toBe(true);
    expect(JSON.stringify(amb.content)).toContain("ambiguous");
    // With a platform selector it resolves deterministically.
    const sel = callBoardTool(reaDb, "p1", "rea_get_symbol", {
      address: "0x401000",
      binary: "linux-amd64",
    });
    expect(sel.isError).not.toBe(true);
    // Windows-only address: unique match unchanged.
    const uniq = callBoardTool(reaDb, "p1", "rea_get_symbol", { address: "0x140001000" });
    expect(uniq.isError).not.toBe(true);
  });
});

describe("PR1 W2 — mcp-serve spawn (F15)", () => {
  test("stdio board server answers tools/list with rea_propose_symbol", async () => {
    // Spawn the stdio server exactly as `rea-kanban mcp-serve <project>`
    // does (src/cli.ts cmdMcpServe → runBoardMcpServer on an opened DB):
    // a driver importing ONLY the db client + mcp server modules, so
    // the spawn does not depend on unrelated CLI import chains.
    const driver = join(tmp, "mcp-driver.ts");
    writeFileSync(
      driver,
      [
        'import { openDatabase } from "' + join(process.cwd(), "src/db/client.ts") + '";',
        'import { runBoardMcpServer } from "' + join(process.cwd(), "src/mcp/server.ts") + '";',
        'const db = openDatabase(process.env.W2_MCP_DB ?? "");',
        'await runBoardMcpServer(db, process.env.W2_MCP_PROJECT ?? "p1");',
        "db.close();",
        "",
      ].join("\n"),
      "utf8",
    );
    const proc = Bun.spawn(["bun", "run", driver], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        W2_MCP_DB: join(tmp, "board.db"),
        W2_MCP_PROJECT: "p1",
      },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
    });
    proc.stdin.write(
      new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
          "\n",
      ),
    );
    proc.stdin.end();
    const [out, errText] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    expect(code).toBe(0);
    const lines = out.split("\n").filter((l) => l.trim().length > 0);
    const names: string[] = [];
    for (const line of lines) {
      const parsed = JSON.parse(line) as {
        id?: number;
        result?: { tools?: Array<{ name: string }> };
      };
      if (parsed.id === 2) {
        for (const t of parsed.result?.tools ?? []) names.push(t.name);
      }
    }
    expect(names).toContain("rea_propose_symbol");
    void errText;
  }, 60_000);
});

// PR1 CR2 follow-up (orchestrator): isRegisteredWorktree must use `-z`
// porcelain so trailing-space worktree paths register exactly (text
// mode trims them → false refusal). Real linked worktree probe.
describe("PR1 CR2 follow-up — registered worktree exact paths", () => {
  test("trailing-space worktree path registers true; wrong branch false", async () => {
    const branch = branchNameFor("github.com/x/y.SpaceFn", 1);
    const wtSpace = join(tmp, "spacewt ");
    await runGit(["git", "-C", targetRepo, "worktree", "add", "-b", branch, wtSpace, "HEAD"]);
    expect(await isRegisteredWorktree(targetRepo, wtSpace, branch)).toBe(true);
    expect(
      await isRegisteredWorktree(targetRepo, wtSpace, branchNameFor("github.com/x/y.Other", 1)),
    ).toBe(false);
  }, 30_000);
});
