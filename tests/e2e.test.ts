import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StubRunner } from "../src/agents/stub";
import type { AgentEvent, AgentRunner, RunOpts } from "../src/agents/types";
import { type ReaConfig, reaConfigSchema } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import { getCard, getLogicalByKey, insertProject } from "../src/db/queries";
import { runCard } from "../src/dispatch/runner";
import {
  createWorktree,
  mergeWorktreeBranch,
  removeWorktree,
  worktreePathFor,
} from "../src/git/worktree";
import { importProject } from "../src/rea/importer";
import type { PrepassEdge, PrepassFunction } from "../src/rea/prepass";
import type { InventoryRecord } from "../src/rea/schema";
import { transitionCard } from "../src/scheduler/state-machine";
import { approveCardProposals, proposeSymbol } from "../src/symbols/registry";

/**
 * M10 full deterministic E2E (spec §7 M10.1, D20): REAL git/SQLite/
 * gates/worktrees, StubRunner agent, NO network/keys/docker.
 *
 * Fixture strategy (documented choice): the two-binary fixture
 * goes through the REAL importer merge (`importProject` with
 * pre-pass + REA overrides — the same offline override seam the M3
 * suite proves) on synthetic Linux+Windows payloads sharing Go
 * functions. Direct DB inserts are used ONLY for the post-import
 * disassembly/strings enrichment the importer does not carry
 * (anchor leg) and for the two late scenarios (infra exhaustion,
 * code failure) whose graphs are seeded by hand leanly.
 *
 * Approve path (documented choice): direct registry+dispatcher
 * composition — `approveCardProposals` wrapped by the D14 git
 * merge/removeWorktree steps the server handler performs
 * (`mergeAndCleanupWorktree` in routes.ts is not exported; the
 * steps are 3 lines and must stay honest rather than reach into
 * the HTTP layer). The HTTP approve path is proven by
 * `tests/server.test.ts` (M9); this suite proves the loop.
 *
 * Graph shape (synthetic, hand-authored — no target source, D16):
 * - stdlib `fmt.Sprintf` (prepass, signature recovered) → auto-
 *   resolved, ZERO cards (D22).
 * - own leaves: `LeafAlpha`, `LeafBeta` (call nobody internal).
 * - own caller: `Caller` → LeafAlpha, LeafBeta, fmt.Sprintf.
 * - own SCC: `CycleA` ⇄ `CycleB` (mutual recursion) → `LeafAlpha`.
 *   SCC unit-unlock: both peers blocked until LeafAlpha approved,
 *   then both ready together (D9).
 * - late scenarios: `Flaky` (always-infra stub → parked ×5, D10)
 *   and `BadCode` (debugger; stub → gate_failed ×1, D10/D15).
 */

const TS = "2026-12-09T00:00:00.000Z";
const MAIN = "example.com/reae2e";
const KEYS = {
  leafAlpha: `${MAIN}/leaf.Alpha`,
  leafBeta: `${MAIN}/leaf.Beta`,
  caller: `${MAIN}/app.Caller`,
  cycleA: `${MAIN}/cyc.A`,
  cycleB: `${MAIN}/cyc.B`,
  sprintf: "fmt.Sprintf",
} as const;

// Linux VAs (fake but consistent across REA + prepass payloads).
const L = {
  alpha: 0x401000,
  beta: 0x4010a4,
  caller: 0x4011cc,
  cycleA: 0x401320,
  cycleB: 0x401460,
  sprintf: 0x4015a0,
} as const;
// Windows VAs = Linux + PE delta (matches the M3 win fixture shape).
const W_DELTA = 0x1400000 - 0x400000;
const hex = (n: number): string => `0x${n.toString(16)}`;

function prepassFunctions(windows: boolean): PrepassFunction[] {
  const d = windows ? W_DELTA : 0;
  const mk = (
    key: string,
    addr: number,
    origin: PrepassFunction["origin"],
    signature: string | null,
  ): PrepassFunction => ({
    goSymbol: key,
    address: addr + d,
    sizeBytes: 160,
    signature,
    signatureSource: signature === null ? null : "reflection",
    file: "fixture.go",
    origin,
  });
  return [
    mk(KEYS.leafAlpha, L.alpha, "own", null),
    mk(KEYS.leafBeta, L.beta, "own", null),
    mk(KEYS.caller, L.caller, "own", null),
    mk(KEYS.cycleA, L.cycleA, "own", null),
    mk(KEYS.cycleB, L.cycleB, "own", null),
    mk(KEYS.sprintf, L.sprintf, "stdlib", "(format string, a ...any) string"),
  ];
}

function prepassEdges(windows: boolean): PrepassEdge[] {
  const d = windows ? W_DELTA : 0;
  const edge = (
    callerAddr: number,
    calleeAddr: number,
    callerName: string,
    calleeName: string,
  ): PrepassEdge => ({
    callerAddr: callerAddr + d,
    calleeAddr: calleeAddr + d,
    callerName,
    calleeName,
  });
  return [
    edge(L.caller, L.alpha, KEYS.caller, KEYS.leafAlpha),
    edge(L.caller, L.beta, KEYS.caller, KEYS.leafBeta),
    edge(L.caller, L.sprintf, KEYS.caller, KEYS.sprintf),
    edge(L.cycleA, L.cycleB, KEYS.cycleA, KEYS.cycleB),
    edge(L.cycleB, L.cycleA, KEYS.cycleB, KEYS.cycleA),
    edge(L.cycleA, L.alpha, KEYS.cycleA, KEYS.leafAlpha),
  ];
}

function reaProcedures(windows: boolean): InventoryRecord[] {
  const d = windows ? W_DELTA : 0;
  const rows: Array<[number, string]> = [
    [L.alpha, "main.Alpha"],
    [L.beta, "main.Beta"],
    [L.caller, "main.Caller"],
    [L.cycleA, "main.A"],
    [L.cycleB, "main.B"],
    [L.sprintf, "fmt.Sprintf"],
  ];
  return rows.map(([addr, name]) => ({
    address: hex(addr + d),
    value: name,
    symbol: {
      primary: true,
      dynamic: false,
      external: false,
      type: "function",
      source: "imported",
    },
    procedure: { external: false, thunk: false, thunk_target: null },
  })) as unknown as InventoryRecord[];
}

/** Always-infra double (D10): terminal infra error every call. */
class AlwaysInfraStub implements AgentRunner {
  readonly name = "stub" as const;
  calls = 0;
  async *run(_opts: RunOpts): AsyncIterable<AgentEvent> {
    this.calls++;
    yield { type: "error", message: "container hiccup (simulated)", failureClass: "infra" };
  }
  abort(): void {
    // no in-flight process
  }
}

/** Writing double whose `debugger;` the stop-gate rejects (D15). */
class DebuggerStub implements AgentRunner {
  readonly name = "stub" as const;
  async *run(opts: RunOpts): AsyncIterable<AgentEvent> {
    yield { type: "text", text: "writing bad code…" };
    writeFileSync(join(opts.cwd, "bad.ts"), "const x = 1;\ndebugger;\n", "utf8");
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

async function runGit(argv: string[]): Promise<void> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git ${argv.slice(1).join(" ")} failed (${code}): ${err}${out}`);
}

let tmp: string;
let reaDb: ReaDb;
let config: ReaConfig;
let targetRepo: string;

function statusOf(cardId: string): string {
  return getCard(reaDb, cardId)?.status ?? "(missing)";
}

function attemptsOf(cardId: string): Array<Record<string, unknown>> {
  return reaDb.db
    .prepare("SELECT * FROM task_attempts WHERE card_id = ? ORDER BY attempt_no")
    .all(cardId) as Array<Record<string, unknown>>;
}

function cardIdFor(key: string, stage: 1 | 2): string {
  const logical = getLogicalByKey(reaDb, "p1", key);
  if (logical === null) throw new Error(`e2e fixture: no logical for ${key}`);
  return `${logical.id}:s${stage}`;
}

/**
 * Enrich every instance with disassembly + strings (anchor leg).
 * The importer stores identity/edges only; the M5 registry anchor
 * check needs non-empty disassembly per instance.
 */
function enrichInstances(): void {
  reaDb.immediateTransaction(() => {
    reaDb.db
      .prepare("UPDATE function_instances SET disassembly = ?, strings_json = ?")
      .run(
        "00401000: push rbp\n00401001: mov eax, 1\n00401003: pop rbp\n00401004: ret\n",
        '["fixture-string"]',
      );
  });
}

/** Commit staged worktree changes on the card branch (Stage-1 proof). */
async function commitWorktree(worktreePath: string, message: string): Promise<void> {
  const add = Bun.spawn(["git", "-C", worktreePath, "add", "-A"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  await new Response(add.stdout).text();
  await new Response(add.stderr).text();
  await add.exited;
  const status = Bun.spawn(["git", "-C", worktreePath, "status", "--porcelain"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const dirty = (await new Response(status.stdout).text()).trim();
  await status.exited;
  if (dirty.length === 0) return;
  await runGit(["git", "-C", worktreePath, "commit", "--quiet", "-m", message]);
}

/**
 * D14 approve composition (documented choice, see header): merge
 * the card branch into the target repo, promote via the registry
 * (atomic: in_review→approved + exports + unlock), remove the
 * worktree. Mirrors the server handler's ordering without HTTP.
 */
async function approveViaRegistry(cardId: string): Promise<void> {
  const card = getCard(reaDb, cardId);
  if (card === null) throw new Error(`e2e: unknown card ${cardId}`);
  const worktreePath = card.worktree_path ?? worktreePathFor(config.dataDir, cardId);
  // Stage-1 cards may carry no branch content (StubRunner writes a
  // proposal only); commit whatever is staged so the merge has a
  // commit to land, then merge. A no-op commit path is a no-op.
  if (card.worktree_path !== null && existsSync(worktreePath)) {
    await commitWorktree(worktreePath, `e2e: ${cardId} work`);
  }
  if (card.branch_name !== null) {
    await mergeWorktreeBranch(targetRepo, card.branch_name);
  }
  // PR1 W1 #6: e2e leaves have no approved callees, so the signature
  // obligation is indeterminate (unknown) by design — recorded override.
  approveCardProposals(reaDb, cardId, {
    now: TS,
    overrideReason: "e2e fixture: no approved callee constraints",
  });
  // The registry's exporter writes `rea/` into the target tree as
  // untracked files; a real operator commits them (the server
  // handler surfaces the same state). Commit them here so the NEXT
  // merge sees a clean main tree (mergeWorktreeBranch refuses dirty).
  if (existsSync(join(targetRepo, "rea"))) {
    const add = Bun.spawn(["git", "-C", targetRepo, "add", "rea"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    await new Response(add.stdout).text();
    await new Response(add.stderr).text();
    await add.exited;
    const st = Bun.spawn(["git", "-C", targetRepo, "status", "--porcelain"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const dirty = (await new Response(st.stdout).text()).trim();
    await st.exited;
    if (dirty.length > 0) {
      await runGit([
        "git",
        "-C",
        targetRepo,
        "commit",
        "--quiet",
        "-m",
        `e2e: rea/ exports (${cardId})`,
      ]);
    }
  }
  if (card.worktree_path !== null && existsSync(worktreePath)) {
    await removeWorktree(targetRepo, worktreePath, card.branch_name ?? "", {
      force: true,
      deleteBranch: true,
    });
  }
}

/** Run one ready card to `in_review` via the real dispatcher. */
async function runToReview(cardId: string): Promise<void> {
  const report = await runCard(reaDb, config, cardId, { runner: new StubRunner(reaDb) });
  expect(report.outcome).toBe("in_review");
  expect(report.attempts).toBe(1);
  expect(statusOf(cardId)).toBe("in_review");
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m10-e2e-"));
  reaDb = openDatabase(join(tmp, "board.db"));
  config = reaConfigSchema.parse({ dataDir: join(tmp, "data"), gateCommands: [] });

  targetRepo = join(tmp, "target");
  mkdirSync(targetRepo, { recursive: true });
  await runGit(["git", "init", "--quiet", targetRepo]);
  await runGit(["git", "-C", targetRepo, "config", "user.email", "m10@test.local"]);
  await runGit(["git", "-C", targetRepo, "config", "user.name", "M10 Test"]);
  writeFileSync(join(targetRepo, "hello.txt"), "hello\n", "utf8");
  await runGit(["git", "-C", targetRepo, "add", "hello.txt"]);
  await runGit(["git", "-C", targetRepo, "commit", "--quiet", "-m", "initial"]);

  insertProject(reaDb, {
    id: "p1",
    name: "e2e-fixture",
    target_repo_path: targetRepo,
    target_language: "go",
    created_at: TS,
  });

  const linuxPath = join(tmp, "fixture-linux.bin");
  const winPath = join(tmp, "fixture-win.bin");
  writeFileSync(linuxPath, "fixture-linux-bytes");
  writeFileSync(winPath, "fixture-win-bytes");

  await importProject(reaDb, config, "p1", [
    {
      binaryPath: linuxPath,
      platform: "linux-amd64",
      opts: {
        prepassOverride: {
          functions: prepassFunctions(false),
          edges: prepassEdges(false),
          mainModule: MAIN,
        },
        reaOverride: {
          procedures: reaProcedures(false),
          imageBase: "0x400000",
          procedureCount: 6,
          stringCount: 1,
        },
      },
    },
    {
      binaryPath: winPath,
      platform: "windows-amd64",
      opts: {
        prepassOverride: {
          functions: prepassFunctions(true),
          edges: prepassEdges(true),
          mainModule: MAIN,
        },
        reaOverride: {
          procedures: reaProcedures(true),
          imageBase: "0x140000000",
          procedureCount: 6,
          stringCount: 1,
        },
      },
    },
  ]);

  enrichInstances();
});

afterEach(() => {
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

describe("M10 E2E — import merge + D22 auto-resolve (D5/D6/D22)", () => {
  test("two-binary fixture: shared Go symbols merge; stdlib auto-resolved with ZERO cards; own leaves ready, callers blocked", () => {
    // Cross-binary merge: LeafAlpha has one logical with two members.
    const alpha = reaDb.db
      .prepare(
        "SELECT lf.id AS id, (SELECT COUNT(*) FROM logical_members lm WHERE lm.logical_function_id = lf.id) AS n FROM logical_functions lf WHERE lf.project_id = 'p1' AND lf.canonical_key = ?",
      )
      .get(KEYS.leafAlpha) as { id: string; n: number } | null;
    expect(alpha?.n).toBe(2);

    // D22: fmt.Sprintf prepass symbol (source=prepass, conf 1.0), zero cards.
    const sprintf = getLogicalByKey(reaDb, "p1", KEYS.sprintf);
    expect(sprintf?.origin).toBe("stdlib");
    const sym = reaDb.db
      .prepare("SELECT source, confidence FROM symbols WHERE logical_function_id = ?")
      .get(sprintf?.id ?? "") as { source: string; confidence: number } | null;
    expect(sym?.source).toBe("prepass");
    expect(sym?.confidence).toBe(1.0);
    const sprintfCards = reaDb.db
      .prepare("SELECT COUNT(*) AS n FROM cards WHERE logical_function_id = ?")
      .get(sprintf?.id ?? "") as { n: number };
    expect(sprintfCards.n).toBe(0);

    // Own leaves ready (both stages seeded; s2 blocked per D9).
    expect(statusOf(cardIdFor(KEYS.leafAlpha, 1))).toBe("ready");
    expect(statusOf(cardIdFor(KEYS.leafBeta, 1))).toBe("ready");
    expect(statusOf(cardIdFor(KEYS.leafAlpha, 2))).toBe("blocked");
    // Callers blocked (internal callees unapproved).
    expect(statusOf(cardIdFor(KEYS.caller, 1))).toBe("blocked");
    expect(statusOf(cardIdFor(KEYS.cycleA, 1))).toBe("blocked");
    expect(statusOf(cardIdFor(KEYS.cycleB, 1))).toBe("blocked");
    // SCC metadata persisted (D9 unit members flagged cycle).
    const meta = reaDb.db
      .prepare("SELECT is_cycle FROM logical_functions WHERE canonical_key = ?")
      .get(KEYS.cycleA) as { is_cycle: number } | null;
    expect(meta?.is_cycle).toBe(1);
  });
});

describe("M10 E2E — full loop: concurrent runs → gates → approve → exports committed → callers unlock (D8/D10/D14)", () => {
  test("leaves run concurrently in isolated worktrees; approvals unlock Caller stage-by-stage; rea/ exports land in target", async () => {
    const alphaS1 = cardIdFor(KEYS.leafAlpha, 1);
    const betaS1 = cardIdFor(KEYS.leafBeta, 1);
    const callerS1 = cardIdFor(KEYS.caller, 1);

    // Concurrent runs ≤ maxConcurrency (default 4): two leaves at once.
    const [r1, r2] = await Promise.all([
      runCard(reaDb, config, alphaS1, { runner: new StubRunner(reaDb) }),
      runCard(reaDb, config, betaS1, { runner: new StubRunner(reaDb) }),
    ]);
    expect(r1.outcome).toBe("in_review");
    expect(r2.outcome).toBe("in_review");
    // Isolated worktrees: distinct directories + branches.
    expect(r1.worktreePath).not.toBe(r2.worktreePath);
    expect(r1.branchName).not.toBe(r2.branchName);
    expect(existsSync(join(r1.worktreePath as string, ".rea-context", "task.json"))).toBe(true);
    expect(existsSync(join(r2.worktreePath as string, ".rea-context", "task.json"))).toBe(true);

    // Approve both leaves: Caller still blocked (its own card not
    // approved yet — unlock requires callee approval, which lands now).
    await approveViaRegistry(alphaS1);
    expect(statusOf(alphaS1)).toBe("approved");
    await approveViaRegistry(betaS1);
    expect(statusOf(betaS1)).toBe("approved");

    // rea/ exports committed into the temp target's working tree.
    expect(existsSync(join(targetRepo, "rea", "symbols.json"))).toBe(true);
    expect(existsSync(join(targetRepo, "rea", "rea_symbols.h"))).toBe(true);
    expect(existsSync(join(targetRepo, "rea", "import_symbols_ghidra.py"))).toBe(true);
    const exported = JSON.parse(readFileSync(join(targetRepo, "rea", "symbols.json"), "utf8")) as {
      symbols: Array<{ canonical_name: string }>;
    };
    const names = exported.symbols.map((s) => s.canonical_name);
    expect(names).toContain("leaf_Alpha");
    expect(names).toContain("leaf_Beta");

    // Callers auto-unlock (per-card D8; fmt.Sprintf counts approved via D22).
    expect(statusOf(callerS1)).toBe("ready");
    // Stage-2 of a leaf unlocks once its Stage-1 approved (D9) and its
    // own outside callees (none) are satisfied.
    expect(statusOf(cardIdFor(KEYS.leafAlpha, 2))).toBe("ready");

    // Caller runs + approves through the same real path.
    await runToReview(callerS1);
    await approveViaRegistry(callerS1);
    expect(statusOf(callerS1)).toBe("approved");
  }, 120_000);
});

describe("M10 E2E — SCC unit-unlock (D9)", () => {
  test("CycleA/CycleB stay blocked together until LeafAlpha approved, then both ready as a unit", async () => {
    const aS1 = cardIdFor(KEYS.cycleA, 1);
    const bS1 = cardIdFor(KEYS.cycleB, 1);
    expect(statusOf(aS1)).toBe("blocked");
    expect(statusOf(bS1)).toBe("blocked");

    const alphaS1 = cardIdFor(KEYS.leafAlpha, 1);
    await runToReview(alphaS1);
    // Not yet approved ⇒ unit still blocked (no partial unlock).
    expect(statusOf(aS1)).toBe("blocked");
    expect(statusOf(bS1)).toBe("blocked");

    await approveViaRegistry(alphaS1);
    expect(statusOf(aS1)).toBe("ready");
    expect(statusOf(bS1)).toBe("ready");
  }, 120_000);
});

describe("M10 E2E — collision (D23 conflict)", () => {
  test("second card proposing a claimed name → conflict obligation failed + stored conflict proposal", async () => {
    const alphaS1 = cardIdFor(KEYS.leafAlpha, 1);
    await runToReview(alphaS1);
    await approveViaRegistry(alphaS1);
    // leaf_Alpha now claimed by Alpha's logical.

    const betaS1 = cardIdFor(KEYS.leafBeta, 1);
    await runToReview(betaS1);

    // Direct registry proposal colliding on the claimed name.
    const betaLogicalId = getLogicalByKey(reaDb, "p1", KEYS.leafBeta)?.id ?? "";
    const betaInstance = reaDb.db
      .prepare(
        "SELECT b.sha256 AS sha, fi.address AS address FROM logical_members lm JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address JOIN binaries b ON b.id = lm.binary_id WHERE lm.logical_function_id = ? ORDER BY b.platform LIMIT 1",
      )
      .get(betaLogicalId) as { sha: string; address: string };
    const result = proposeSymbol(
      reaDb,
      {
        cardId: betaS1,
        kind: "function",
        proposedName: "leaf_Alpha",
        cSignature: "int leaf_Alpha(void)",
        // PR1 W1 #1: complete-report gate (summary) runs before the
        // name-conflict check this scenario asserts.
        summary: "e2e collision fixture proposal",
        evidence: {
          anchors: [
            { binary_sha256: betaInstance.sha, address: betaInstance.address, disasm_offset: 0 },
          ],
        },
      },
      { now: TS, id: "prop:e2e-collision" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("conflict");
      expect(result.failureClass).toBe("code");
    }
    const conflictRow = reaDb.db
      .prepare("SELECT status, conflict_reason FROM symbol_proposals WHERE id = ?")
      .get("prop:e2e-collision") as { status: string; conflict_reason: string } | null;
    expect(conflictRow?.status).toBe("conflict");
    expect(conflictRow?.conflict_reason).toContain("already claimed");
    const obligation = reaDb.db
      .prepare("SELECT status FROM obligations WHERE card_id = ? AND kind = 'name'")
      .get(betaS1) as { status: string } | null;
    expect(obligation?.status).toBe("failed");
  }, 120_000);
});

describe("M10 E2E — rename cascade (D13)", () => {
  test("rename of approved Wave-0 symbol (new proposal + approve, different name) ⇒ approved caller stale", async () => {
    const alphaS1 = cardIdFor(KEYS.leafAlpha, 1);
    const betaS1 = cardIdFor(KEYS.leafBeta, 1);
    const callerS1 = cardIdFor(KEYS.caller, 1);

    await runToReview(alphaS1);
    await approveViaRegistry(alphaS1);
    await runToReview(betaS1);
    await approveViaRegistry(betaS1);
    await runToReview(callerS1);
    await approveViaRegistry(callerS1);
    expect(statusOf(callerS1)).toBe("approved");

    // Rename: approved card cycles approved→stale→ready→in_progress→
    // in_review (the M5 suite's legal path), new proposal, approve.
    const alphaLogicalId = getLogicalByKey(reaDb, "p1", KEYS.leafAlpha)?.id ?? "";
    const alphaInstance = reaDb.db
      .prepare(
        "SELECT b.sha256 AS sha, fi.address AS address FROM logical_members lm JOIN function_instances fi ON fi.binary_id = lm.binary_id AND fi.address = lm.address JOIN binaries b ON b.id = lm.binary_id WHERE lm.logical_function_id = ? ORDER BY b.platform LIMIT 1",
      )
      .get(alphaLogicalId) as { sha: string; address: string };

    transitionCard(reaDb, alphaS1, "stale");
    transitionCard(reaDb, alphaS1, "ready");
    transitionCard(reaDb, alphaS1, "in_progress");
    transitionCard(reaDb, alphaS1, "in_review");
    const renamed = proposeSymbol(
      reaDb,
      {
        cardId: alphaS1,
        kind: "function",
        proposedName: "leaf_AlphaRenamed",
        cSignature: "int leaf_AlphaRenamed(void)",
        // PR1 W1 #1: complete-report gate (summary).
        summary: "e2e rename fixture proposal",
        evidence: {
          anchors: [
            { binary_sha256: alphaInstance.sha, address: alphaInstance.address, disasm_offset: 0 },
          ],
        },
      },
      { now: TS, id: "prop:e2e-rename" },
    );
    expect(renamed.ok).toBe(true);

    // PR1 W1 #6: Alpha has no approved callees → indeterminate signature.
    const summary = approveCardProposals(reaDb, alphaS1, {
      now: TS,
      overrideReason: "e2e fixture: no approved callee constraints",
    });
    expect(summary.promoted[0]?.canonicalName).toBe("leaf_AlphaRenamed");
    expect(summary.promoted[0]?.version).toBe(2);
    // Caller (approved, calls Alpha) cascaded to stale (D13).
    expect(summary.staledLogicalIds).toContain(alphaLogicalId);
    expect(statusOf(callerS1)).toBe("stale");
  }, 120_000);
});

describe("M10 E2E — anchor-failure proposal rejected as code (D23)", () => {
  test("proposeSymbol with unresolvable anchor → code unresolvable_anchor; obligation failed; nothing pending", async () => {
    const betaS1 = cardIdFor(KEYS.leafBeta, 1);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: betaS1,
        kind: "function",
        proposedName: "betaBadAnchor",
        cSignature: "int betaBadAnchor(void)",
        // PR1 W1 #1: Stage-1 proposals must carry a summary (the
        // complete-report gate runs before anchor resolution).
        summary: "e2e anchor-failure fixture proposal",
        evidence: {
          anchors: [{ binary_sha256: "ff".repeat(32), address: "0xdeadbeef", disasm_offset: 0 }],
        },
      },
      { now: TS, id: "prop:e2e-bad-anchor" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unresolvable_anchor");
      expect(result.failureClass).toBe("code");
    }
    const pending = reaDb.db
      .prepare(
        "SELECT COUNT(*) AS n FROM symbol_proposals WHERE card_id = ? AND status = 'pending'",
      )
      .get(betaS1) as { n: number };
    expect(pending.n).toBe(0);
    const obligation = reaDb.db
      .prepare("SELECT status FROM obligations WHERE card_id = ? AND kind = 'evidence_anchors'")
      .get(betaS1) as { status: string } | null;
    expect(obligation?.status).toBe("failed");
  });
});

describe("M10 E2E — infra exhaustion & code failure end-states (D10, lean reuse)", () => {
  test("always-infra card → parked after 5 attempts (all infra)", async () => {
    // Hand-seed one ready card on a fresh own logical (lean: the
    // importer graph above is for the shared loop; this scenario
    // only needs the dispatcher path).
    const flaky = getLogicalByKey(reaDb, "p1", KEYS.leafBeta);
    expect(flaky).not.toBeNull();
    const cardId = cardIdFor(KEYS.leafBeta, 1);
    // Beta s1 may be ready or approved depending on test isolation;
    // force the legal ready state for determinism.
    const current = statusOf(cardId);
    if (current === "blocked") transitionCard(reaDb, cardId, "ready");
    else if (current !== "ready") {
      // Fresh DB per test (beforeEach) ⇒ Beta s1 is ready here.
      expect(current).toBe("ready");
    }

    const infra = new AlwaysInfraStub();
    const report = await runCard(reaDb, config, cardId, { runner: infra });
    expect(report.outcome).toBe("parked");
    expect(report.attempts).toBe(5);
    expect(infra.calls).toBe(5);
    expect(statusOf(cardId)).toBe("parked");
    const rows = attemptsOf(cardId);
    expect(rows.map((r) => r.attempt_no)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.every((r) => r.failure_class === "infra")).toBe(true);
  }, 120_000);

  test("debugger; card → gate_failed after exactly 1 attempt (code, no retry)", async () => {
    const cardId = cardIdFor(KEYS.leafAlpha, 1);
    expect(statusOf(cardId)).toBe("ready");
    const report = await runCard(reaDb, config, cardId, { runner: new DebuggerStub() });
    expect(report.outcome).toBe("gate_failed");
    expect(report.attempts).toBe(1);
    expect(report.failureClass).toBe("code");
    expect(statusOf(cardId)).toBe("gate_failed");
    const rows = attemptsOf(cardId);
    expect(rows.length).toBe(1);
    expect(rows[0]?.failure_class).toBe("code");
  }, 120_000);
});

describe("M10 E2E — StubRunner proposal hygiene (D16)", () => {
  test("runCard leaves no magpie/source text in the bundle; worktree created via createWorktree helper exists", async () => {
    const alphaS1 = cardIdFor(KEYS.leafAlpha, 1);
    const report = await runCard(reaDb, config, alphaS1, { runner: new StubRunner(reaDb) });
    expect(report.outcome).toBe("in_review");
    const wt = report.worktreePath as string;
    const taskText = readFileSync(join(wt, ".rea-context", "task.json"), "utf8");
    // Synthetic fixture keys only — never the real target module.
    expect(taskText).not.toContain("yetone");
    expect(taskText).not.toContain("magpie");
    // The worktree helper the dispatcher uses created this tree.
    const again = await createWorktree(
      targetRepo,
      join(tmp, "second-wt"),
      "rea/fn-e2e-probe-s1",
      "HEAD",
    ).catch(() => null);
    expect(again).not.toBeNull();
  }, 120_000);
});
