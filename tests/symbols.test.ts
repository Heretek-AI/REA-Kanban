import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { assembleBundle } from "../src/context/assembler";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getObligationsByCard,
  getSymbolByName,
  insertBinary,
  insertCallEdge,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  insertSymbol,
} from "../src/db/queries";
import { callBoardTool, handleBoardMcpRequest } from "../src/mcp/server";
import { seedInitialCards, transitionCard } from "../src/scheduler/state-machine";
import {
  exportArtifacts,
  listExportedSymbols,
  renderGhidraImportScript,
  renderSymbolsHeader,
  renderSymbolsJson,
} from "../src/symbols/exporter";
import {
  approveCardProposals,
  computeConfidence,
  extractParamTypes,
  GUESS_SOURCE_FACTOR,
  NameConflictError,
  proposeSymbol,
  rejectCardProposals,
  resolveAnchor,
  sourceFactorForAnchors,
} from "../src/symbols/registry";

/**
 * M5 symbol-registry suite (spec §7 M5.3–M5.5 acceptance):
 * conflict rejection, anchor failure → code, computed confidence
 * (partial anchors < agent claim), approval promotion + version
 * bump, stale cascade on rename, obligation seeding + blocking,
 * double-export SHA-256 identical ×3 files, depth contract present
 * in bundle per report_depth, plus the board MCP thin wrappers.
 */

const TS = "2026-12-09T00:00:00.000Z";
const LINUX_SHA = "aa".repeat(32);
const WIN_SHA = "bb".repeat(32);

interface FnSeed {
  id: string;
  key: string;
  addr: string;
  winAddr?: string;
  decompiled?: string;
  disasm?: string;
  strings?: string[];
  prepassSymbol?: string;
}

let tmp: string;
let reaDb: ReaDb;
let config: ReturnType<typeof loadConfig>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m5sym-"));
  reaDb = openDatabase(join(tmp, "board.db"));
  config = loadConfig(tmp);
  const targetRepo = join(tmp, "target");
  mkdirSync(targetRepo, { recursive: true });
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
});

afterEach(() => {
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

function addFn(spec: FnSeed): void {
  insertLogicalFunction(reaDb, {
    id: spec.id,
    project_id: "p1",
    canonical_key: spec.key,
    display_name: spec.key,
    origin: "own",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: spec.addr,
    ghidra_name: spec.key,
    go_symbol: spec.key,
    decompiled_c: spec.decompiled ?? `int f_${spec.id}(void) { return 0; }`,
    disassembly: spec.disasm ?? "entry: ret\n",
    strings_json: JSON.stringify(spec.strings ?? []),
  });
  addMember(reaDb, {
    project_id: "p1",
    logical_function_id: spec.id,
    binary_id: "b-linux",
    address: spec.addr,
  });
  if (spec.winAddr !== undefined) {
    insertFunctionInstance(reaDb, {
      binary_id: "b-windows",
      address: spec.winAddr,
      ghidra_name: spec.key,
      go_symbol: spec.key,
      decompiled_c: spec.decompiled ?? "",
      disassembly: "entry: ret\n",
      strings_json: "[]",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: spec.id,
      binary_id: "b-windows",
      address: spec.winAddr,
    });
  }
  if (spec.prepassSymbol !== undefined) {
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: spec.id,
      kind: "function",
      canonical_name: spec.prepassSymbol,
      c_signature: `void ${spec.prepassSymbol}(void)`,
      confidence: 1.0,
      source: "prepass",
      updated_at: TS,
    });
  }
}

function anchorsFor(addr: string) {
  return {
    anchors: [{ binary_sha256: LINUX_SHA, address: addr, disasm_offset: 0 }],
  };
}

/**
 * Stage-1 report floor (PR1 W1 #1): every Stage-1 proposal must carry
 * a summary + c_signature (the assembler contract); the legacy
 * fixtures below propose name-only payloads. Helper supplies the
 * minimal honest fields so old scenarios keep asserting their own
 * behavior (anchor/name/unification) rather than the new gate.
 */
function stage1Fields(name: string): { cSignature: string; summary: string } {
  return { cSignature: `int ${name}(void)`, summary: `fixture proposal for ${name}` };
}

// ---------------------------------------------------------------------------
// proposeSymbol: validation
// ---------------------------------------------------------------------------

describe("proposeSymbol — name validation + conflicts (D23)", () => {
  test("invalid C identifier → invalid_name code failure", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    const counts = seedInitialCards(reaDb, "p1", config);
    expect(counts.logicals).toBe(1);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "not-valid",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_name");
      expect(result.failureClass).toBe("code");
    }
  });

  test("name claimed by a different logical → conflict stored with reason", () => {
    addFn({ id: "lf-1", key: "pkg.A", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.B", addr: "0x402000" });
    seedInitialCards(reaDb, "p1", config);
    const approved = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "helperA",
        ...stage1Fields("helperA"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-a" },
    );
    expect(approved.ok).toBe(true);
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });

    const conflicted = proposeSymbol(
      reaDb,
      {
        cardId: "lf-2:s1",
        kind: "function",
        proposedName: "helperA",
        ...stage1Fields("helperA"),
        evidence: anchorsFor("0x402000"),
      },
      { now: TS, id: "p-b" },
    );
    expect(conflicted.ok).toBe(false);
    if (!conflicted.ok) {
      expect(conflicted.code).toBe("conflict");
      expect(conflicted.conflictingLogicalId).toBe("lf-1");
    }
    const row = reaDb.db
      .prepare("SELECT status, conflict_reason FROM symbol_proposals WHERE id = ?")
      .get("p-b") as { status: string; conflict_reason: string | null } | null;
    expect(row?.status).toBe("conflict");
    expect(row?.conflict_reason).toContain("helperA");
  });
});

// ---------------------------------------------------------------------------
// proposeSymbol: anchors + computed confidence
// ---------------------------------------------------------------------------

describe("proposeSymbol — anchor resolution + computed confidence (D23)", () => {
  test("unresolvable anchor (unknown binary) → rejected as code, nothing pending", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: {
          anchors: [{ binary_sha256: "cc".repeat(32), address: "0x401000", disasm_offset: 0 }],
        },
      },
      { now: TS, id: "p-bad" },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unresolvable_anchor");
      expect(result.failureClass).toBe("code");
    }
    const row = reaDb.db
      .prepare("SELECT COUNT(*) AS n FROM symbol_proposals WHERE id = ?")
      .get("p-bad") as { n: number };
    expect(row.n).toBe(0);
    // obligations seeded with evidence_anchors failed (does not aggregate to pass)
    const obligations = getObligationsByCard(reaDb, "lf-1:s1");
    expect(obligations.find((o) => o.kind === "evidence_anchors")?.status).toBe("failed");
  });

  test("offset beyond disassembly → unresolvable", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", disasm: "ret\n" });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 9999 }],
        },
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unresolvable_anchor");
  });

  test("string_xref absent from strings_json → unresolvable; present → resolves", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", strings: ["known-string"] });
    seedInitialCards(reaDb, "p1", config);
    const bad = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", string_xref: "missing" }],
        },
      },
      { now: TS },
    );
    expect(bad.ok).toBe(false);
    const good = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", string_xref: "known-string" }],
        },
      },
      { now: TS },
    );
    expect(good.ok).toBe(true);
  });

  test("rtype_va present in dump text resolves", () => {
    addFn({
      id: "lf-1",
      key: "pkg.Fn",
      addr: "0x401000",
      strings: ["rtype at 0x1234"],
    });
    seedInitialCards(reaDb, "p1", config);
    expect(
      resolveAnchor(reaDb, "p1", {
        binary_sha256: LINUX_SHA,
        address: "0x401000",
        rtype_va: 0x1234,
      }),
    ).toBe(true);
    expect(
      resolveAnchor(reaDb, "p1", {
        binary_sha256: LINUX_SHA,
        address: "0x401000",
        rtype_va: 0x9999,
      }),
    ).toBe(false);
  });

  test("computed confidence: partial anchors score below the agent claim", () => {
    expect(computeConfidence(1, 1.0)).toBe(1);
    expect(computeConfidence(0.5, 1.0)).toBe(0.5);
    expect(computeConfidence(1, 0.9)).toBeCloseTo(0.9);
    expect(computeConfidence(2, 2)).toBe(1);

    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    // Agent claims 0.99; anchors are offset-only ("guess" kind, PR1 W1
    // #7 ladder) → computed = coverage(1.0)×guess-factor(0.5)=0.5, and
    // the STORED confidence is the computed one, never the advisory.
    // (Pre-W1 this asserted 1.0 — the very bug finding #7 flags.)
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        confidenceAdvisory: 0.99,
        evidence: {
          anchors: [
            { binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 },
            { binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 1 },
          ],
        },
      },
      { now: TS, id: "p-conf" },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.computedConfidence).toBe(0.5);
    const row = reaDb.db
      .prepare("SELECT confidence FROM symbol_proposals WHERE id = ?")
      .get("p-conf") as { confidence: number } | null;
    expect(row?.confidence).toBe(0.5);
  });

  test("partial coverage arithmetic is exposed via computeConfidence (anchorCoverage × factor)", () => {
    // The registry rejects any unresolvable anchor outright (fail-closed),
    // so partial coverage manifests as the product below it via the
    // reflection factor — pinned here as the D23 calibration contract.
    expect(computeConfidence(0.5, 0.9)).toBeCloseTo(0.45);
    expect(computeConfidence(0, 1.0)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Signature unification + obligations
// ---------------------------------------------------------------------------

describe("signature unification + obligations (D23)", () => {
  test("contradiction with approved callee types fails the signature obligation and blocks approval", () => {
    addFn({ id: "lf-1", key: "pkg.Caller", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.Callee", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x401000", "0x402000");
    // Callee already approved with a known signature.
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      kind: "function",
      canonical_name: "calleeFn",
      c_signature: "int calleeFn(int x)",
      confidence: 1.0,
      source: "agent",
      updated_at: TS,
    });
    seedInitialCards(reaDb, "p1", config);

    // Propose for lf-2 (self-referential: unify against its own approved
    // record) with a contradicting param type.
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-2:s1",
        kind: "function",
        proposedName: "calleeFn",
        cSignature: "long calleeFn(long x)",
        summary: "fixture self-contradiction proposal",
        evidence: anchorsFor("0x402000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(true);
    const obligations = getObligationsByCard(reaDb, "lf-2:s1");
    const sig = obligations.find((o) => o.kind === "signature");
    expect(sig?.status).toBe("failed");
    expect(sig?.detail_json).toContain("param 0");
    // Approval blocked until override recorded.
    expect(() => approveCardProposals(reaDb, "lf-2:s1", { now: TS })).toThrowError(/obligations/);
    const summary = approveCardProposals(reaDb, "lf-2:s1", {
      now: TS,
      overrideReason: "human reviewed",
    });
    expect(summary.promoted.length).toBe(1);
  });

  test("obligations seeded on first proposal (name/signature/evidence_anchors)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        cSignature: "void fnName(void)",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    const kinds = getObligationsByCard(reaDb, "lf-1:s1")
      .map((o) => o.kind)
      .sort();
    expect(kinds).toEqual(["evidence_anchors", "name", "signature"]);
  });
});

// ---------------------------------------------------------------------------
// Approval: promotion, version bump, stale cascade
// ---------------------------------------------------------------------------

describe("approveCardProposals — promotion + stale cascade (D13/D14/D23)", () => {
  test("promotion inserts symbol at version 1; re-approval after rename bumps to 2 and stales callers", () => {
    addFn({ id: "lf-leaf", key: "pkg.Leaf", addr: "0x401000" });
    addFn({ id: "lf-mid", key: "pkg.Mid", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x402000", "0x401000");
    seedInitialCards(reaDb, "p1", config);

    // Leaf approved first — via the legal in_review path so the atomic
    // flip marks the card `approved` (recomputeUnblockedCards keys off
    // card status; a raw registry promote would leave the mid blocked).
    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-leaf:s1",
        kind: "function",
        proposedName: "leafFn",
        ...stage1Fields("leafFn"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-leaf-1" },
    );
    const s1 = approveCardProposals(reaDb, "lf-leaf:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    expect(s1.promoted[0]?.version).toBe(1);
    expect(getSymbolByName(reaDb, "p1", "function", "leafFn")?.version).toBe(1);

    // Mid's card unlocks (leaf approved) → run → approve.
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-mid:s1",
        kind: "function",
        proposedName: "midFn",
        ...stage1Fields("midFn"),
        evidence: anchorsFor("0x402000"),
      },
      { now: TS, id: "p-mid-1" },
    );
    // Mid must be `approved` for the rename cascade to have a victim.
    // Its card is `blocked` until the leaf approval unlocks it — the
    // leaf promote above ran recomputeUnblockedCards, so it is `ready`
    // now (D8). Drive the legal in_review path for the mid approval.
    transitionCard(reaDb, "lf-mid:s1", "in_progress");
    transitionCard(reaDb, "lf-mid:s1", "in_review");
    approveCardProposals(reaDb, "lf-mid:s1", { now: TS });

    // Rename the leaf: new name, new proposal, approve via in_review.
    // The leaf card is `approved` now; a renamed symbol re-approves via
    // the legal stale→ready→in_progress→in_review cycle (D13).
    transitionCard(reaDb, "lf-leaf:s1", "stale");
    transitionCard(reaDb, "lf-leaf:s1", "ready");
    transitionCard(reaDb, "lf-leaf:s1", "in_progress");
    transitionCard(reaDb, "lf-leaf:s1", "in_review");
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-leaf:s1",
        kind: "function",
        proposedName: "leafFnRenamed",
        ...stage1Fields("leafFnRenamed"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-leaf-2" },
    );
    const s2 = approveCardProposals(reaDb, "lf-leaf:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    expect(s2.promoted[0]?.version).toBe(2);
    expect(s2.staledLogicalIds).toContain("lf-leaf");
    expect(getSymbolByName(reaDb, "p1", "function", "leafFnRenamed")?.canonical_name).toBe(
      "leafFnRenamed",
    );
  });

  test("approve from in_review flips the card to approved atomically", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    transitionCard(reaDb, "lf-1:s1", "in_progress");
    transitionCard(reaDb, "lf-1:s1", "in_review");
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    const card = reaDb.db.prepare("SELECT status FROM cards WHERE id = ?").get("lf-1:s1") as {
      status: string;
    } | null;
    expect(card?.status).toBe("approved");
  });
});

// ---------------------------------------------------------------------------
// Exporter determinism (D12)
// ---------------------------------------------------------------------------

describe("exportArtifacts — byte-determinism ×3 files (D12)", () => {
  test("double export yields identical SHA-256 for symbols.json, rea_symbols.h, import_symbols_ghidra.py", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", winAddr: "0x140001000" });
    addFn({ id: "lf-2", key: "pkg.Gn", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x402000", "0x401000");
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        cSignature: "int fnName(int x)",
        summary: "does fn",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-2:s1",
        kind: "function",
        proposedName: "gnName",
        cSignature: "void gnName(void)",
        summary: "fixture gn proposal",
        evidence: anchorsFor("0x402000"),
      },
      { now: TS },
    );
    approveCardProposals(reaDb, "lf-2:s1", {
      now: TS,
      overrideReason: "fixture export shapes differ from callee arity",
    });

    const first = exportArtifacts(reaDb, "p1");
    const second = exportArtifacts(reaDb, "p1");
    expect(second.sha256).toEqual(first.sha256);
    for (const name of ["symbols.json", "rea_symbols.h", "import_symbols_ghidra.py"] as const) {
      const file = join(first.reaDir, name);
      expect(existsSync(file)).toBe(true);
      const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
      expect(first.sha256[name]).toBeDefined();
      expect(digest).toBe(first.sha256[name] as string);
    }
    // symbols.json: 2-space indent + trailing newline, sorted by canonical_key.
    const json = JSON.parse(readFileSync(join(first.reaDir, "symbols.json"), "utf8")) as {
      symbols: Array<{ canonical_key: string }>;
    };
    expect(json.symbols.map((s) => s.canonical_key)).toEqual(["pkg.Fn", "pkg.Gn"]);
    expect(readFileSync(join(first.reaDir, "symbols.json"), "utf8").endsWith("\n")).toBe(true);
    const header = readFileSync(join(first.reaDir, "rea_symbols.h"), "utf8");
    expect(header).toContain("#pragma once");
    expect(header).toContain("0x401000");
    const script = readFileSync(join(first.reaDir, "import_symbols_ghidra.py"), "utf8");
    expect(script).not.toContain('f"');
    expect(script).not.toContain("import pathlib");
    // Renderers agree with the files (pure functions over the same rows).
    const rows = listExportedSymbols(reaDb, "p1");
    expect(renderSymbolsJson(rows)).toBe(readFileSync(join(first.reaDir, "symbols.json"), "utf8"));
    expect(renderSymbolsHeader(rows)).toBe(header);
    expect(renderGhidraImportScript(rows)).toBe(script);
  });
});

// ---------------------------------------------------------------------------
// Depth contract in bundle (D2)
// ---------------------------------------------------------------------------

describe("bundle depth contract follows report_depth (D2)", () => {
  test("full → short form + checklist; deep → algorithm_notes/types required + playbook", async () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.Gn", addr: "0x402000" });
    // Fan-in drives depth at seed time (D2): six distinct callers of
    // lf-1 ≥ threshold 5 → deep; lf-2 (fan-in 0) stays full. Seed once,
    // after the whole graph exists (seedInitialCards leaves existing
    // cards untouched, so a second seed would NOT deepen lf-1).
    for (let i = 0; i < 6; i++) {
      const id = `lf-c${i}`;
      addFn({ id, key: `pkg.C${i}`, addr: `0x40300${i}` });
      insertCallEdge(reaDb, "b-linux", `0x40300${i}`, "0x401000");
    }
    seedInitialCards(reaDb, "p1", config);
    const wt = join(tmp, "wt");
    mkdirSync(wt, { recursive: true });
    // lf-1 has fan-in 6 ≥ threshold 5 → deep (s1deep manual card mirrors
    // the seeded depth; assert via the seeded card actually present).
    const cardRow = reaDb.db
      .prepare("SELECT report_depth FROM cards WHERE id = ?")
      .get("lf-1:s1") as { report_depth: string } | null;
    expect(cardRow?.report_depth).toBe("deep");

    const bundle = assembleBundle(reaDb, "lf-2:s1", wt, config, { now: TS });
    const prompt = readFileSync(bundle.promptPath, "utf8");
    // lf-2 has fan-in 0 → full.
    expect(prompt).toContain("Reverse-engineering discipline (full)");
    expect(prompt).toContain("FULL depth (short form)");
  });

  test("deep stage-1 bundle inlines playbook + deep requirements", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const deep = reaDb.db.prepare("SELECT report_depth FROM cards WHERE id = ?").get("lf-1:s1") as {
      report_depth: string;
    } | null;
    expect(deep?.report_depth).toBe("full");
    const wt = join(tmp, "wt2");
    mkdirSync(wt, { recursive: true });
    // Human-overridable depth (D2): flip the seeded card to deep.
    reaDb.db.prepare("UPDATE cards SET report_depth = 'deep' WHERE id = ?").run("lf-1:s1");
    const bundle = assembleBundle(reaDb, "lf-1:s1", wt, config, { now: TS });
    const prompt = readFileSync(bundle.promptPath, "utf8");
    expect(prompt).toContain("Reverse-engineering playbook (deep)");
    expect(prompt).toContain("DEEP depth additionally requires");
    expect(prompt).toContain("algorithm_notes");
    const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
      output_contract: { deep_additional_required?: string[] };
    };
    expect(task.output_contract.deep_additional_required).toEqual([
      "algorithm_notes",
      "types_json",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Board MCP thin wrappers (M5.5)
// ---------------------------------------------------------------------------

describe("board MCP server (own tools, distinct from upstream REA)", () => {
  test("initialize + tools/list expose the four rea_* tools", () => {
    const init = handleBoardMcpRequest(reaDb, "p1", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    if (init === null || init.result === undefined)
      throw new Error("initialize returned no result");
    expect((init.result as { serverInfo?: { name: string } }).serverInfo?.name).toBe(
      "rea-kanban-board",
    );
    const list = handleBoardMcpRequest(reaDb, "p1", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    if (list === null || list.result === undefined)
      throw new Error("tools/list returned no result");
    const tools = (list.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "rea_get_symbol",
      "rea_list_callee_symbols",
      "rea_propose_symbol",
      "rea_search_symbols",
    ]);
  });

  test("rea_get_symbol by address and by go_symbol; search; callee list", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.Gn", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x402000", "0x401000");
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        cSignature: "int fnName(int x)",
        summary: "fixture fn proposal",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });

    const byAddr = callBoardTool(reaDb, "p1", "rea_get_symbol", { address: "0x401000" });
    const byAddrPayload = (byAddr.structuredContent as { result: { canonical_name: string } })
      .result;
    expect(byAddrPayload.canonical_name).toBe("fnName");
    const byGo = callBoardTool(reaDb, "p1", "rea_get_symbol", { go_symbol: "pkg.Fn" });
    expect(
      (byGo.structuredContent as { result: { canonical_name: string } }).result.canonical_name,
    ).toBe("fnName");
    const missing = callBoardTool(reaDb, "p1", "rea_get_symbol", { address: "0xdead" });
    expect((missing.structuredContent as { result: unknown }).result).toBeNull();

    const search = callBoardTool(reaDb, "p1", "rea_search_symbols", { query: "fnn" });
    expect(
      (search.structuredContent as { result: Array<{ canonical_name: string }> }).result.map(
        (s) => s.canonical_name,
      ),
    ).toContain("fnName");

    const callees = callBoardTool(reaDb, "p1", "rea_list_callee_symbols", { logicalId: "lf-2" });
    expect(
      (callees.structuredContent as { result: Array<{ canonical_name: string }> }).result.map(
        (s) => s.canonical_name,
      ),
    ).toEqual(["fnName"]);
  });

  test("rea_propose_symbol is a thin registry wrapper (anchor failure surfaces as tool error)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const bad = callBoardTool(reaDb, "p1", "rea_propose_symbol", {
      cardId: "lf-1:s1",
      kind: "function",
      proposedName: "fnName",
      ...stage1Fields("fnName"),
      evidence: {
        anchors: [{ binary_sha256: "cc".repeat(32), address: "0x401000", disasm_offset: 0 }],
      },
    });
    expect(bad.isError).toBe(true);
    const ok = callBoardTool(reaDb, "p1", "rea_propose_symbol", {
      cardId: "lf-1:s1",
      kind: "function",
      proposedName: "fnName",
      ...stage1Fields("fnName"),
      evidence: anchorsFor("0x401000"),
    });
    expect(ok.isError).toBeUndefined();
    expect((ok.structuredContent as { result: { ok: boolean } }).result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PR1 fix W1 — regression suite (registry cluster; each test pins one
// CodeRabbit finding against the pre-fix behavior)
// ---------------------------------------------------------------------------

describe("PR1 W1 #1 — Stage-1 report contract (empty evidence never pends)", () => {
  test("deep Stage-1 with evidence:{} → incomplete_report, nothing pending", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    reaDb.db.prepare("UPDATE cards SET report_depth = 'deep' WHERE id = ?").run("lf-1:s1");
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        evidence: {},
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("incomplete_report");
      expect(result.failureClass).toBe("code");
    }
    const pending = reaDb.db
      .prepare(
        "SELECT COUNT(*) AS n FROM symbol_proposals WHERE card_id = ? AND status = 'pending'",
      )
      .get("lf-1:s1") as { n: number };
    expect(pending.n).toBe(0);
    const obligations = getObligationsByCard(reaDb, "lf-1:s1");
    expect(obligations.find((o) => o.kind === "evidence_anchors")?.status).toBe("failed");
  });

  test("full Stage-1 without summary/c_signature → incomplete_report before insert", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("incomplete_report");
  });

  test("deep Stage-1 missing algorithm_notes/types_json → incomplete_report; complete deep pends", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    reaDb.db.prepare("UPDATE cards SET report_depth = 'deep' WHERE id = ?").run("lf-1:s1");
    const missing = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("incomplete_report");

    const complete = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        algorithmNotes: "entry → validate → transform → return",
        typesJson: JSON.stringify({ params: [], returns: "int", structs: {} }),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-deep-ok" },
    );
    expect(complete.ok).toBe(true);
  });
});

describe("PR1 W1 #2 — supersede/reject lifecycle (approval binds to latest attempt)", () => {
  test("new proposal supersedes prior pending; approval promotes only the latest", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const first = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "oldName",
        ...stage1Fields("oldName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-old" },
    );
    expect(first.ok).toBe(true);
    const second = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "newName",
        ...stage1Fields("newName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-new" },
    );
    expect(second.ok).toBe(true);
    const old = reaDb.db
      .prepare("SELECT status FROM symbol_proposals WHERE id = ?")
      .get("p-old") as {
      status: string;
    } | null;
    expect(old?.status).toBe("rejected");
    const summary = approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    expect(summary.promoted.map((p) => p.proposalId)).toEqual(["p-new"]);
    expect(getSymbolByName(reaDb, "p1", "function", "oldName")).toBeNull();
    expect(getSymbolByName(reaDb, "p1", "function", "newName")?.canonical_name).toBe("newName");
  });

  test("rejectCardProposals rejects pending + resets obligations; resubmission must re-satisfy", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-rej" },
    );
    rejectCardProposals(reaDb, "lf-1:s1");
    const row = reaDb.db
      .prepare("SELECT status FROM symbol_proposals WHERE id = ?")
      .get("p-rej") as {
      status: string;
    } | null;
    expect(row?.status).toBe("rejected");
    const obligations = getObligationsByCard(reaDb, "lf-1:s1");
    expect(obligations.every((o) => o.status === "pending")).toBe(true);
    // Approval now impossible (no pending proposal) even ignoring obligations:
    expect(() =>
      approveCardProposals(reaDb, "lf-1:s1", { now: TS, overrideReason: "human" }),
    ).toThrowError(/no pending proposal/);
  });
});

describe("PR1 W1 #3 — name claims pre-checked (no partial approval)", () => {
  test("second pending same-name proposal conflicts at propose time", () => {
    addFn({ id: "lf-1", key: "pkg.A", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.B", addr: "0x402000" });
    seedInitialCards(reaDb, "p1", config);
    const first = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "dupName",
        ...stage1Fields("dupName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-dup-a" },
    );
    expect(first.ok).toBe(true);
    const second = proposeSymbol(
      reaDb,
      {
        cardId: "lf-2:s1",
        kind: "function",
        proposedName: "dupName",
        ...stage1Fields("dupName"),
        evidence: anchorsFor("0x402000"),
      },
      { now: TS, id: "p-dup-b" },
    );
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe("conflict");
      expect(second.conflictingLogicalId).toBe("lf-1");
    }
    const row = reaDb.db
      .prepare("SELECT status FROM symbol_proposals WHERE id = ?")
      .get("p-dup-b") as {
      status: string;
    } | null;
    expect(row?.status).toBe("conflict");
  });

  test("approval with name claimed by other pending throws NameConflictError before any promotion", () => {
    addFn({ id: "lf-1", key: "pkg.A", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.B", addr: "0x402000" });
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "raceName",
        ...stage1Fields("raceName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-race-a" },
    );
    // Seed a competing pending row directly (bypasses propose-time guard,
    // simulating a race): approval of lf-2 must fail cleanly and promote none.
    reaDb.db
      .prepare(
        `INSERT INTO symbol_proposals
           (id, card_id, project_id, logical_function_id, kind, proposed_name,
            c_signature, summary, algorithm_notes, types_json, evidence_json,
            confidence, status, conflict_reason, created_at)
         VALUES ('p-race-b', 'lf-2:s1', 'p1', 'lf-2', 'function', 'raceName',
                 'int raceName(void)', 'race', '', '{}', '{}', 0.5, 'pending', NULL, ?)`,
      )
      .run(TS);
    // Satisfy lf-2 obligations directly so approval reaches the name check.
    for (const kind of ["name", "signature", "evidence_anchors"]) {
      reaDb.db
        .prepare(
          "INSERT INTO obligations (id, card_id, kind, status, detail_json, updated_at) VALUES (?, 'lf-2:s1', ?, 'satisfied', '{}', ?) ON CONFLICT (card_id, kind) DO UPDATE SET status = 'satisfied'",
        )
        .run(`obl:lf-2:s1:${kind}`, kind, TS);
    }
    expect(() => approveCardProposals(reaDb, "lf-2:s1", { now: TS })).toThrow(NameConflictError);
    // No partial approval: no symbol claimed the name, lf-2 still pending.
    expect(getSymbolByName(reaDb, "p1", "function", "raceName")).toBeNull();
    const still = reaDb.db
      .prepare("SELECT status FROM symbol_proposals WHERE id = ?")
      .get("p-race-b") as { status: string } | null;
    expect(still?.status).toBe("pending");
  });
});

describe("PR1 W1 #4 — Stage-1 eligibility (no eligible report never approves)", () => {
  test("in_review Stage-1 card with NO proposal cannot approve (no unlock)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    transitionCard(reaDb, "lf-1:s1", "in_progress");
    transitionCard(reaDb, "lf-1:s1", "in_review");
    expect(() => approveCardProposals(reaDb, "lf-1:s1", { now: TS })).toThrowError(
      /no pending proposal/,
    );
    const card = reaDb.db.prepare("SELECT status FROM cards WHERE id = ?").get("lf-1:s1") as {
      status: string;
    } | null;
    expect(card?.status).toBe("in_review");
  });

  test("Stage-2 card with no proposal still approves (pure status flip preserved)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    // Own the legal preconditions directly (the state-machine lane now
    // gates Stage-2 starts on Stage-1 approved, PR1 #24): Stage-1 is
    // approved, Stage-2 is ready. No obligations/proposals on s2.
    reaDb.db.prepare("UPDATE cards SET status = 'approved' WHERE id = ?").run("lf-1:s1");
    reaDb.db.prepare("UPDATE cards SET status = 'ready' WHERE id = ?").run("lf-1:s2");
    transitionCard(reaDb, "lf-1:s2", "in_progress");
    transitionCard(reaDb, "lf-1:s2", "in_review");
    const summary = approveCardProposals(reaDb, "lf-1:s2", { now: TS });
    expect(summary.promoted).toEqual([]);
    const card = reaDb.db.prepare("SELECT status FROM cards WHERE id = ?").get("lf-1:s2") as {
      status: string;
    } | null;
    expect(card?.status).toBe("approved");
  });
});

describe("PR1 W1 #5 — anchor must belong to the card's own logical", () => {
  test("anchor citing a DIFFERENT logical's address never resolves for this card", () => {
    addFn({ id: "lf-1", key: "pkg.A", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.B", addr: "0x402000" });
    seedInitialCards(reaDb, "p1", config);
    // Project-scope resolver (no expected logical) still resolves — pre-W1 hole.
    expect(
      resolveAnchor(reaDb, "p1", {
        binary_sha256: LINUX_SHA,
        address: "0x402000",
        disasm_offset: 0,
      }),
    ).toBe(true);
    // With the logical bound, lf-2's address does not resolve for lf-1.
    expect(
      resolveAnchor(
        reaDb,
        "p1",
        { binary_sha256: LINUX_SHA, address: "0x402000", disasm_offset: 0 },
        "lf-1",
      ),
    ).toBe(false);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "stolenAnchor",
        ...stage1Fields("stolenAnchor"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x402000", disasm_offset: 0 }],
        },
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unresolvable_anchor");
  });

  test("anchor from EITHER binary resolves when both belong to the logical", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", winAddr: "0x140001000" });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "crossBinary",
        ...stage1Fields("crossBinary"),
        evidence: {
          anchors: [
            { binary_sha256: LINUX_SHA, address: "0x401000", string_xref: "" },
            { binary_sha256: WIN_SHA, address: "0x140001000", disasm_offset: 0 },
          ],
        },
      },
      { now: TS },
    );
    // First anchor: string_xref "" is not present -> would fail; use offsets instead.
    expect(result.ok).toBe(false);
    const ok = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "crossBinaryOk",
        ...stage1Fields("crossBinaryOk"),
        evidence: {
          anchors: [
            { binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 },
            { binary_sha256: WIN_SHA, address: "0x140001000", disasm_offset: 0 },
          ],
        },
      },
      { now: TS, id: "p-cross-ok" },
    );
    expect(ok.ok).toBe(true);
  });
});

describe("PR1 W1 #6 — callee-side signature check (indeterminate ≠ satisfied)", () => {
  test("new caller contradicting approved callee fails signature obligation and blocks approval", () => {
    addFn({ id: "lf-1", key: "pkg.Caller", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.Callee", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x401000", "0x402000");
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      kind: "function",
      canonical_name: "calleeFn",
      c_signature: "int calleeFn(int x)",
      confidence: 1.0,
      source: "agent",
      updated_at: TS,
    });
    seedInitialCards(reaDb, "p1", config);
    // Caller proposes a signature whose param type contradicts the callee.
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "callerFn",
        cSignature: "int callerFn(long y)",
        summary: "fixture caller proposal",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(true);
    const obligations = getObligationsByCard(reaDb, "lf-1:s1");
    const sig = obligations.find((o) => o.kind === "signature");
    expect(sig?.status).toBe("failed");
    expect(sig?.detail_json).toContain("lf-2");
    expect(() => approveCardProposals(reaDb, "lf-1:s1", { now: TS })).toThrowError(/obligations/);
  });

  test("caller with NO approved callee constraint → signature unknown (never satisfied)", () => {
    addFn({ id: "lf-1", key: "pkg.Solo", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "soloFn",
        ...stage1Fields("soloFn"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(true);
    const sig = getObligationsByCard(reaDb, "lf-1:s1").find((o) => o.kind === "signature");
    expect(sig?.status).toBe("unknown");
    expect(() => approveCardProposals(reaDb, "lf-1:s1", { now: TS })).toThrowError(/obligations/);
    // Sanctioned path: explicit recorded override records satisfaction.
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "human reviewed indeterminate signature",
    });
    const after = getObligationsByCard(reaDb, "lf-1:s1").find((o) => o.kind === "signature");
    expect(after?.status).toBe("satisfied");
    expect(after?.detail_json).toContain("human reviewed");
  });
});

describe("PR1 W1 #7 — confidence ladder (guess capped, reflection used)", () => {
  test("sourceFactorForAnchors: weakest anchor kind dominates", () => {
    expect(
      sourceFactorForAnchors([{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 }]),
    ).toBe(GUESS_SOURCE_FACTOR);
    expect(
      sourceFactorForAnchors([
        { binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0, string_xref: "s" },
      ]),
    ).toBe(1.0);
    expect(
      sourceFactorForAnchors([{ binary_sha256: LINUX_SHA, address: "0x401000", rtype_va: 4660 }]),
    ).toBe(0.9);
    expect(sourceFactorForAnchors([])).toBe(0);
  });

  test("offset-only proposal stores capped confidence (not 1.0)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", strings: ["known"] });
    seedInitialCards(reaDb, "p1", config);
    const guess = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "guessFn",
        ...stage1Fields("guessFn"),
        confidenceAdvisory: 1.0,
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-guess" },
    );
    expect(guess.ok).toBe(true);
    if (guess.ok) expect(guess.computedConfidence).toBe(0.5);
    const exact = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "exactFn",
        ...stage1Fields("exactFn"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", string_xref: "known" }],
        },
      },
      { now: TS, id: "p-exact" },
    );
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(exact.computedConfidence).toBe(1.0);
  });
});

describe("PR1 W1 #8 — same-logical name resubmission satisfies name obligation", () => {
  test("re-proposing own claimed name → name obligation satisfied (no override needed)", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-v1" },
    );
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    const again = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-v2" },
    );
    expect(again.ok).toBe(true);
    const name = getObligationsByCard(reaDb, "lf-1:s1").find((o) => o.kind === "name");
    expect(name?.status).toBe("satisfied");
  });
});

describe("PR1 W1 #9 — offset 0 against empty disassembly never resolves", () => {
  test("empty disassembly admits no disasm_offset; string_xref still resolves", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000", disasm: "", strings: ["only-string"] });
    seedInitialCards(reaDb, "p1", config);
    expect(
      resolveAnchor(reaDb, "p1", {
        binary_sha256: LINUX_SHA,
        address: "0x401000",
        disasm_offset: 0,
      }),
    ).toBe(false);
    expect(
      resolveAnchor(reaDb, "p1", {
        binary_sha256: LINUX_SHA,
        address: "0x401000",
        string_xref: "only-string",
      }),
    ).toBe(true);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "emptyDisasm",
        ...stage1Fields("emptyDisasm"),
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 }],
        },
      },
      { now: TS },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unresolvable_anchor");
  });
});

describe("PR1 W1 #10 — complete multiword type tokens (unsigned int ≠ unsigned long)", () => {
  test("extractParamTypes keeps multiword types and strips param names", () => {
    expect(extractParamTypes("int f(unsigned int x)")).toEqual(["unsigned int"]);
    expect(extractParamTypes("int f(unsigned long x)")).toEqual(["unsigned long"]);
    expect(extractParamTypes("int f(unsigned int x, char *s)")).toEqual(["unsigned int", "char*"]);
    expect(extractParamTypes("void f(void)")).toEqual([]);
    expect(extractParamTypes("int f(int)")).toEqual(["int"]);
  });

  test("caller passing unsigned long to unsigned int callee fails signature obligation", () => {
    addFn({ id: "lf-1", key: "pkg.Caller", addr: "0x401000" });
    addFn({ id: "lf-2", key: "pkg.Callee", addr: "0x402000" });
    insertCallEdge(reaDb, "b-linux", "0x401000", "0x402000");
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      kind: "function",
      canonical_name: "calleeFn",
      c_signature: "int calleeFn(unsigned int x)",
      confidence: 1.0,
      source: "agent",
      updated_at: TS,
    });
    seedInitialCards(reaDb, "p1", config);
    const result = proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "callerFn",
        cSignature: "int callerFn(unsigned long y)",
        summary: "fixture caller proposal",
        evidence: anchorsFor("0x401000"),
      },
      { now: TS },
    );
    expect(result.ok).toBe(true);
    const sig = getObligationsByCard(reaDb, "lf-1:s1").find((o) => o.kind === "signature");
    expect(sig?.status).toBe("failed");
    expect(sig?.detail_json).toContain("unsigned int");
    expect(sig?.detail_json).toContain("unsigned long");
  });
});

describe("PR1 W1 #11–#14 — exporter payload/comments/digest/Ghidra API", () => {
  const headerRow = {
    logical_function_id: "lf-1",
    canonical_key: "pkg.Fn",
    kind: "function",
    canonical_name: "fnName",
    c_signature: "int fnName(int x)",
    summary: "it's a ''' tricky summary — café ☃",
    confidence: 0.5,
    source: "agent",
    version: 1,
    instances: [
      {
        platform: "linux-amd64",
        binary_sha256: LINUX_SHA,
        address: "0x401000",
        go_symbol: "pkg.Fn",
      },
      {
        platform: "windows-amd64",
        binary_sha256: WIN_SHA,
        address: "0x140001000",
        go_symbol: "pkg.Fn",
      },
    ],
  };

  test("#12 header never nests block comments (invalid C)", () => {
    const header = renderSymbolsHeader([headerRow]);
    // Exactly one block-comment open per declaration line pair; instance
    // lines are line comments. No `/* ... /*` nesting anywhere.
    expect(header).not.toContain("/* pkg.Fn — fnName (function, confidence 0.50) /*");
    expect(header).toContain("// linux-amd64 0x401000");
    expect(header).toContain("// windows-amd64 0x140001000");
    const blockOpens = (header.match(/\/\*/g) ?? []).length;
    const blockCloses = (header.match(/\*\//g) ?? []).length;
    expect(blockOpens).toBe(blockCloses);
  });

  test("#11/#13/#14 generated python: base64 payload round-trips, digest gate, real API", () => {
    const script = renderGhidraImportScript([headerRow]);
    expect(script).not.toContain("'''");
    expect(script).toContain("base64.b64decode");
    expect(script).toContain("SYMBOLS_B64");
    // Digest gate + real Ghidra API surface (Ghidra 12.2 vendored source).
    expect(script).toContain("getExecutableSHA256()");
    expect(script).toContain("binary_sha256");
    expect(script).toContain("SourceType.IMPORTED");
    expect(script).toContain("ApplyFunctionSignatureCmd");
    expect(script).toContain("CParserUtils.parseSignature");
    expect(script).not.toContain(".setSignature(");
    expect(script).not.toContain(", 1)  # SOURCE_IMPORT_GUESS");
    expect(script).not.toContain("except Exception:\n                    pass");
    // Round-trip: extract the base64 payload and decode it back.
    const m = script.match(/SYMBOLS_B64 = '([^']+)'/);
    expect(m).not.toBeNull();
    const decoded = Buffer.from(m?.[1] ?? "", "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as {
      symbols: Array<{ summary: string; instances: Array<{ binary_sha256: string }> }>;
    };
    expect(parsed.symbols[0]?.summary).toBe("it's a ''' tricky summary — café ☃");
    expect(parsed.symbols[0]?.instances[0]?.binary_sha256).toBe(LINUX_SHA);
    expect(parsed.symbols[0]?.instances[1]?.binary_sha256).toBe(WIN_SHA);
  });
});

describe("PR1 W1 #15 — all-or-restore export publication", () => {
  test("header path is a directory → export throws and previous py is untouched", () => {
    addFn({ id: "lf-1", key: "pkg.Fn", addr: "0x401000" });
    seedInitialCards(reaDb, "p1", config);
    proposeSymbol(
      reaDb,
      {
        cardId: "lf-1:s1",
        kind: "function",
        proposedName: "fnName",
        ...stage1Fields("fnName"),
        evidence: anchorsFor("0x401000"),
      },
      { now: TS, id: "p-pub-1" },
    );
    approveCardProposals(reaDb, "lf-1:s1", {
      now: TS,
      overrideReason: "no approved callee constraints",
    });
    const first = exportArtifacts(reaDb, "p1");
    const pyBefore = readFileSync(join(first.reaDir, "import_symbols_ghidra.py"), "utf8");
    const jsonBefore = readFileSync(join(first.reaDir, "symbols.json"), "utf8");

    // Make the live header path a directory so the rename fails mid-publish.
    rmSync(join(first.reaDir, "rea_symbols.h"), { force: true });
    mkdirSync(join(first.reaDir, "rea_symbols.h"), { recursive: true });

    expect(() => exportArtifacts(reaDb, "p1")).toThrow();
    // All-or-restore: previous good py/json contents survive byte-for-byte.
    expect(readFileSync(join(first.reaDir, "import_symbols_ghidra.py"), "utf8")).toBe(pyBefore);
    expect(readFileSync(join(first.reaDir, "symbols.json"), "utf8")).toBe(jsonBefore);

    // Deterministic recovery: removing the blocker and re-exporting works.
    rmSync(join(first.reaDir, "rea_symbols.h"), { recursive: true, force: true });
    const recovered = exportArtifacts(reaDb, "p1");
    expect(recovered.sha256).toEqual(first.sha256);
  });
});
