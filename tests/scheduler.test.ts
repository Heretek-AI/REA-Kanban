import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getCard,
  getLogicalByKey,
  insertBinary,
  insertCallEdge,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  insertSymbol,
  listCardsByProject,
} from "../src/db/queries";
import { computeBottomUpWaves } from "../src/scheduler/graph";
import {
  calleeSignaturesChangedSince,
  canStart,
  claimCard,
  countInProgress,
  demoteInconsistentReadyCards,
  LEGAL_TRANSITIONS,
  markCallersStale,
  recomputeUnblockedCards,
  seedInitialCards,
  snapshotCalleeSignatures,
  stage1Approved,
  transitionCard,
} from "../src/scheduler/state-machine";

/**
 * M4 acceptance suite (spec §7 M4): Gemini's exact 7-function Tarjan
 * fixture (`sccId`/`wave`/`isCycle`/`sccMembers`) plus per-card unlock
 * (D8), SCC unit-unlock (D9), Stage1→Stage2 gating (D9), stale cascade
 * (D13), illegal transitions, `parked→ready` infra reset, depth
 * assignment (D2), and D22 auto-resolved callees counting approved.
 * Fully offline/deterministic: temp DBs via the M2 helpers.
 */

const TS = "2026-12-09T00:00:00.000Z";

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/** One logical function with one linux instance. */
interface FnSpec {
  /** Logical id (tests use short ids; graph keys are synthetic anyway). */
  id: string;
  /** Canonical key (the Go-symbol-like name). */
  key: string;
  /** Per-binary address (linux). */
  addr: string;
  origin?: "own" | "stdlib" | "runtime" | "vendor";
  external?: boolean;
  thunk?: boolean;
  /** Prepass auto-resolve symbol (D22): own logicals with a symbol get NO prepass credit unless `prepass: true`. */
  prepass?: boolean;
}

function seedProject(reaDb: ReaDb): void {
  insertProject(reaDb, {
    id: "p1",
    name: "fixture",
    target_repo_path: join(dbDir, "target"),
    target_language: "go",
    created_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-linux",
    project_id: "p1",
    platform: "linux-amd64",
    source_path: "fixture-linux",
    sha256: "aa".repeat(32),
    imported_at: TS,
  });
}

function addFn(reaDb: ReaDb, spec: FnSpec): void {
  insertLogicalFunction(reaDb, {
    id: spec.id,
    project_id: "p1",
    canonical_key: spec.key,
    display_name: spec.key,
    origin: spec.origin ?? "own",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: spec.addr,
    ghidra_name: spec.key,
    go_symbol: spec.key,
    is_external: spec.external === true ? 1 : 0,
    is_thunk: spec.thunk === true ? 1 : 0,
  });
  addMember(reaDb, {
    project_id: "p1",
    logical_function_id: spec.id,
    binary_id: "b-linux",
    address: spec.addr,
  });
  if (spec.prepass === true) {
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: spec.id,
      kind: "function",
      canonical_name: spec.key,
      c_signature: `func ${spec.key}()`,
      confidence: 1.0,
      source: "prepass",
      updated_at: TS,
    });
  }
}

function edge(callerAddr: string, calleeAddr: string): void {
  insertCallEdge(reaDb, "b-linux", callerAddr, calleeAddr);
}

function statusOf(logicalId: string, stage: number): string {
  const row = getCard(reaDb, `${logicalId}:s${stage}`);
  if (row === null) throw new Error(`no card ${logicalId}:s${stage}`);
  return row.status;
}

function cardAt(logicalId: string, stage: number) {
  const row = getCard(reaDb, `${logicalId}:s${stage}`);
  if (row === null) throw new Error(`no card ${logicalId}:s${stage}`);
  return row;
}

let reaDb: ReaDb;
let dbDir: string;
// Full validated config (defaults: threshold 5, retryLimit 5, concurrency 4).
// `loadConfig` on the (empty) temp dir — no config file present.
let config: ReturnType<typeof loadConfig>;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "rea-kanban-m4-"));
  reaDb = openDatabase(join(dbDir, "board.db"));
  config = loadConfig(dbDir);
});

afterEach(() => {
  reaDb.close();
  if (existsSync(dbDir)) {
    rmSync(dbDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Gemini fixture (pure graph function)
// ---------------------------------------------------------------------------

describe("computeBottomUpWaves — Gemini 7-function fixture (§5.2/§5.3)", () => {
  // 7 internal + 1 external (printf 0x00409000). Edges as in the verified
  // fixture: diamond leaves, external-only caller, mutual recursion.
  const functions = [
    { address: "0x00401000" },
    { address: "0x00401010" },
    { address: "0x00401020" },
    { address: "0x00401030" },
    { address: "0x00401040" },
    { address: "0x00401050" },
    { address: "0x00401060" },
    { address: "0x00409000", isExternal: true },
  ];
  const edges = [
    { caller: "0x00401010", callee: "0x00409000" },
    { caller: "0x00401020", callee: "0x00401000" },
    { caller: "0x00401020", callee: "0x00401010" },
    { caller: "0x00401030", callee: "0x00401000" },
    { caller: "0x00401030", callee: "0x00401010" },
    { caller: "0x00401040", callee: "0x00401050" },
    { caller: "0x00401040", callee: "0x00401000" },
    { caller: "0x00401050", callee: "0x00401040" },
    { caller: "0x00401060", callee: "0x00401020" },
    { caller: "0x00401060", callee: "0x00401030" },
    { caller: "0x00401060", callee: "0x00401040" },
  ];

  test("exact sccId/wave/isCycle/sccMembers for all 7 internal functions", () => {
    const result = computeBottomUpWaves(functions, edges);
    expect(Object.keys(result).sort()).toEqual([
      "0x00401000",
      "0x00401010",
      "0x00401020",
      "0x00401030",
      "0x00401040",
      "0x00401050",
      "0x00401060",
    ]);
    expect(result["0x00401000"]).toEqual({
      sccId: 0,
      wave: 0,
      isCycle: false,
      sccMembers: ["0x00401000"],
    });
    expect(result["0x00401010"]).toEqual({
      sccId: 1,
      wave: 0,
      isCycle: false,
      sccMembers: ["0x00401010"],
    });
    expect(result["0x00401020"]).toEqual({
      sccId: 2,
      wave: 1,
      isCycle: false,
      sccMembers: ["0x00401020"],
    });
    expect(result["0x00401030"]).toEqual({
      sccId: 3,
      wave: 1,
      isCycle: false,
      sccMembers: ["0x00401030"],
    });
    expect(result["0x00401040"]).toEqual({
      sccId: 4,
      wave: 1,
      isCycle: true,
      sccMembers: ["0x00401040", "0x00401050"],
    });
    expect(result["0x00401050"]).toEqual({
      sccId: 4,
      wave: 1,
      isCycle: true,
      sccMembers: ["0x00401040", "0x00401050"],
    });
    expect(result["0x00401060"]).toEqual({
      sccId: 5,
      wave: 2,
      isCycle: false,
      sccMembers: ["0x00401060"],
    });
    // External node is absent from the result entirely.
    expect(result["0x00409000"]).toBeUndefined();
  });

  test("deterministic: identical inputs yield identical output regardless of input order", () => {
    const reversed = computeBottomUpWaves([...functions].reverse(), [...edges].reverse());
    const straight = computeBottomUpWaves(functions, edges);
    expect(reversed).toEqual(straight);
  });

  test("thunk nodes are excluded like externals (never block callers)", () => {
    const result = computeBottomUpWaves(
      [{ address: "0x401000" }, { address: "0x402000" }, { address: "0x403000", isThunk: true }],
      [
        { caller: "0x401000", callee: "0x403000" },
        { caller: "0x402000", callee: "0x401000" },
      ],
    );
    expect(Object.keys(result).sort()).toEqual(["0x401000", "0x402000"]);
    expect(result["0x401000"]?.wave).toBe(0);
    expect(result["0x402000"]?.wave).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Seeding + depth assignment
// ---------------------------------------------------------------------------

describe("seedInitialCards (D6/D8/D9/D22 + depth D2)", () => {
  test("own functions carded both stages; prepass stdlib gets zero cards; leaves ready", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x401000" });
    addFn(reaDb, {
      id: "lf-std",
      key: "fmt.Sprintf",
      addr: "0x401100",
      origin: "stdlib",
      prepass: true,
    });
    addFn(reaDb, { id: "lf-main", key: "main.main", addr: "0x401200" });
    edge("0x401200", "0x401000");
    edge("0x401200", "0x401100");

    const counts = seedInitialCards(reaDb, "p1", config);
    expect(counts).toEqual({ logicals: 2, stage1Ready: 1, stage1Blocked: 1, stage2Blocked: 2 });

    // Stdlib auto-resolved: symbol row exists, zero cards.
    expect(getCard(reaDb, "lf-std:s1")).toBeNull();
    expect(getCard(reaDb, "lf-std:s2")).toBeNull();

    // Leaf Stage 1 ready; caller blocked (unresolved own callee); Stage 2 blocked (D9).
    expect(statusOf("lf-leaf", 1)).toBe("ready");
    expect(statusOf("lf-main", 1)).toBe("blocked");
    expect(statusOf("lf-leaf", 2)).toBe("blocked");
    expect(statusOf("lf-main", 2)).toBe("blocked");

    // Tarjan metadata persisted on logical_functions.
    expect(getLogicalByKey(reaDb, "p1", "main.Leaf")?.topo_wave).toBe(0);
    expect(getLogicalByKey(reaDb, "p1", "main.main")?.topo_wave).toBe(1);
    expect(getLogicalByKey(reaDb, "p1", "fmt.Sprintf")?.topo_wave).toBe(0);
  });

  test("auto-resolved callee counts approved: own fn calling only stdlib(prepass) is ready at seed", () => {
    seedProject(reaDb);
    addFn(reaDb, {
      id: "lf-std",
      key: "fmt.Sprintf",
      addr: "0x401100",
      origin: "stdlib",
      prepass: true,
    });
    addFn(reaDb, { id: "lf-own", key: "main.UseStd", addr: "0x401000" });
    edge("0x401000", "0x401100");

    const counts = seedInitialCards(reaDb, "p1", config);
    expect(counts.stage1Ready).toBe(1);
    expect(statusOf("lf-own", 1)).toBe("ready");
  });

  test("report_depth is deep for SCC members, full otherwise", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-a", key: "main.A", addr: "0x401000" });
    addFn(reaDb, { id: "lf-b", key: "main.B", addr: "0x401100" });
    edge("0x401000", "0x401100");
    edge("0x401100", "0x401000");
    seedInitialCards(reaDb, "p1", config);

    expect(cardAt("lf-a", 1).report_depth).toBe("deep");
    expect(cardAt("lf-b", 1).report_depth).toBe("deep");
    expect(getLogicalByKey(reaDb, "p1", "main.A")?.is_cycle).toBe(1);
  });

  test("report_depth is deep for fan-in >= threshold, full otherwise", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-pop", key: "main.Popular", addr: "0x401000" });
    addFn(reaDb, { id: "lf-plain", key: "main.Plain", addr: "0x401100" });
    // 4 distinct callers of Popular (fan-in 4 < default 5) …
    for (let i = 0; i < 4; i++) {
      addFn(reaDb, { id: `lf-c${i}`, key: `main.C${i}`, addr: `0x40200${i}` });
      edge(`0x40200${i}`, "0x401000");
    }
    // … then a 5th caller lifts Popular to the threshold.
    addFn(reaDb, { id: "lf-c4", key: "main.C4", addr: "0x402004" });
    edge("0x402004", "0x401000");
    // Plain has a single caller.
    edge("0x402000", "0x401100");

    const counts = seedInitialCards(reaDb, "p1", config);
    expect(counts.logicals).toBe(7);
    expect(cardAt("lf-pop", 1).report_depth).toBe("deep");
    expect(cardAt("lf-plain", 1).report_depth).toBe("full");
    expect(cardAt("lf-pop", 2).report_depth).toBe("deep");
  });
});

// ---------------------------------------------------------------------------
// Per-card unlock (D8), SCC unit-unlock + Stage gating (D9)
// ---------------------------------------------------------------------------

describe("recomputeUnblockedCards (D8/D9)", () => {
  test("per-card unlock fires BEFORE whole-wave approval: one leaf approved → direct caller ready, peer still blocked", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf1", key: "main.Leaf1", addr: "0x401000" });
    addFn(reaDb, { id: "lf-leaf2", key: "main.Leaf2", addr: "0x401100" });
    addFn(reaDb, { id: "lf-mid", key: "main.Mid", addr: "0x401200" });
    addFn(reaDb, { id: "lf-top", key: "main.Top", addr: "0x401300" });
    edge("0x401200", "0x401000"); // Mid → Leaf1
    edge("0x401300", "0x401100"); // Top → Leaf2 (peer in wave 0)
    edge("0x401300", "0x401200"); // Top → Mid
    seedInitialCards(reaDb, "p1", config);
    expect(statusOf("lf-mid", 1)).toBe("blocked");
    expect(statusOf("lf-top", 1)).toBe("blocked");

    // Approve Leaf1's Stage 1 (legal path: ready → in_progress → in_review → approved).
    transitionCard(reaDb, "lf-leaf1:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf1:s1", "in_review");
    transitionCard(reaDb, "lf-leaf1:s1", "approved");

    const promoted = recomputeUnblockedCards(reaDb, "p1");
    // Mid unlocks immediately (per-card) and Leaf1's own Stage 2 unlocks
    // (D9: Stage 1 approved, no callees); Top stays blocked (Leaf2 pending).
    expect(promoted).toBe(2);
    expect(statusOf("lf-leaf1", 2)).toBe("ready");
    expect(statusOf("lf-mid", 1)).toBe("ready");
    expect(statusOf("lf-top", 1)).toBe("blocked");
    // Idempotent: a second recompute promotes nothing.
    expect(recomputeUnblockedCards(reaDb, "p1")).toBe(0);
  });

  test("SCC unit-unlock: cycle members ready together only after outside callees approved", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x401000" });
    addFn(reaDb, { id: "lf-a", key: "main.A", addr: "0x401100" });
    addFn(reaDb, { id: "lf-b", key: "main.B", addr: "0x401200" });
    edge("0x401100", "0x401200"); // A → B
    edge("0x401200", "0x401100"); // B → A (mutual)
    edge("0x401100", "0x401000"); // A → Leaf (outside SCC)
    seedInitialCards(reaDb, "p1", config);

    // Neither member ready before the outside callee approves.
    expect(statusOf("lf-a", 1)).toBe("blocked");
    expect(statusOf("lf-b", 1)).toBe("blocked");

    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    transitionCard(reaDb, "lf-leaf:s1", "approved");
    const promoted = recomputeUnblockedCards(reaDb, "p1");
    // Both SCC members unlock together as a unit (D9), plus Leaf's own
    // Stage 2 (Stage 1 approved, no callees) per D9.
    expect(promoted).toBe(3);
    expect(statusOf("lf-leaf", 2)).toBe("ready");
    expect(statusOf("lf-a", 1)).toBe("ready");
    expect(statusOf("lf-b", 1)).toBe("ready");
  });

  test("Stage1→Stage2 gating: Stage 2 stays blocked until own Stage 1 approved, then unlocks", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    expect(statusOf("lf-leaf", 2)).toBe("blocked");

    // Stage 2 does not unlock before Stage 1 is approved.
    expect(recomputeUnblockedCards(reaDb, "p1")).toBe(0);
    expect(statusOf("lf-leaf", 2)).toBe("blocked");

    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    transitionCard(reaDb, "lf-leaf:s1", "approved");
    expect(recomputeUnblockedCards(reaDb, "p1")).toBe(1);
    expect(statusOf("lf-leaf", 2)).toBe("ready");
  });
});

// ---------------------------------------------------------------------------
// Stale cascade (D13)
// ---------------------------------------------------------------------------

describe("markCallersStale (D13)", () => {
  test("approved caller goes stale when its callee changes; non-approved callers untouched", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x401000" });
    addFn(reaDb, { id: "lf-caller", key: "main.Caller", addr: "0x401100" });
    addFn(reaDb, { id: "lf-other", key: "main.Other", addr: "0x401200" });
    edge("0x401100", "0x401000"); // Caller → Leaf
    edge("0x401200", "0x401000"); // Other → Leaf (stays blocked: not approved)
    seedInitialCards(reaDb, "p1", config);

    // Approve Leaf, then Caller (unlock → run → approve).
    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    transitionCard(reaDb, "lf-leaf:s1", "approved");
    recomputeUnblockedCards(reaDb, "p1");
    transitionCard(reaDb, "lf-caller:s1", "in_progress");
    transitionCard(reaDb, "lf-caller:s1", "in_review");
    transitionCard(reaDb, "lf-caller:s1", "approved");
    expect(statusOf("lf-caller", 1)).toBe("approved");
    expect(statusOf("lf-other", 1)).toBe("ready");

    // Rename-triggered cascade on the callee.
    const staled = markCallersStale(reaDb, "p1", "lf-leaf");
    expect(staled).toBe(1);
    expect(statusOf("lf-caller", 1)).toBe("stale");
    expect(statusOf("lf-other", 1)).toBe("ready");
    // Idempotent.
    expect(markCallersStale(reaDb, "p1", "lf-leaf")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// State machine rules (§6.2 transitions, D10 guards)
// ---------------------------------------------------------------------------

describe("transitionCard legality (§6.2)", () => {
  test("illegal transitions throw with the exact message shape", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x401000" });
    addFn(reaDb, { id: "lf-y", key: "main.Y", addr: "0x401100" });
    edge("0x401100", "0x401000");
    seedInitialCards(reaDb, "p1", config); // Y:s1 blocked, X:s1 ready

    // blocked → approved is illegal.
    expect(() => transitionCard(reaDb, "lf-y:s1", "approved")).toThrow(
      "Illegal card transition: blocked -> approved",
    );
    // blocked → in_progress is illegal.
    expect(() => transitionCard(reaDb, "lf-y:s1", "in_progress")).toThrow(
      "Illegal card transition: blocked -> in_progress",
    );
    // approved → in_progress direct is illegal (must go via stale/ready).
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "in_review");
    transitionCard(reaDb, "lf-x:s1", "approved");
    expect(() => transitionCard(reaDb, "lf-x:s1", "in_progress")).toThrow(
      "Illegal card transition: approved -> in_progress",
    );
    // gate_failed from ready is illegal (only from in_progress).
    expect(() => transitionCard(reaDb, "lf-y:s2", "gate_failed")).toThrow(
      "Illegal card transition: blocked -> gate_failed",
    );
    // Unknown card throws (never silently creates).
    expect(() => transitionCard(reaDb, "lf-nope:s1", "ready")).toThrow(/unknown card/);
  });

  test("legal lifecycle incl. reject note and infra requeue", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);

    transitionCard(reaDb, "lf-x:s1", "in_progress");
    // infra failure with retries left → ready (auto-requeue, §6.2).
    transitionCard(reaDb, "lf-x:s1", "ready");
    expect(statusOf("lf-x", 1)).toBe("ready");

    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "in_review");
    // Reject requires a note (D14).
    expect(() => transitionCard(reaDb, "lf-x:s1", "ready")).toThrow(/reviewer note/);
    transitionCard(reaDb, "lf-x:s1", "ready", { reviewerNote: "wrong name" });
    expect(cardAt("lf-x", 1).reviewer_note).toBe("wrong name");

    transitionCard(reaDb, "lf-x:s1", "in_progress");
    // Code failure → gate_failed (never auto-retried) → manual re-run.
    transitionCard(reaDb, "lf-x:s1", "gate_failed");
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    expect(statusOf("lf-x", 1)).toBe("in_progress");
  });

  test("parked→ready clears infra_retry_count", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    reaDb.db.run("UPDATE cards SET infra_retry_count = 5 WHERE id = 'lf-x:s1'");
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "parked");
    transitionCard(reaDb, "lf-x:s1", "ready");
    const row = cardAt("lf-x", 1);
    expect(row.status).toBe("ready");
    expect(row.infra_retry_count).toBe(0);
  });

  test("LEGAL_TRANSITIONS covers the full §6.2 map (+ PR1 #20 ready→blocked)", () => {
    expect([...LEGAL_TRANSITIONS.blocked]).toEqual(["ready"]);
    // PR1 #20: the single documented addition — import-reconcile demotion.
    expect([...LEGAL_TRANSITIONS.ready].sort()).toEqual(["blocked", "in_progress"]);
    expect([...LEGAL_TRANSITIONS.in_progress].sort()).toEqual([
      "gate_failed",
      "in_review",
      "parked",
      "ready",
    ]);
    expect([...LEGAL_TRANSITIONS.gate_failed]).toEqual(["in_progress"]);
    expect([...LEGAL_TRANSITIONS.in_review].sort()).toEqual(["approved", "ready"]);
    expect([...LEGAL_TRANSITIONS.approved]).toEqual(["stale"]);
    expect([...LEGAL_TRANSITIONS.stale]).toEqual(["ready"]);
    expect([...LEGAL_TRANSITIONS.parked]).toEqual(["ready"]);
  });

  test("concurrency guard: countInProgress + canStart respect maxConcurrency", () => {
    seedProject(reaDb);
    for (let i = 0; i < 5; i++) {
      addFn(reaDb, { id: `lf-f${i}`, key: `main.F${i}`, addr: `0x40300${i}` });
    }
    seedInitialCards(reaDb, "p1", config);
    expect(countInProgress(reaDb, "p1")).toBe(0);
    expect(canStart(reaDb, "p1", 4)).toBe(true);
    for (let i = 0; i < 4; i++) transitionCard(reaDb, `lf-f${i}:s1`, "in_progress");
    expect(countInProgress(reaDb, "p1")).toBe(4);
    expect(canStart(reaDb, "p1", 4)).toBe(false);
    expect(() => canStart(reaDb, "p1", 0)).toThrow(/positive integer/);
    expect(listCardsByProject(reaDb, "p1").filter((c) => c.status === "in_progress")).toHaveLength(
      4,
    );
  });
});

// ---------------------------------------------------------------------------
// Config default (deviation check: threshold field exists with default 5)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PR1 fix W3 regressions (scheduler cluster)
// ---------------------------------------------------------------------------

describe("PR1 W3 — seed credits approved cards (#21)", () => {
  test("new caller C importing a call to approved B seeds ready (not prepass-only)", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-b", key: "main.B", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    // Approve B Stage 1.
    transitionCard(reaDb, "lf-b:s1", "in_progress");
    transitionCard(reaDb, "lf-b:s1", "in_review");
    transitionCard(reaDb, "lf-b:s1", "approved");
    // New caller C arrives calling approved B.
    addFn(reaDb, { id: "lf-c", key: "main.C", addr: "0x401100" });
    edge("0x401100", "0x401000");
    seedInitialCards(reaDb, "p1", config);
    expect(statusOf("lf-c", 1)).toBe("ready");
  });
});

describe("PR1 W3 — unresolved non-own callees get cards (#19)", () => {
  test("vendor callee without prepass symbol is carded; recovered vendor stays cardless", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-own", key: "main.Own", addr: "0x401000" });
    addFn(reaDb, {
      id: "lf-vendor-lost",
      key: "example.com/dep.Lost",
      addr: "0x402000",
      origin: "vendor",
    });
    addFn(reaDb, {
      id: "lf-vendor-ok",
      key: "example.com/dep.Ok",
      addr: "0x403000",
      origin: "vendor",
      prepass: true,
    });
    edge("0x401000", "0x402000");
    edge("0x401000", "0x403000");
    const counts = seedInitialCards(reaDb, "p1", config);
    expect(counts.logicals).toBe(2); // Own + Lost (Ok stays cardless, D22)
    expect(getCard(reaDb, "lf-vendor-ok:s1")).toBeNull();
    expect(statusOf("lf-vendor-lost", 1)).toBe("ready");
    expect(statusOf("lf-own", 1)).toBe("blocked");
    // No deadlock: approving Lost unlocks Own.
    transitionCard(reaDb, "lf-vendor-lost:s1", "in_progress");
    transitionCard(reaDb, "lf-vendor-lost:s1", "in_review");
    transitionCard(reaDb, "lf-vendor-lost:s1", "approved");
    expect(recomputeUnblockedCards(reaDb, "p1")).toBeGreaterThanOrEqual(2);
    expect(statusOf("lf-own", 1)).toBe("ready");
  });
});

describe("PR1 W3 — import reconcile demote (#20)", () => {
  test("later import adding an unapproved callee demotes ready→blocked; demote is idempotent, in_progress untouched", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-a", key: "main.A", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    expect(statusOf("lf-a", 1)).toBe("ready");
    // Later binary adds A→B (B unapproved).
    addFn(reaDb, { id: "lf-b", key: "main.B", addr: "0x402000" });
    edge("0x401000", "0x402000");
    seedInitialCards(reaDb, "p1", config);
    expect(demoteInconsistentReadyCards(reaDb, "p1")).toBe(1);
    expect(statusOf("lf-a", 1)).toBe("blocked");
    expect(demoteInconsistentReadyCards(reaDb, "p1")).toBe(0);
    // A card actually running is never demoted.
    transitionCard(reaDb, "lf-b:s1", "in_progress");
    transitionCard(reaDb, "lf-b:s1", "in_review");
    transitionCard(reaDb, "lf-b:s1", "approved");
    recomputeUnblockedCards(reaDb, "p1");
    transitionCard(reaDb, "lf-a:s1", "in_progress");
    addFn(reaDb, { id: "lf-c", key: "main.C", addr: "0x403000" });
    edge("0x401000", "0x403000");
    expect(demoteInconsistentReadyCards(reaDb, "p1")).toBe(0);
    expect(statusOf("lf-a", 1)).toBe("in_progress");
  });
});

describe("PR1 W3 — expectedFrom guard (#24)", () => {
  test("reject with expectedFrom=in_review throws when card is blocked; correct from succeeds", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x401000" });
    addFn(reaDb, { id: "lf-y", key: "main.Y", addr: "0x401100" });
    edge("0x401100", "0x401000");
    seedInitialCards(reaDb, "p1", config); // Y blocked, X ready
    expect(statusOf("lf-y", 1)).toBe("blocked");
    expect(() =>
      transitionCard(reaDb, "lf-y:s1", "ready", {
        reviewerNote: "nope",
        expectedFrom: "in_review",
      }),
    ).toThrow(/expected from in_review, card is blocked/);
    expect(statusOf("lf-y", 1)).toBe("blocked");
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "in_review");
    expect(() =>
      transitionCard(reaDb, "lf-x:s1", "ready", {
        reviewerNote: "fix it",
        expectedFrom: "in_review",
      }),
    ).not.toThrow();
    expect(statusOf("lf-x", 1)).toBe("ready");
    expect(cardAt("lf-x", 1).reviewer_note).toBe("fix it");
  });
});

describe("PR1 W3 — transactional claim (#23)", () => {
  test("claimCard respects capacity inside the transaction; typed at_capacity outcome", () => {
    seedProject(reaDb);
    for (let i = 0; i < 3; i++) {
      addFn(reaDb, { id: `lf-f${i}`, key: `main.F${i}`, addr: `0x40400${i}` });
    }
    seedInitialCards(reaDb, "p1", config);
    const first = claimCard(reaDb, "lf-f0:s1", { maxConcurrency: 2 });
    expect(first.claimed).toBe(true);
    if (first.claimed) expect(first.card.status).toBe("in_progress");
    const second = claimCard(reaDb, "lf-f1:s1", { maxConcurrency: 2 });
    expect(second.claimed).toBe(true);
    const third = claimCard(reaDb, "lf-f2:s1", { maxConcurrency: 2 });
    expect(third).toEqual({
      claimed: false,
      reason: "at_capacity",
      inProgress: 2,
      maxConcurrency: 2,
    });
    expect(statusOf("lf-f2", 1)).toBe("ready");
    expect(() => claimCard(reaDb, "lf-nope:s1", { maxConcurrency: 2 })).toThrow(/unknown card/);
    expect(() => claimCard(reaDb, "lf-f2:s1", { maxConcurrency: 0 })).toThrow(/positive integer/);
  });

  test("claimCard claims stale cards through the ready edge in one transaction", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x405000" });
    seedInitialCards(reaDb, "p1", config);
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "in_review");
    transitionCard(reaDb, "lf-x:s1", "approved");
    transitionCard(reaDb, "lf-x:s1", "stale");
    const claimed = claimCard(reaDb, "lf-x:s1", { maxConcurrency: 4 });
    expect(claimed.claimed).toBe(true);
    expect(statusOf("lf-x", 1)).toBe("in_progress");
  });
});

describe("PR1 W3 — Stage-2 start guard (#22)", () => {
  test("stage2 in_progress requires stage1 approved, via transitionCard AND claimCard; stage1Approved helper agrees", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-x", key: "main.X", addr: "0x406000" });
    seedInitialCards(reaDb, "p1", config);
    const s2 = cardAt("lf-x", 2);
    expect(stage1Approved(reaDb, s2)).toBe(false);
    // Force s2 ready (legal edge) — start must still refuse.
    transitionCard(reaDb, "lf-x:s2", "ready");
    expect(() => transitionCard(reaDb, "lf-x:s2", "in_progress")).toThrow(/stage 1 approved/);
    expect(() => claimCard(reaDb, "lf-x:s2", { maxConcurrency: 4 })).toThrow(/stage 1 approved/);
    transitionCard(reaDb, "lf-x:s1", "in_progress");
    transitionCard(reaDb, "lf-x:s1", "in_review");
    transitionCard(reaDb, "lf-x:s1", "approved");
    expect(stage1Approved(reaDb, s2)).toBe(true);
    const claimed = claimCard(reaDb, "lf-x:s2", { maxConcurrency: 4 });
    expect(claimed.claimed).toBe(true);
  });
});

describe("PR1 W3 — stale cascade is direct-edges only (#26)", () => {
  test("SCC peer that does NOT call the callee stays approved; direct caller stales", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x407000" });
    addFn(reaDb, { id: "lf-a", key: "main.A", addr: "0x407100" });
    addFn(reaDb, { id: "lf-b", key: "main.B", addr: "0x407200" });
    edge("0x407100", "0x407200"); // A→B
    edge("0x407200", "0x407100"); // B→A (SCC {A,B})
    edge("0x407100", "0x407000"); // A→Leaf (direct)
    seedInitialCards(reaDb, "p1", config);
    // Approve Leaf, then the SCC unit (unlock as unit needs Leaf approved).
    for (const stage of ["s1"] as const) void stage;
    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    transitionCard(reaDb, "lf-leaf:s1", "approved");
    recomputeUnblockedCards(reaDb, "p1");
    for (const id of ["lf-a", "lf-b"]) {
      transitionCard(reaDb, `${id}:s1`, "in_progress");
      transitionCard(reaDb, `${id}:s1`, "in_review");
      transitionCard(reaDb, `${id}:s1`, "approved");
    }
    const staled = markCallersStale(reaDb, "p1", "lf-leaf");
    expect(staled).toBe(1);
    expect(statusOf("lf-a", 1)).toBe("stale"); // calls Leaf directly
    expect(statusOf("lf-b", 1)).toBe("approved"); // peer only — untouched
  });
});

describe("PR1 W3 — callee signature snapshots (#18)", () => {
  test("snapshot captures approved callee; rename/signature change flips changedSince", () => {
    seedProject(reaDb);
    addFn(reaDb, { id: "lf-leaf", key: "main.Leaf", addr: "0x408000", prepass: true });
    addFn(reaDb, { id: "lf-caller", key: "main.Caller", addr: "0x408100" });
    edge("0x408100", "0x408000");
    seedInitialCards(reaDb, "p1", config);
    const snapshot = snapshotCalleeSignatures(reaDb, "lf-caller:s1");
    expect(snapshot).toEqual([
      {
        logicalId: "lf-leaf",
        canonicalKey: "main.Leaf",
        name: "main.Leaf",
        signature: "func main.Leaf()",
      },
    ]);
    expect(calleeSignaturesChangedSince(reaDb, snapshot)).toBe(false);
    // Callee re-signed (registry upserts the symbol row in place).
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-leaf",
      kind: "function",
      canonical_name: "main.Leaf",
      c_signature: "func main.Leaf(x int) int",
      confidence: 1.0,
      source: "prepass",
      updated_at: TS,
    });
    expect(calleeSignaturesChangedSince(reaDb, snapshot)).toBe(true);
    expect(() => snapshotCalleeSignatures(reaDb, "lf-nope:s1")).toThrow(/unknown card/);
  });
});

describe("config threshold default (D2)", () => {
  test("loadConfig defaults reportDepthFanInThreshold to 5", () => {
    const cfg = loadConfig(dbDir);
    expect(cfg.reportDepthFanInThreshold).toBe(5);
    expect(cfg.maxConcurrency).toBe(4);
  });
});
