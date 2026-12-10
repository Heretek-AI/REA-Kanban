import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type loadConfig, PREPASS_PINS, reaConfigSchema } from "../src/config";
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
  fetchDossierEvidence,
  importBinary,
  isAutoResolvable,
  joinStringsByAddress,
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
  sha256OfFile,
  verifyUnstripBin,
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
// PR1 #29: validated config is built INSIDE beforeEach from explicit
// defaults (hermetic — never reads a cwd config at module registration).
let config: ReturnType<typeof loadConfig>;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), "rea-kanban-m3-"));
  reaDb = openDatabase(join(dbDir, "board.db"));
  config = reaConfigSchema.parse({});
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
  test("canonical keys: Go symbol wins; REA-name-only never guess-merges (PR1 #3)", () => {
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
    // PR1 #3: without a proven Go symbol the REA name is display-only —
    // the key is the per-binary instance key, never the shared name.
    expect(canonicalKeyFor("b1", rea, null)).toBe("instance:b1:0x401000");
    expect(canonicalKeyFor("b1", rea, null)).not.toBe(
      canonicalKeyFor("b2", { ...rea, address: "0x1401000" }, null),
    );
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
    // PR1 #30: align REA addresses to the TRUE unstrip VAs (decimal
    // 4198400/4198660/4198860/4199200 = 0x401000/0x401104/0x4011cc/0x401320;
    // the old fixture used 0x4010a4 for Leaf, silently hiding the join).
    const aligned: ReaInstance[] = rea.map((r, i) => {
      const va = [0x401000, 0x401104, 0x4011cc, 0x401320][i];
      return va === undefined
        ? r
        : { ...r, address: `0x${va.toString(16)}`, isExternalPseudo: false };
    });
    const plan = planBinaryMerge("p1", "b-linux", aligned, prepass, edges);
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

    // PR1 #30: prepass Leaf OWNS the REA main.Leaf member — one logical
    // under the Go key, and NO duplicate name-keyed main.Leaf logical.
    const leaf = byKey.get(`${MAIN_MODULE}/internal/hash.Leaf`);
    expect(leaf?.origin).toBe("own");
    expect(leaf?.members).toEqual([{ binaryId: "b-linux", address: "0x401104" }]);
    expect(byKey.has("main.Leaf")).toBe(false);

    // Hash→Leaf internal edge joins on known instance addresses.
    expect(plan.edges.length).toBe(3);
  });
});

describe("importBinary end-to-end (offline overrides)", () => {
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
    // Align REA addresses with TRUE unstrip VAs (PR1 #30: 4198660 = 0x401104).
    const vas = ["0x401000", "0x401104", "0x4011cc", "0x401320"];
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
    // PR1 #30: ALSO align the Windows REA rows to the shifted VAs so the
    // Leaf join is proven on Windows too (fixture REA addrs are spaced
    // 0x100 apart and would otherwise miss the shifted unstrip VAs).
    const winPrepass = prepassFunctionsFromFixture().map((f) => ({
      ...f,
      address: f.address + (0x1400000 - 0x400000),
    }));
    reaWin.forEach((row, i) => {
      const va = winPrepass[i]?.address;
      if (va !== undefined) row.address = `0x${va.toString(16)}`;
    });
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
    // PR1 #30: Windows Leaf join — prepass owns the REA Leaf member on
    // both platforms; no duplicate instance-keyed Leaf logicals.
    const leaf = getLogicalWithMembers(reaDb, "p1", `${MAIN_MODULE}/internal/hash.Leaf`);
    expect(leaf?.member_count).toBe(2);
    expect(getLogicalByKey(reaDb, "p1", "main.Leaf")).toBeNull();
  });

  test("re-import is idempotent: identical row counts", async () => {
    const first = await importLinux();
    const afterFirst = counts();
    const second = await importLinux();
    const afterSecond = counts();
    expect(afterSecond).toEqual(afterFirst);
    expect(second.instances).toBe(first.instances);
    expect(second.autoResolved).toBe(first.autoResolved);
    // seedCards seam is itself idempotent (own logicals: Hash, Leaf =
    // 2 logicals × 2 stages. PR1 #30: the aligned fixture no longer
    // spawns a phantom REA-only main.Hash instance logical; PR1 #3
    // keeps any such row instance-keyed and unmerged.)
    expect(seedCards(reaDb, "p1", config)).toBe(2);
    expect(counts().cards).toBe(afterFirst.cards);
  });

  // PR1 CR2 regression (orchestrator, Major): a later platform import
  // that recovers a prepass signature for a canonical key must NOT
  // downgrade a reviewer-approved agent symbol (source/version/
  // approved_by_card_id preserved verbatim).
  test("agent-approved symbol is not overwritten by prepass upsert (CR2)", async () => {
    await importLinux();
    const stdlib = getLogicalByKey(reaDb, "p1", "fmt.Sprintf");
    expect(stdlib).not.toBeNull();
    const lid = stdlib?.id ?? "";

    // Simulate reviewer approval: agent-sourced symbol v3 w/ approver.
    // FK: approved_by_card_id must reference a real card — use an
    // existing card id from this import (any card proves the FK path;
    // the assertion targets the symbol row, not the card identity).
    const anyCard = reaDb.db.query("SELECT id FROM cards LIMIT 1").get() as { id: string } | null;
    expect(anyCard).not.toBeNull();
    reaDb.db
      .prepare(
        "UPDATE symbols SET source = 'agent', version = 3, canonical_name = 'ReviewedSprintf', " +
          "c_signature = 'int ReviewedSprintf(char *s)', approved_by_card_id = ? " +
          "WHERE logical_function_id = ?",
      )
      .run(anyCard?.id ?? "", lid);

    // Re-import (same binary/platform, identical digest → idempotent path).
    await importLinux();

    const after = reaDb.db
      .query(
        "SELECT canonical_name, c_signature, source, version, approved_by_card_id FROM symbols WHERE logical_function_id = ?",
      )
      .get(lid) as {
      canonical_name: string;
      c_signature: string;
      source: string;
      version: number;
      approved_by_card_id: string | null;
    };
    expect(after.source).toBe("agent");
    expect(after.version).toBe(3);
    expect(after.canonical_name).toBe("ReviewedSprintf");
    expect(after.c_signature).toBe("int ReviewedSprintf(char *s)");
    expect(after.approved_by_card_id).toBe(anyCard?.id ?? "");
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

  test("logical ids are deterministic and project-scoped (PR1 #5)", () => {
    // M10 fix: ids are path-safe slugs (the raw-key form broke
    // worktreePathFor for every slashed Go symbol — see importer).
    // PR1 #5: project-scoped segment — same key, different project →
    // different id (no cross-project PK collision); within a project
    // the id is stable across platforms.
    expect(logicalIdFor("p1", "fmt.Sprintf")).toBe("lf:p1-f64551fc:fmt-sprintf-45ab4b9d");
    expect(logicalIdFor("p2", "fmt.Sprintf")).not.toBe(logicalIdFor("p1", "fmt.Sprintf"));
    expect(logicalIdFor("p1", "fmt.Sprintf")).toBe(logicalIdFor("p1", "fmt.Sprintf"));
    expect(getProject(reaDb, "p1")?.name).toBe("fixture");
  });
});

// ---------------------------------------------------------------------------
// PR1 fix W3 regressions (importer / prepass / config cluster)
// ---------------------------------------------------------------------------

describe("PR1 W3 — evidence at import (#1)", () => {
  test("offline evidence fixture lands on instances; evidence-less re-import preserves it", async () => {
    const evidence = new Map([
      [
        "0x401000",
        {
          decompiledC: "uint64 Hash(s) { return leaf(s); }",
          disassembly: "401000: push rbp",
          stringsJson: '["seed"]',
        },
      ],
    ]);
    const base = {
      prepassOverride: {
        functions: prepassFunctionsFromFixture(),
        edges: prepassEdgesFromFixture(),
        mainModule: MAIN_MODULE,
      },
      reaOverride: {
        procedures: reaRecordsFromFixture("rea-list-procedures-linux.json").map((r) => ({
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
        })),
        imageBase: "0x400000",
        procedureCount: 5,
        stringCount: 0,
      },
    };
    await importBinary(reaDb, config, "p1", binaryPath, "linux-amd64", {
      ...base,
      reaOverride: { ...base.reaOverride, evidenceByAddress: evidence },
    });
    const row1 = reaDb.db
      .prepare(
        "SELECT decompiled_c, disassembly, strings_json FROM function_instances WHERE address = '0x401000'",
      )
      .get() as { decompiled_c: string; disassembly: string; strings_json: string };
    expect(row1.decompiled_c).toContain("Hash(s)");
    expect(row1.disassembly).toContain("push rbp");
    expect(row1.strings_json).toBe('["seed"]');

    // Re-import with NO evidence fixture: stored evidence must survive.
    await importBinary(reaDb, config, "p1", binaryPath, "linux-amd64", base);
    const row2 = reaDb.db
      .prepare(
        "SELECT decompiled_c, disassembly, strings_json FROM function_instances WHERE address = '0x401000'",
      )
      .get() as { decompiled_c: string; disassembly: string; strings_json: string };
    expect(row2).toEqual(row1);
  });

  test("joinStringsByAddress groups + sorts per address", () => {
    const joined = joinStringsByAddress([
      { address: "0x401000", value: "b" },
      { address: "0X401000", value: "a" },
      { address: "0x401000", value: "a" },
      { address: "0x402000", value: "z" },
    ]);
    expect(joined.get("0x401000")).toBe('["a","b"]');
    expect(joined.get("0x402000")).toBe('["z"]');
  });

  test("fetchDossierEvidence maps complete dossiers; per-function failure recorded, batch continues", async () => {
    const fakeClient = {
      callTool: async (_name: string, args: Record<string, unknown>) => {
        if (args.procedure === "0xbad000") throw new Error("boom");
        return {
          normalized_result: {
            procedure: { address: args.procedure, name: "f" },
            pseudocode: "int f(void) { return 1; }",
            assembly: ["401000: ret"],
          },
        };
      },
    };
    const progress: Array<[number, number]> = [];
    const { evidence, report } = await fetchDossierEvidence(
      fakeClient as never,
      ["0x401000", "0xbad000"],
      { onProgress: (done, total) => progress.push([done, total]) },
    );
    expect(evidence.get("0x401000")?.decompiledC).toContain("return 1");
    expect(evidence.get("0x401000")?.disassembly).toBe("401000: ret");
    expect(report.fetched).toBe(1);
    expect(report.failures).toEqual([{ address: "0xbad000", error: "boom" }]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});

describe("PR1 W3 — binary slot integrity (#4)", () => {
  test("different-bytes re-import into occupied (project, platform) rejects typed error", async () => {
    const mk = (bytes: string) => {
      const p = join(dbDir, `slot-${bytes}.bin`);
      writeFileSync(p, bytes);
      return p;
    };
    const overrides = () => ({
      prepassOverride: {
        functions: prepassFunctionsFromFixture(),
        edges: prepassEdgesFromFixture(),
        mainModule: MAIN_MODULE,
      },
      reaOverride: {
        procedures: reaRecordsFromFixture("rea-list-procedures-linux.json").map((r) => ({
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
        })),
        imageBase: "0x400000",
        procedureCount: 5,
        stringCount: 0,
      },
    });
    await importBinary(reaDb, config, "p1", mk("original-bytes"), "linux-amd64", overrides());
    // Identical bytes = idempotent OK.
    await importBinary(reaDb, config, "p1", mk("original-bytes"), "linux-amd64", overrides());
    // Different bytes under the same slot = typed reject (no silent merge).
    await expect(
      importBinary(reaDb, config, "p1", mk("tampered-bytes"), "linux-amd64", overrides()),
    ).rejects.toThrow(/sha256 mismatch.*linux-amd64/);
  });
});

describe("PR1 W3 — prepass pin + boundary (#8/#10) + config (#11)", () => {
  test("verifyUnstripBin rejects a non-pin file on EVERY path (env-style path)", () => {
    const fakeBin = join(dbDir, "unstrip-fake");
    writeFileSync(fakeBin, "#!/bin/sh\necho fake\n");
    expect(sha256OfFile(fakeBin)).not.toBe(PREPASS_PINS.unstrip.binarySha256);
    expect(() => verifyUnstripBin(fakeBin)).toThrow(/checksum mismatch/);
    expect(() => verifyUnstripBin("definitely-not-on-path-xyz")).toThrow(/not resolvable/);
  });

  test("mainModule boundary: sibling module app.extra is NOT own (PR1 #10)", () => {
    expect(classifyOrigin("app.extra.Run", "app")).toBe("vendor");
    expect(classifyOrigin("app.Run", "app")).toBe("own");
    expect(classifyOrigin("app/sub.Run", "app")).toBe("own");
    expect(classifyOrigin("app", "app")).toBe("own");
  });

  test('config rejects prepassTool "goresym" until an adapter exists (PR1 #11)', () => {
    expect(() => reaConfigSchema.parse({ prepassTool: "goresym" })).toThrow(/goresym/);
    expect(reaConfigSchema.parse({}).prepassTool).toBe("unstrip");
    expect(PREPASS_PINS.goresym.binarySha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
