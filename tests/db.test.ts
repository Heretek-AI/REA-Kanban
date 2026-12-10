import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getBinaryByPlatform,
  getCard,
  getLogicalByKey,
  getLogicalWithMembers,
  getObligationsByCard,
  getProject,
  getSymbolByName,
  insertAttempt,
  insertBinary,
  insertCallEdge,
  insertCard,
  insertDiffComment,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  insertProposal,
  insertSymbol,
  listCardsByProjectStatus,
  listPendingProposalsByCard,
  listUnconsumedComments,
  upsertObligation,
} from "../src/db/queries";

/**
 * M2 acceptance suite (spec §7 M2 + §5.2): WAL, STRICT rejection,
 * UNIQUE(project,kind,canonical_name) conflict, cross-binary logical
 * merge, ON DELETE CASCADE, `parked` status, and immediateTransaction
 * rollback — plus the D22/D23 schema features the spec pins
 * (`report_depth='deep'`, `source='prepass'`, failure_class, obligations).
 *
 * Each test gets a fresh temp-dir database under `os.tmpdir()`; dirs are
 * removed in afterEach. No path is hardcoded.
 */

const TS = "2026-12-09T00:00:00.000Z";

let reaDb: ReaDb;
let dbDir: string;
let dbPath: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "rea-kanban-m2-"));
  dbPath = join(dbDir, "board.db");
  reaDb = openDatabase(dbPath);
});

afterEach(() => {
  reaDb.close();
  if (existsSync(dbDir)) {
    rmSync(dbDir, { recursive: true, force: true });
  }
});

/** Seed: one project + linux/windows binaries + two instances of one Go fn. */
function seedTwoBinaries(): void {
  insertProject(reaDb, {
    id: "p1",
    name: "magpie",
    target_repo_path: "/tmp/target",
    target_language: "go",
    created_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-linux",
    project_id: "p1",
    platform: "linux-amd64",
    source_path: "magpie-linux-amd64",
    sha256: "aa".repeat(32),
    imported_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-win",
    project_id: "p1",
    platform: "windows-amd64",
    source_path: "magpie-windows-amd64.exe",
    sha256: "bb".repeat(32),
    imported_at: TS,
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: "0x401000",
    ghidra_name: "main.Hash",
    go_symbol: "main.Hash",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-win",
    address: "0x1401000",
    ghidra_name: "main.Hash",
    go_symbol: "main.Hash",
  });
}

describe("openDatabase pragmas + schema (spec §6.2)", () => {
  test("WAL mode: PRAGMA journal_mode returns wal", () => {
    const row = reaDb.db.query("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(row.journal_mode).toBe("wal");
    const fk = reaDb.db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(fk.foreign_keys).toBe(1);
    const bt = reaDb.db.query("PRAGMA busy_timeout").get() as { timeout: number };
    expect(bt.timeout).toBe(5000);
  });

  test("idempotent re-open: schema applies again without error, data survives", () => {
    insertProject(reaDb, {
      id: "p1",
      name: "magpie",
      target_repo_path: "/tmp/target",
      target_language: "go",
      created_at: TS,
    });
    reaDb.close();
    reaDb = openDatabase(dbPath);
    expect(getProject(reaDb, "p1")?.name).toBe("magpie");
  });

  test("all 12 §6.2 tables + 4 indexes exist", () => {
    const tables = reaDb.db
      .query(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      "binaries",
      "call_edges",
      "cards",
      "diff_comments",
      "function_instances",
      "logical_functions",
      "logical_members",
      "obligations",
      "projects",
      "symbol_proposals",
      "symbols",
      "task_attempts",
    ]);
    const indexes = reaDb.db
      .query(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toEqual([
      "idx_cards_project_status",
      "idx_edges_callee",
      "idx_members_logical",
      "idx_symbols_name",
    ]);
  });
});

describe("STRICT rejection (spec §5.2)", () => {
  test("TEXT into INTEGER column throws (function_instances.is_external)", () => {
    seedTwoBinaries();
    expect(() =>
      reaDb.db.run(
        "INSERT INTO function_instances (binary_id, address, ghidra_name, is_external) VALUES (?, ?, ?, ?)",
        ["b-linux", "0x999000", "bad", "x"],
      ),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
  });

  test("CHECK rejects bad cards.status and bad symbols.source", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    expect(() =>
      insertCard(reaDb, {
        id: "c-bad",
        project_id: "p1",
        logical_function_id: "lf1",
        stage: 1,
        status: "nope",
        updated_at: TS,
      }),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertSymbol(reaDb, {
        project_id: "p1",
        logical_function_id: "lf1",
        kind: "function",
        canonical_name: "Hash",
        source: "llm",
        updated_at: TS,
      }),
    ).toThrow(/CHECK constraint failed/);
  });
});

describe("cross-binary logical merge (D5/D6)", () => {
  test("two instances (different binaries) merge into one logical via members", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf1",
      binary_id: "b-linux",
      address: "0x401000",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf1",
      binary_id: "b-win",
      address: "0x1401000",
    });

    const logical = getLogicalByKey(reaDb, "p1", "main.Hash");
    expect(logical?.id).toBe("lf1");
    expect(logical?.origin).toBe("own");

    const withMembers = getLogicalWithMembers(reaDb, "p1", "main.Hash");
    expect(withMembers?.member_count).toBe(2);

    // Join proof: members resolve back to their per-binary instances.
    const joined = reaDb.db
      .query(
        `SELECT lm.binary_id, fi.address, fi.ghidra_name
         FROM logical_members lm
         JOIN function_instances fi
           ON fi.binary_id = lm.binary_id AND fi.address = lm.address
         WHERE lm.logical_function_id = 'lf1' ORDER BY lm.binary_id`,
      )
      .all() as Array<{ binary_id: string; address: string; ghidra_name: string }>;
    expect(joined).toEqual([
      { binary_id: "b-linux", address: "0x401000", ghidra_name: "main.Hash" },
      { binary_id: "b-win", address: "0x1401000", ghidra_name: "main.Hash" },
    ]);
  });

  test("logical upsert by canonical_key converges on one row (first id wins)", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf-first",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    insertLogicalFunction(reaDb, {
      id: "lf-second",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "Hash (renamed display)",
    });
    const logical = getLogicalByKey(reaDb, "p1", "main.Hash");
    expect(logical?.id).toBe("lf-first");
    expect(logical?.display_name).toBe("Hash (renamed display)");
  });

  test("function instance upsert refreshes evidence on re-import", () => {
    seedTwoBinaries();
    insertFunctionInstance(reaDb, {
      binary_id: "b-linux",
      address: "0x401000",
      ghidra_name: "main.Hash2",
      go_symbol: "main.Hash",
      size_bytes: 42,
    });
    const row = reaDb.db
      .query(
        "SELECT ghidra_name, size_bytes FROM function_instances WHERE binary_id = 'b-linux' AND address = '0x401000'",
      )
      .get() as { ghidra_name: string; size_bytes: number };
    expect(row.ghidra_name).toBe("main.Hash2");
    expect(row.size_bytes).toBe(42);
  });

  test("call edge inserts and is listed by callee index order", () => {
    seedTwoBinaries();
    insertFunctionInstance(reaDb, {
      binary_id: "b-linux",
      address: "0x402000",
      ghidra_name: "main.main",
      go_symbol: "main.main",
    });
    insertCallEdge(reaDb, "b-linux", "0x402000", "0x401000");
    const edges = reaDb.db
      .query("SELECT caller_address, callee_address FROM call_edges WHERE binary_id = 'b-linux'")
      .all() as Array<{ caller_address: string; callee_address: string }>;
    expect(edges).toEqual([{ caller_address: "0x402000", callee_address: "0x401000" }]);
  });
});

describe("symbols UNIQUE(project_id, kind, canonical_name) conflict", () => {
  test("second symbol same name on different logical throws", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    insertLogicalFunction(reaDb, {
      id: "lf2",
      project_id: "p1",
      canonical_key: "main.Other",
      display_name: "main.Other",
    });
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf1",
      kind: "function",
      canonical_name: "Hash",
      updated_at: TS,
    });
    expect(() =>
      insertSymbol(reaDb, {
        project_id: "p1",
        logical_function_id: "lf2",
        kind: "function",
        canonical_name: "Hash",
        updated_at: TS,
      }),
    ).toThrow(
      /UNIQUE constraint failed: symbols\.project_id, symbols\.kind, symbols\.canonical_name/,
    );

    const found = getSymbolByName(reaDb, "p1", "function", "Hash");
    expect(found?.logical_function_id).toBe("lf1");
  });

  test("source='prepass' accepted with confidence 1.0 (D22 auto-resolve shape)", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf-std",
      project_id: "p1",
      canonical_key: "fmt.Sprintf",
      display_name: "fmt.Sprintf",
      origin: "stdlib",
    });
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-std",
      kind: "function",
      canonical_name: "Sprintf",
      c_signature: "func Sprintf(format string, a ...any) string",
      confidence: 1.0,
      source: "prepass",
      updated_at: TS,
    });
    const sym = getSymbolByName(reaDb, "p1", "function", "Sprintf");
    expect(sym?.source).toBe("prepass");
    expect(sym?.confidence).toBe(1.0);
    expect(sym?.approved_by_card_id).toBeNull();
  });
});

describe("cards: parked status + report_depth=deep (D2/D10)", () => {
  test("parked + deep accepted; listCardsByProjectStatus filters", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    insertCard(reaDb, {
      id: "c1",
      project_id: "p1",
      logical_function_id: "lf1",
      stage: 1,
      status: "parked",
      report_depth: "deep",
      infra_retry_count: 5,
      updated_at: TS,
    });
    insertCard(reaDb, {
      id: "c2",
      project_id: "p1",
      logical_function_id: "lf1",
      stage: 2,
      status: "blocked",
      updated_at: TS,
    });

    const parked = getCard(reaDb, "c1");
    expect(parked?.status).toBe("parked");
    expect(parked?.report_depth).toBe("deep");
    expect(parked?.infra_retry_count).toBe(5);

    expect(listCardsByProjectStatus(reaDb, "p1", "parked").map((c) => c.id)).toEqual(["c1"]);
    expect(listCardsByProjectStatus(reaDb, "p1", "blocked").map((c) => c.id)).toEqual(["c2"]);
    expect(getBinaryByPlatform(reaDb, "p1", "linux-amd64")?.id).toBe("b-linux");
  });
});

describe("ON DELETE CASCADE (project delete wipes the tree)", () => {
  test("deleting the project removes logicals, cards, symbols, binaries", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf1",
      binary_id: "b-linux",
      address: "0x401000",
    });
    insertCard(reaDb, {
      id: "c1",
      project_id: "p1",
      logical_function_id: "lf1",
      stage: 1,
      status: "ready",
      updated_at: TS,
    });
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf1",
      kind: "function",
      canonical_name: "Hash",
      updated_at: TS,
    });

    reaDb.db.run("DELETE FROM projects WHERE id = 'p1'");

    expect(getProject(reaDb, "p1")).toBeNull();
    expect(getLogicalByKey(reaDb, "p1", "main.Hash")).toBeNull();
    expect(getCard(reaDb, "c1")).toBeNull();
    expect(getSymbolByName(reaDb, "p1", "function", "Hash")).toBeNull();
    expect(getBinaryByPlatform(reaDb, "p1", "linux-amd64")).toBeNull();
    const remaining = reaDb.db.query("SELECT COUNT(*) AS n FROM function_instances").get() as {
      n: number;
    };
    expect(remaining.n).toBe(0);
  });
});

describe("immediateTransaction rollback", () => {
  test("throw inside rolls back all partial rows; success commits and returns value", () => {
    expect(() =>
      reaDb.immediateTransaction(() => {
        insertProject(reaDb, {
          id: "p-tx",
          name: "tx",
          target_repo_path: "/tmp/tx",
          target_language: "go",
          created_at: TS,
        });
        insertBinary(reaDb, {
          id: "b-tx",
          project_id: "p-tx",
          platform: "linux-amd64",
          source_path: "x",
          sha256: "cc".repeat(32),
          imported_at: TS,
        });
        throw new Error("forced rollback");
      }),
    ).toThrow("forced rollback");
    expect(getProject(reaDb, "p-tx")).toBeNull();

    const committed = reaDb.immediateTransaction(() => {
      insertProject(reaDb, {
        id: "p-ok",
        name: "ok",
        target_repo_path: "/tmp/ok",
        target_language: "go",
        created_at: TS,
      });
      return 42;
    });
    expect(committed).toBe(42);
    expect(getProject(reaDb, "p-ok")?.name).toBe("ok");
  });
});

describe("PR1 W3 — openDatabase + failure_class CHECK + attempt round-trip (#27/#28)", () => {
  test("openDatabase creates a missing parent directory tree", () => {
    const nested = join(dbDir, "deep", "deeper", "board.db");
    const fresh = openDatabase(nested);
    try {
      insertProject(fresh, {
        id: "p-nested",
        name: "nested",
        target_repo_path: "/tmp/nested",
        target_language: "go",
        created_at: TS,
      });
      expect(getProject(fresh, "p-nested")?.name).toBe("nested");
    } finally {
      fresh.close();
    }
    // :memory: still opens (no directory creation).
    const mem = openDatabase(":memory:");
    mem.close();
  });

  test("failure_class CHECK rejects 'transport' (NULL column still accepted)", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf-fc",
      project_id: "p1",
      canonical_key: "main.FC",
      display_name: "main.FC",
    });
    insertCard(reaDb, {
      id: "c-fc",
      project_id: "p1",
      logical_function_id: "lf-fc",
      stage: 1,
      status: "in_progress",
      updated_at: TS,
    });
    expect(() =>
      insertAttempt(reaDb, {
        id: "a-bad",
        card_id: "c-fc",
        attempt_no: 1,
        agent: "stub",
        started_at: TS,
        failure_class: "transport",
      }),
    ).toThrow(/CHECK constraint failed/);
    insertAttempt(reaDb, {
      id: "a-null",
      card_id: "c-fc",
      attempt_no: 2,
      agent: "stub",
      started_at: TS,
    });
    const row = reaDb.db
      .query("SELECT failure_class FROM task_attempts WHERE id = 'a-null'")
      .get() as { failure_class: string | null };
    expect(row.failure_class).toBeNull();
  });
});

describe("proposals / attempts / comments / obligations round-trip", () => {
  test("pending proposals, infra failure_class attempt, unconsumed comment, obligation upsert", () => {
    seedTwoBinaries();
    insertLogicalFunction(reaDb, {
      id: "lf1",
      project_id: "p1",
      canonical_key: "main.Hash",
      display_name: "main.Hash",
    });
    insertCard(reaDb, {
      id: "c1",
      project_id: "p1",
      logical_function_id: "lf1",
      stage: 1,
      status: "in_progress",
      updated_at: TS,
    });
    insertProposal(reaDb, {
      id: "pr1",
      card_id: "c1",
      project_id: "p1",
      logical_function_id: "lf1",
      kind: "function",
      proposed_name: "Hash",
      evidence_json: '{"binary_sha256":"aa","address":"0x401000","disasm_offset":0}',
      created_at: TS,
    });
    expect(listPendingProposalsByCard(reaDb, "c1").map((p) => p.id)).toEqual(["pr1"]);

    insertAttempt(reaDb, {
      id: "a1",
      card_id: "c1",
      attempt_no: 1,
      agent: "stub",
      started_at: TS,
      failure_class: "infra",
    });
    const attempt = reaDb.db
      .query("SELECT failure_class FROM task_attempts WHERE id = 'a1'")
      .get() as { failure_class: string };
    expect(attempt.failure_class).toBe("infra");

    insertDiffComment(reaDb, {
      id: "dc1",
      card_id: "c1",
      file_path: "hash.go",
      line_no: 7,
      body: "rename to FnvHash",
      created_at: TS,
    });
    expect(listUnconsumedComments(reaDb, "c1").map((c) => c.id)).toEqual(["dc1"]);

    upsertObligation(reaDb, {
      id: "ob1",
      card_id: "c1",
      kind: "name",
      updated_at: TS,
    });
    upsertObligation(reaDb, {
      id: "ob-other-id",
      card_id: "c1",
      kind: "name",
      status: "satisfied",
      owner_sha256: "dd".repeat(32),
      updated_at: TS,
    });
    const obligations = getObligationsByCard(reaDb, "c1");
    expect(obligations).toHaveLength(1);
    expect(obligations[0]?.status).toBe("satisfied");
    expect(obligations[0]?.id).toBe("ob1");
  });
});
