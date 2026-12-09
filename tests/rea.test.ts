import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, PREPASS_PINS } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  getLogicalByKey,
  getLogicalWithMembers,
  getProject,
  insertProject,
} from "../src/db/queries";
import { reaExecEnvEntries, reaMcpArgv, reaRunArgv } from "../src/rea/client";
import {
  canonicalKeyFor,
  importBinary,
  isAutoResolvable,
  logicalIdFor,
  needsCards,
  normalizeReaRecord,
  planBinaryMerge,
  type ReaInstance,
  seedCards,
} from "../src/rea/importer";
import {
  classifyOrigin,
  fingerprintBinary,
  normalizeUnstripDocument,
  parseUnstripInfo,
} from "../src/rea/prepass";
import {
  inventoryRecordSchema,
  parseInventoryPageRow,
  parseOpenBinaryResult,
  parseUnstripDocument,
  parseUnstripXrefs,
  structuredContentOf,
} from "../src/rea/schema";

/**
 * M3 acceptance suite (spec §7 M3): schema validation on captured REA
 * shapes; pre-pass classification + D22 auto-resolve (stdlib logical
 * auto-resolved with zero cards, own logical carded both stages);
 * two-binary merge of shared Go functions into single logicals;
 * idempotent re-import. Fully offline/deterministic — fixture JSON in
 * the captured shapes drives the pure merge + a temp-file import via
 * the prepass/REA overrides; NO docker, NO network, NO magpie binary.
 */

const TS = "2026-12-09T00:00:00.000Z";
const MAIN_MODULE = "github.com/yetone/magpie";
const fixturesDir = join(import.meta.dir, "fixtures");

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as unknown;
}

let reaDb: ReaDb;
let dbDir: string;
let binaryPath: string;
let binaryPathWin: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "rea-kanban-m3-"));
  reaDb = openDatabase(join(dbDir, "board.db"));
  binaryPath = join(dbDir, "fixture-linux.bin");
  binaryPathWin = join(dbDir, "fixture-win.bin");
  writeFileSync(binaryPath, "fixture-linux-bytes");
  writeFileSync(binaryPathWin, "fixture-win-bytes");
  insertProject(reaDb, {
    id: "p1",
    name: "fixture",
    target_repo_path: join(dbDir, "target"),
    target_language: "go",
    created_at: TS,
  });
});

afterEach(() => {
  reaDb.close();
  if (existsSync(dbDir)) {
    rmSync(dbDir, { recursive: true, force: true });
  }
});

/** REA records from a list_procedures fixture (normalized_result entries). */
function reaRecordsFromFixture(name: string): ReturnType<typeof normalizeReaRecord>[] {
  const rpc = readFixture(name) as {
    result: { structuredContent: { normalized_result: unknown[] } };
  };
  return rpc.result.structuredContent.normalized_result.map((row) =>
    normalizeReaRecord(inventoryRecordSchema.parse(row)),
  );
}

/** unstrip functions from the fixture document, normalized with main module. */
function prepassFunctionsFromFixture() {
  const doc = parseUnstripDocument(readFixture("unstrip-linux.json"));
  return normalizeUnstripDocument(doc, MAIN_MODULE);
}

function prepassEdgesFromFixture() {
  const doc = parseUnstripXrefs(readFixture("unstrip-xrefs-linux.json"));
  return doc.edges.map((e) => ({
    callerAddr: e.caller_addr,
    calleeAddr: e.callee_addr,
    callerName: e.caller_name,
    calleeName: e.callee_name,
  }));
}

function counts() {
  const q = (table: string) =>
    (reaDb.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    binaries: q("binaries"),
    instances: q("function_instances"),
    logicals: q("logical_functions"),
    members: q("logical_members"),
    edges: q("call_edges"),
    cards: q("cards"),
    symbols: q("symbols"),
  };
}

describe("schema validation on captured REA shapes (§7 M3.2)", () => {
  test("inventory records parse from the tiny-ELF capture shape", () => {
    const records = reaRecordsFromFixture("rea-list-procedures-linux.json");
    expect(records).toHaveLength(5);
    expect(records[0]).toEqual({
      address: "0x401000",
      name: "main.Hash",
      isExternal: false,
      isThunk: false,
      isExternalPseudo: false,
    });
    const external = records.find((r) => r.isExternalPseudo);
    expect(external?.name).toBe("<EXTERNAL>::printf");
    expect(external?.isExternal).toBe(true);
  });

  test("open_binary result parses; malformed dump throws ZodError", () => {
    const ok = parseOpenBinaryResult({
      result: {
        path: "/targets/magpie-linux-amd64",
        sha256: "f9e50e654c5d57ae32a796c7f01a026c24c8cd1bbf71b65f944cbf4a25d063af",
        kind: "executable",
        format: "elf",
        architecture: "x86_64",
      },
    });
    expect(ok.format).toBe("elf");
    // Missing sha256 → ZodError thrown by the parse helper.
    expect(() =>
      parseOpenBinaryResult({
        result: { path: "/x", kind: "executable", format: "elf", architecture: "x86_64" },
      }),
    ).toThrow();
    // Garbage inventory row (address must be a string) → ZodError.
    expect(() =>
      parseInventoryPageRow({ source_index: 0, record: { address: 42, value: "x" } }),
    ).toThrow();
    // Garbage unstrip document → ZodError.
    expect(() =>
      parseUnstripDocument({ schema_version: 1, function_count: 1, functions: [{ name: "x" }] }),
    ).toThrow();
    // structuredContent missing → throws (never guesses past a bad envelope).
    expect(() => structuredContentOf({ content: [] })).toThrow(/structuredContent/);
  });

  test("isError tool results throw with verbatim server text", () => {
    expect(() =>
      structuredContentOf({
        content: [{ type: "text", text: '{"error":{"code":"provider_timeout"}}' }],
        isError: true,
      }),
    ).toThrow(/provider_timeout/);
  });
});

describe("pre-pass classification (D22, spike D-b census)", () => {
  test("main module → own; runtime → runtime; stdlib roots → stdlib; dotted modules → vendor", () => {
    expect(classifyOrigin(`${MAIN_MODULE}/internal/hash.Hash`, MAIN_MODULE)).toBe("own");
    expect(classifyOrigin("main.main", MAIN_MODULE)).toBe("own");
    expect(classifyOrigin("runtime.gopark", MAIN_MODULE)).toBe("runtime");
    expect(classifyOrigin("runtime/cgo.handle", MAIN_MODULE)).toBe("runtime");
    expect(classifyOrigin("fmt.Sprintf", MAIN_MODULE)).toBe("stdlib");
    expect(classifyOrigin("net/http.ListenAndServe", MAIN_MODULE)).toBe("stdlib");
    expect(classifyOrigin("internal/abi.TypeOf", MAIN_MODULE)).toBe("stdlib");
    expect(classifyOrigin("crypto/tls.Conn.Read", MAIN_MODULE)).toBe("stdlib");
    expect(classifyOrigin("type:.eq.runtime._func", MAIN_MODULE)).toBe("stdlib");
    expect(classifyOrigin("github.com/MoeForge/moego.Run", MAIN_MODULE)).toBe("vendor");
    expect(classifyOrigin("modernc.org/sqlite.Driver.Open", MAIN_MODULE)).toBe("vendor");
    expect(classifyOrigin("golang.org/x/crypto/chacha20.New", MAIN_MODULE)).toBe("vendor");
    expect(classifyOrigin("vendor/golang.org/x/crypto/chacha20.New", MAIN_MODULE)).toBe("vendor");
  });

  test("unstrip --info parse extracts main module + Go version", () => {
    const info = [
      "go version:    go1.26.8",
      "main module:   github.com/yetone/magpie  v0.1.6047",
      "platform:      linux/amd64",
    ].join("\n");
    expect(parseUnstripInfo(info)).toEqual({ mainModule: MAIN_MODULE, goVersion: "go1.26.8" });
  });

  test("fingerprintBinary is the no-op diec seam (null, no download)", () => {
    expect(fingerprintBinary("/nonexistent/binary")).toBeNull();
    expect(PREPASS_PINS.unstrip.version).toBe("2.2.0");
  });
});

describe("pure merge (D5/D6/D22)", () => {
  test("canonical keys: Go symbol wins; FUN_/external never guess-merge", () => {
    const rea: ReaInstance = {
      address: "0x401000",
      name: "main.Hash",
      isExternal: false,
      isThunk: false,
      isExternalPseudo: false,
    };
    expect(canonicalKeyFor("b1", rea, "github.com/yetone/magpie/internal/hash.Hash")).toBe(
      "github.com/yetone/magpie/internal/hash.Hash",
    );
    expect(canonicalKeyFor("b1", rea, null)).toBe("main.Hash");
    const fun: ReaInstance = { ...rea, name: "FUN_00401000" };
    expect(canonicalKeyFor("b1", fun, null)).toBe("instance:b1:0x401000");
    expect(canonicalKeyFor("b1", fun, null)).not.toBe(
      canonicalKeyFor("b2", { ...fun, address: "0x1401000" }, null),
    );
  });

  test("addresses join; stdlib+signature auto-resolves; own logical carded plan", () => {
    const rea = reaRecordsFromFixture("rea-list-procedures-linux.json");
    const prepass = prepassFunctionsFromFixture();
    const edges = prepassEdgesFromFixture();
    // Fixture addresses differ (REA 0x401000 vs unstrip decimal) — align by
    // rewriting REA addresses to the unstrip VAs for the join test.
    const aligned: ReaInstance[] = rea.map((r, i) => {
      const va = [0x401000, 0x4010a4, 0x4011cc, 0x401320][i];
      return va === undefined
        ? r
        : { ...r, address: `0x${va.toString(16)}`, isExternalPseudo: false };
    });
    const plan = planBinaryMerge("b-linux", aligned, prepass, edges);
    const byKey = new Map(plan.logicals.map((l) => [l.canonicalKey, l]));

    const stdlib = byKey.get("fmt.Sprintf");
    expect(stdlib?.origin).toBe("stdlib");
    expect(stdlib && isAutoResolvable(stdlib)).toBe(true);
    expect(stdlib && needsCards(stdlib)).toBe(false);

    const own = byKey.get(`${MAIN_MODULE}/internal/hash.Hash`);
    expect(own?.origin).toBe("own");
    expect(own && needsCards(own)).toBe(true);

    const runtime = byKey.get("runtime.gopark");
    expect(runtime?.origin).toBe("runtime");
    expect(runtime && isAutoResolvable(runtime)).toBe(true);

    // Hash→Leaf internal edge joins on known instance addresses.
    expect(plan.edges.length).toBe(3);
  });
});

describe("importBinary end-to-end (offline overrides)", () => {
  const config = loadConfig(dbDir);

  async function importLinux() {
    const rea = reaRecordsFromFixture("rea-list-procedures-linux.json").map((r) => ({
      address: r.address,
      value: r.name,
      symbol: {
        primary: true,
        dynamic: false,
        external: r.isExternal,
        type: "function",
        source: "imported",
      },
      procedure: { external: r.isExternal, thunk: r.isThunk, thunk_target: null },
    }));
    // Align REA addresses with unstrip VAs so the pure join links them.
    const vas = ["0x401000", "0x4010a4", "0x4011cc", "0x401320"];
    rea.forEach((row, i) => {
      const va = vas[i];
      if (va !== undefined && !row.address.startsWith("EXTERNAL")) {
        row.address = va;
      }
    });
    return importBinary(reaDb, config, "p1", binaryPath, "linux-amd64", {
      prepassOverride: {
        functions: prepassFunctionsFromFixture(),
        edges: prepassEdgesFromFixture(),
        mainModule: MAIN_MODULE,
      },
      reaOverride: {
        procedures: rea,
        imageBase: "0x400000",
        procedureCount: rea.length,
        stringCount: 0,
      },
    });
  }

  test("stdlib logical auto-resolved with zero cards; own logical carded both stages", async () => {
    const report = await importLinux();
    expect(report.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.autoResolved).toBeGreaterThanOrEqual(1);

    // fmt.Sprintf: prepass symbol row, NO cards.
    const stdlib = getLogicalByKey(reaDb, "p1", "fmt.Sprintf");
    expect(stdlib?.origin).toBe("stdlib");
    const sym = reaDb.db
      .query("SELECT source, confidence FROM symbols WHERE logical_function_id = ?")
      .get(stdlib?.id ?? "") as { source: string; confidence: number };
    expect(sym?.source).toBe("prepass");
    expect(sym?.confidence).toBe(1.0);
    const stdCards = reaDb.db
      .query("SELECT COUNT(*) AS n FROM cards WHERE logical_function_id = ?")
      .get(stdlib?.id ?? "") as { n: number };
    expect(stdCards.n).toBe(0);

    // own Hash: both stage cards seeded (stage1 ready since Leaf approved-class
    // is own-unresolved → blocked; stage2 blocked per D9).
    const own = getLogicalByKey(reaDb, "p1", `${MAIN_MODULE}/internal/hash.Hash`);
    expect(own?.origin).toBe("own");
    const ownCards = reaDb.db
      .query("SELECT stage, status FROM cards WHERE logical_function_id = ? ORDER BY stage")
      .all(own?.id ?? "") as Array<{ stage: number; status: string }>;
    expect(ownCards.map((c) => c.stage)).toEqual([1, 2]);
    expect(ownCards[1]?.status).toBe("blocked");
  });

  test("two-binary shared Go symbol → ONE logical with 2 members", async () => {
    await importLinux();
    const reaWin = reaRecordsFromFixture("rea-list-procedures-windows.json").map((r) => ({
      address: r.address,
      value: r.name,
      symbol: {
        primary: true,
        dynamic: false,
        external: false,
        type: "function",
        source: "imported",
      },
      procedure: { external: false, thunk: false, thunk_target: null },
    }));
    // Windows unstrip VAs: shift the linux fixture by the PE image delta.
    const winPrepass = prepassFunctionsFromFixture().map((f) => ({
      ...f,
      address: f.address + (0x1400000 - 0x400000),
    }));
    await importBinary(reaDb, config, "p1", binaryPathWin, "windows-amd64", {
      prepassOverride: { functions: winPrepass, edges: [], mainModule: MAIN_MODULE },
      reaOverride: {
        procedures: reaWin,
        imageBase: "0x140000000",
        procedureCount: reaWin.length,
        stringCount: 0,
      },
    });

    // One logical for the shared Go symbol, two members (one per binary):
    // the windows unstrip VAs (linux + PE delta) join the windows REA
    // addresses, so both instances land on the same canonical Go key.
    const merged = getLogicalWithMembers(reaDb, "p1", `${MAIN_MODULE}/internal/hash.Hash`);
    expect(merged).not.toBeNull();
    expect(merged?.member_count).toBe(2);
    expect(getLogicalByKey(reaDb, "p1", "main.Hash")).toBeNull();
  });

  test("re-import is idempotent: identical row counts", async () => {
    const first = await importLinux();
    const afterFirst = counts();
    const second = await importLinux();
    const afterSecond = counts();
    expect(afterSecond).toEqual(afterFirst);
    expect(second.instances).toBe(first.instances);
    expect(second.autoResolved).toBe(first.autoResolved);
    // seedCards seam is itself idempotent (own logicals: Hash, Leaf,
    // and the REA-only main.Hash row = 3 logicals × 2 stages already seeded).
    expect(seedCards(reaDb, "p1", config)).toBe(3);
    expect(counts().cards).toBe(afterFirst.cards);
  });
});

describe("client argv construction (no shell strings)", () => {
  test("exec argv carries escalated budgets via -e entries", () => {
    const argv = reaMcpArgv("docker", "rea-agent-ghidra");
    expect(argv.slice(0, 3)).toEqual(["docker", "exec", "-i"]);
    expect(argv).toContain("GHIDRA_HEADLESS_MAXMEM=16G");
    expect(argv).toContain("REA_GHIDRA_STARTUP_TIMEOUT_MS=3600000");
    expect(argv).toContain("REA_MCP_MAX_RESPONSE_BYTES=268435456");
    expect(argv[argv.length - 2]).toBe("rea");
    expect(argv[argv.length - 1]).toBe("mcp");
    expect(reaExecEnvEntries()).toHaveLength(4);
  });

  test("run argv bind-mounts targets read-only with :z (SELinux)", () => {
    const argv = reaRunArgv(
      "docker",
      "img@sha256:abc",
      "rea-agent-ghidra",
      "/host/targets",
      "/host/work",
    );
    expect(argv).toContain("/host/targets:/targets:ro,z");
    expect(argv).toContain("/host/work:/work-rw:z");
    expect(argv).toContain("1000:1000");
  });

  test("logical ids are deterministic", () => {
    // M10 fix: ids are path-safe slugs (the raw-key form broke
    // worktreePathFor for every slashed Go symbol — see importer).
    expect(logicalIdFor("fmt.Sprintf")).toBe("lf:fmt-sprintf-45ab4b9d");
    expect(getProject(reaDb, "p1")?.name).toBe("fixture");
  });
});
