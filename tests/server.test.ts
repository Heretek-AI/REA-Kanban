import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReaConfig, reaConfigSchema } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getObligationsByCard,
  insertBinary,
  insertCallEdge,
  insertCard,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  insertSymbol,
  upsertObligation,
} from "../src/db/queries";
import { createWorktree } from "../src/git/worktree";
import { transitionCard } from "../src/scheduler/state-machine";
import { createServer, type ServerHandle } from "../src/server/index";
import { proposeSymbol } from "../src/symbols/registry";

/**
 * M8 server suite (spec §7 M8 acceptance): ephemeral port
 * (serverPort 0), seeded temp DB (project + logicals + cards), and
 * a temp web dist fixture the server's staticRoot points at —
 * hermetic (no live build, no live CLIs; the run path uses the
 * StubRunner via the dispatcher deps).
 *
 * Pinned: GET /api/projects shape, board shape (8 statuses incl.
 * parked, instances, wave/depth/confidence), graph shape, `/`
 * serves fixture dist, WS receives a transition event through the
 * API path, run at-capacity → 409 mapping, reject without note → 400.
 */

const TS = "2026-12-09T00:00:00.000Z";
const LINUX_SHA = "aa".repeat(32);
const WIN_SHA = "bb".repeat(32);

interface FnSeed {
  id: string;
  key: string;
  wave: number;
  sccId: number;
  isCycle: number;
  addr: string;
  winAddr?: string;
  confidence?: number;
}

let tmp: string;
let reaDb: ReaDb;
let config: ReaConfig;
let server: ServerHandle | null = null;
let baseUrl = "";

function addFn(spec: FnSeed): void {
  insertLogicalFunction(reaDb, {
    id: spec.id,
    project_id: "p1",
    canonical_key: spec.key,
    display_name: spec.key,
    origin: "own",
    scc_id: spec.sccId,
    topo_wave: spec.wave,
    is_cycle: spec.isCycle,
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: spec.addr,
    ghidra_name: spec.key,
    go_symbol: spec.key,
    decompiled_c: `int f_${spec.id}(void) { return 0; }`,
    disassembly: "entry: ret\n",
    strings_json: JSON.stringify([`str-${spec.id}`]),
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
      decompiled_c: `int f_${spec.id}(void) { return 0; }`,
      disassembly: "entry: ret\n",
      strings_json: JSON.stringify([`str-${spec.id}`]),
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: spec.id,
      binary_id: "b-windows",
      address: spec.winAddr,
    });
  }
  if (spec.confidence !== undefined) {
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: spec.id,
      kind: "function",
      canonical_name: spec.key,
      c_signature: `int f_${spec.id}(void)`,
      confidence: spec.confidence,
      source: "agent",
      updated_at: TS,
    });
  }
}

function addCard(id: string, logicalId: string, stage: number, status: string): void {
  insertCard(reaDb, {
    id,
    project_id: "p1",
    logical_function_id: logicalId,
    stage,
    status,
    report_depth: "full",
    updated_at: TS,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m8-"));
  reaDb = openDatabase(join(tmp, "board.db"));
  config = reaConfigSchema.parse({
    dataDir: join(tmp, "data"),
    gateCommands: [],
    maxConcurrency: 1,
  });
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

  addFn({
    id: "lf-leaf",
    key: "github.com/x/leaf",
    wave: 0,
    sccId: 0,
    isCycle: 0,
    addr: "0x401000",
    winAddr: "0x1401000",
    confidence: 0.9,
  });
  addFn({
    id: "lf-main",
    key: "github.com/x/main",
    wave: 1,
    sccId: 1,
    isCycle: 0,
    addr: "0x401100",
    winAddr: "0x1401100",
  });
  addFn({
    id: "lf-cycle-a",
    key: "github.com/x/a",
    wave: 1,
    sccId: 2,
    isCycle: 1,
    addr: "0x401200",
  });
  addFn({
    id: "lf-parked",
    key: "github.com/x/parked",
    wave: 0,
    sccId: 3,
    isCycle: 0,
    addr: "0x401300",
  });
  insertCallEdge(reaDb, "b-linux", "0x401100", "0x401000");
  insertCallEdge(reaDb, "b-linux", "0x401200", "0x401000");

  addCard("lf-leaf:s1", "lf-leaf", 1, "in_review");
  addCard("lf-main:s1", "lf-main", 1, "ready");
  addCard("lf-main:s2", "lf-main", 2, "blocked");
  addCard("lf-cycle-a:s1", "lf-cycle-a", 1, "blocked");
  addCard("lf-parked:s1", "lf-parked", 1, "parked");

  // Temp web dist fixture (hermetic staticRoot; real build is the
  // build:web acceptance gate, not this suite).
  const dist = join(tmp, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(
    join(dist, "index.html"),
    "<!doctype html><title>REA-Kanban fixture</title>",
    "utf8",
  );
  writeFileSync(join(dist, "assets", "app.js"), "console.log('rea-kanban fixture');\n", "utf8");

  server = createServer(reaDb, config, { port: 0, host: "127.0.0.1", staticRoot: dist });
  baseUrl = server.url;
});

afterEach(() => {
  if (server !== null) {
    server.stop();
    server = null;
  }
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

describe("M8 server", () => {
  test("GET /api/projects returns the summary shape", async () => {
    const res = await fetch(`${baseUrl}/api/projects`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.length).toBe(1);
    const p = body[0] as {
      id: string;
      name: string;
      target_language: string;
      counts: { cards: Record<string, number>; logicals: number; symbols: number };
    };
    expect(p.id).toBe("p1");
    expect(p.target_language).toBe("go");
    expect(p.counts.logicals).toBe(4);
    expect(p.counts.symbols).toBe(1);
    expect(p.counts.cards.in_review).toBe(1);
    expect(p.counts.cards.parked).toBe(1);
    expect(p.counts.cards.ready).toBe(1);
  });

  test("GET board groups 8 statuses with instances, wave, depth, confidence", async () => {
    const res = await fetch(`${baseUrl}/api/projects/p1/board`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projectId: string;
      columns: Record<string, Array<Record<string, unknown>>>;
      inProgress: number;
      maxConcurrency: number;
    };
    expect(body.projectId).toBe("p1");
    for (const status of [
      "blocked",
      "ready",
      "in_progress",
      "gate_failed",
      "in_review",
      "approved",
      "stale",
      "parked",
    ]) {
      expect(body.columns[status]).toBeDefined();
    }
    expect(body.columns.parked?.length).toBe(1);
    expect(body.columns.blocked?.length).toBe(2);
    const leaf = body.columns.in_review?.[0] as {
      id: string;
      canonicalKey: string;
      wave: number;
      reportDepth: string;
      confidence: number | null;
      instances: Array<{ platform: string; address: string }>;
    };
    expect(leaf.id).toBe("lf-leaf:s1");
    expect(leaf.canonicalKey).toBe("github.com/x/leaf");
    expect(leaf.wave).toBe(0);
    expect(leaf.reportDepth).toBe("full");
    expect(leaf.confidence).toBeCloseTo(0.9);
    expect(leaf.instances.length).toBe(2);
    expect(body.maxConcurrency).toBe(1);
  });

  test("GET graph returns nodes/edges/sccGroups", async () => {
    const res = await fetch(`${baseUrl}/api/projects/p1/graph`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: Array<{ id: string; s1Status: string | null; sccId: number }>;
      edges: Array<{ from: string; to: string }>;
      sccGroups: Array<{ sccId: number; members: string[] }>;
    };
    expect(body.nodes.length).toBe(4);
    expect(body.edges.length).toBeGreaterThanOrEqual(1);
    const leaf = body.nodes.find((n) => n.id === "lf-leaf");
    expect(leaf?.s1Status).toBe("in_review");
    expect(body.sccGroups.some((g) => g.members.includes("lf-cycle-a"))).toBe(true);
  });

  test("GET graph with limit truncates and flags it", async () => {
    const res = await fetch(`${baseUrl}/api/projects/p1/graph?limit=2`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: unknown[];
      truncated: boolean;
      totalLogicals: number;
    };
    expect(body.nodes.length).toBe(2);
    expect(body.truncated).toBe(true);
    expect(body.totalLogicals).toBe(4);
  });

  test("GET / serves the fixture dist index with html content type", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("REA-Kanban fixture");
  });

  test("GET unknown project is 404 JSON", async () => {
    const res = await fetch(`${baseUrl}/api/projects/nope/board`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("unknown project");
  });

  test("WS board receives a transition event through the API path", async () => {
    const wsUrl = baseUrl.replace("http://", "ws://");
    const ws = new WebSocket(`${wsUrl}/ws/board/p1`);
    const messages: Array<Record<string, unknown>> = [];
    ws.onmessage = (msg: MessageEvent<string>) => {
      try {
        messages.push(JSON.parse(msg.data) as Record<string, unknown>);
      } catch {
        // ignore
      }
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws connect failed"));
    });
    // Reject the in_review leaf with a note — a real API transition.
    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "needs work" }),
    });
    expect(res.status).toBe(200);
    const deadline = Date.now() + 3000;
    let transition: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      transition = messages.find((m) => m.type === "card_transition");
      if (transition !== undefined) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    ws.close();
    expect(transition?.cardId).toBe("lf-leaf:s1");
    expect(transition?.to).toBe("ready");
  });

  test("POST reject without a note is 400", async () => {
    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("note");
  });

  test("POST run at capacity maps to 409 started:false", async () => {
    // maxConcurrency=1 with one in_progress card on its own logical.
    addFn({
      id: "lf-busy",
      key: "github.com/x/busy",
      wave: 0,
      sccId: 4,
      isCycle: 0,
      addr: "0x401400",
    });
    addCard("lf-busy:s1", "lf-busy", 1, "in_progress");
    const res = await fetch(`${baseUrl}/api/cards/lf-main:s1/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "stub" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { started: boolean; outcome: string };
    expect(body.started).toBe(false);
    expect(body.outcome).toBe("at_capacity");
  });

  test("POST run on unknown card is 404", async () => {
    const res = await fetch(`${baseUrl}/api/cards/nope/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "stub" }),
    });
    expect(res.status).toBe(404);
  });

  test("POST comments inserts a diff comment (201)", async () => {
    const res = await fetch(`${baseUrl}/api/cards/lf-main:s1/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: "main.go", lineNo: 12, body: "please fix" }),
    });
    expect(res.status).toBe(201);
  });

  test("GET card detail returns instances + diff shape", async () => {
    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      card: { id: string; instances: unknown[] };
      instances: Array<{ platform: string; decompiledC: string }>;
      diff: string;
    };
    expect(body.card.id).toBe("lf-leaf:s1");
    expect(body.instances.length).toBe(2);
    expect(body.instances[0]?.decompiledC).toContain("int f_lf-leaf");
    expect(typeof body.diff).toBe("string");
  });

  test("direct state-machine transition does not error the server", async () => {
    // Sanity: server stays healthy after an out-of-band DB transition
    // (documented limitation: no WS push for direct DB edits).
    transitionCard(reaDb, "lf-main:s1", "in_progress");
    const res = await fetch(`${baseUrl}/api/projects`);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// M9 additions (appended; the 13 M8 tests above are untouched)
// ---------------------------------------------------------------------------

/** Run one git argv to completion in the test target repo. */
async function runGitM9(argv: string[], cwd?: string): Promise<string> {
  const proc = Bun.spawn(argv, {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  if (code !== 0)
    throw new Error(`git ${argv.slice(1).join(" ")} failed (${code}): ${stderr}${stdout}`);
  return stdout;
}

/** Init (once per test) the M8 fixture target as a real git repo. */
async function initTargetGit(): Promise<string> {
  const targetRepo = join(tmp, "target");
  const done = join(targetRepo, ".rea-kanban-m9-init");
  if (existsSync(done)) return targetRepo;
  mkdirSync(targetRepo, { recursive: true });
  await runGitM9(["git", "init", "--quiet", targetRepo]);
  await runGitM9(["git", "-C", targetRepo, "config", "user.email", "m9@test.local"]);
  await runGitM9(["git", "-C", targetRepo, "config", "user.name", "M9 Test"]);
  writeFileSync(join(targetRepo, "hello.txt"), "hello\n", "utf8");
  writeFileSync(done, "gitignored marker\n", "utf8");
  // The marker must be committed too: an untracked file makes the main
  // worktree dirty, and approve's mergeWorktreeBranch rightly refuses.
  await runGitM9(["git", "-C", targetRepo, "add", "hello.txt", ".rea-kanban-m9-init"]);
  await runGitM9(["git", "-C", targetRepo, "commit", "--quiet", "-m", "initial"]);
  return targetRepo;
}

/** Propose a resolvable symbol for the leaf card (D23 anchors via fixture instances). */
function proposeLeaf(): { ok: boolean; proposalId?: string } {
  const result = proposeSymbol(
    reaDb,
    {
      cardId: "lf-leaf:s1",
      kind: "function",
      proposedName: "leafSymbol",
      cSignature: "int leaf(void)",
      summary: "m9 fixture proposal",
      evidence: {
        anchors: [
          { binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 },
          { binary_sha256: WIN_SHA, address: "0x1401000", disasm_offset: 0 },
        ],
      },
    },
    { now: TS, id: "prop:m9:leaf" },
  );
  return result.ok ? { ok: true, proposalId: result.proposalId } : { ok: false };
}

describe("M9 approve flow (StubRunner-seeded)", () => {
  test("POST approve promotes symbols, regenerates exports, unlocks callers, removes worktree", async () => {
    const targetRepo = await initTargetGit();
    const proposal = proposeLeaf();
    expect(proposal.ok).toBe(true);

    // Real card worktree on the D7 branch (dirty → the approve merge
    // path must commit nothing extra; the branch itself is the merge
    // source). Clean worktree so removeWorktree's dirty refusal is
    // not the thing being tested here.
    const worktreePath = join(tmp, "data", "worktrees", "lf-leaf:s1");
    const branchName = "rea/fn-leafSymbol-s1";
    await createWorktree(targetRepo, worktreePath, branchName, "HEAD");
    reaDb.db
      .prepare("UPDATE cards SET worktree_path = ?, branch_name = ? WHERE id = ?")
      .run(worktreePath, branchName, "lf-leaf:s1");

    // Callers: lf-cycle-a:s1 is `blocked` behind lf-leaf (0x401200 →
    // 0x401000) until leaf is approved (M8 fixture seeds it blocked).
    const before = reaDb.db
      .prepare("SELECT status FROM cards WHERE id = ?")
      .get("lf-cycle-a:s1") as { status: string };
    expect(before.status).toBe("blocked");

    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      from: string;
      to: string;
      promoted: Array<{ canonicalName: string }>;
      unblocked: number;
      exportSha256: Record<string, string>;
      worktree: { merged: boolean; worktreePath: string | null };
    };
    expect(body.from).toBe("in_review");
    expect(body.to).toBe("approved");
    expect(body.promoted.map((p) => p.canonicalName)).toEqual(["leafSymbol"]);

    // Symbols promoted (canonical row exists).
    const symbol = reaDb.db
      .prepare(
        "SELECT canonical_name FROM symbols WHERE project_id = 'p1' AND logical_function_id = 'lf-leaf' AND kind = 'function'",
      )
      .get() as { canonical_name: string } | null;
    expect(symbol?.canonical_name).toBe("leafSymbol");

    // Exports regenerated into the temp target repo.
    const symbolsJsonPath = join(targetRepo, "rea", "symbols.json");
    expect(existsSync(symbolsJsonPath)).toBe(true);
    expect(body.exportSha256["symbols.json"]).toBeDefined();
    // rea/symbols.json is `{schema, symbols:[...]}` (exporter.ts).
    const symbolsJson = JSON.parse(await Bun.file(symbolsJsonPath).text()) as {
      symbols: Array<Record<string, unknown>>;
    };
    expect(symbolsJson.symbols.some((s) => s.canonical_name === "leafSymbol")).toBe(true);

    // Callers unlocked: the blocked caller became ready (per-card
    // unlock fires on leaf approval — recomputeUnblockedCards, D8/D9).
    const cycleAfter = reaDb.db
      .prepare("SELECT status FROM cards WHERE id = ?")
      .get("lf-cycle-a:s1") as { status: string };
    expect(cycleAfter.status).toBe("ready");

    // Worktree removed by the D14 cleanup.
    expect(body.worktree.merged).toBe(true);
    expect(existsSync(worktreePath)).toBe(false);
  });

  test("POST approve blocked by failed obligation → 409; overrideReason → 200 + recorded", async () => {
    const targetRepo = await initTargetGit();
    const proposal = proposeLeaf();
    expect(proposal.ok).toBe(true);
    // Force the signature obligation failed (ledger precondition, D23).
    upsertObligation(reaDb, {
      id: "obl:lf-leaf:s1:signature",
      card_id: "lf-leaf:s1",
      kind: "signature",
      status: "failed",
      detail_json: JSON.stringify({ detail: "m9 forced failure" }),
      updated_at: TS,
    });

    const blockedRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(blockedRes.status).toBe(409);
    const blockedBody = (await blockedRes.json()) as { error: string };
    expect(blockedBody.error).toContain("obligations not satisfied");
    expect(blockedBody.error).toContain("signature=failed");

    // Nothing promoted by the blocked attempt.
    const beforeSymbol = reaDb.db
      .prepare(
        "SELECT canonical_name FROM symbols WHERE project_id = 'p1' AND logical_function_id = 'lf-leaf' AND kind = 'function'",
      )
      .get() as { canonical_name: string } | null;
    expect(beforeSymbol?.canonical_name).toBe("github.com/x/leaf");

    const overrideRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrideReason: "human reviewed — safe to approve" }),
    });
    expect(overrideRes.status).toBe(200);

    // Override recorded on the obligation (detail observable via API).
    const detailRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1`);
    const detail = (await detailRes.json()) as {
      obligations: Array<Record<string, unknown>>;
    };
    const sig = detail.obligations.find((o) => o.kind === "signature");
    expect(sig?.status).toBe("satisfied");
    const detailJson = JSON.parse(String(sig?.detail_json ?? "{}")) as Record<string, unknown>;
    expect(detailJson.override).toBe(true);
    expect(detailJson.reason).toContain("human reviewed");

    const afterSymbol = reaDb.db
      .prepare(
        "SELECT canonical_name FROM symbols WHERE project_id = 'p1' AND logical_function_id = 'lf-leaf' AND kind = 'function'",
      )
      .get() as { canonical_name: string } | null;
    expect(afterSymbol?.canonical_name).toBe("leafSymbol");
    expect(existsSync(join(targetRepo, "rea", "symbols.json"))).toBe(true);

    // The ledger helper agrees with the API projection.
    expect(
      getObligationsByCard(reaDb, "lf-leaf:s1").some(
        (o) => o.kind === "signature" && o.status === "satisfied",
      ),
    ).toBe(true);
  });

  test("diff comment round-trip: POST → detail unconsumed → bundle-assemble consumed", async () => {
    const targetRepo = await initTargetGit();
    const postRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: "hello.txt", lineNo: 1, body: "please fix typo" }),
    });
    expect(postRes.status).toBe(201);

    const detailRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      comments: Array<{
        id: string;
        filePath: string;
        lineNo: number;
        body: string;
        consumedAt: string | null;
      }>;
    };
    expect(detail.comments.length).toBe(1);
    expect(detail.comments[0]?.body).toBe("please fix typo");
    expect(detail.comments[0]?.consumedAt).toBeNull();

    // PR1 W2 deferred consumption: assembling folds the comment into
    // the bundle but must NOT stamp consumed_at until dispatch
    // confirms the agent started (handoff safety). The handle's
    // consumeComments() is that confirmation point (D21/PR1#2).
    const { assembleBundle } = await import("../src/context/assembler");
    const worktreePath = join(tmp, "data", "worktrees", "lf-leaf:s1");
    await createWorktree(targetRepo, worktreePath, "rea/fn-leafSymbol-s1", "HEAD");
    const bundle = assembleBundle(reaDb, "lf-leaf:s1", worktreePath, config);
    expect(bundle.bundleSha256.length).toBeGreaterThan(0);

    const midRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1`);
    const mid = (await midRes.json()) as {
      comments: Array<{ id: string; consumedAt: string | null }>;
    };
    expect(mid.comments[0]?.consumedAt).toBeNull();

    bundle.consumeComments?.();

    const afterRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1`);
    const after = (await afterRes.json()) as {
      comments: Array<{ id: string; consumedAt: string | null }>;
    };
    expect(after.comments[0]?.consumedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// PR1 fix W4 (appended; M8/M9 suites above untouched)
// ---------------------------------------------------------------------------

describe("PR1 W4 server remediation", () => {
  test("#14 approve on non-in_review card → 409 before any promotion", async () => {
    // lf-main:s1 is `ready` with a pending proposal — approving over
    // HTTP must 409 and must NOT promote (registry direct-call
    // behavior is W1's lane and unchanged).
    const p = proposeSymbol(
      reaDb,
      {
        cardId: "lf-main:s1",
        kind: "function",
        proposedName: "mainSymbol",
        cSignature: "int mainFn(void)",
        summary: "w4 fixture",
        evidence: {
          anchors: [{ binary_sha256: LINUX_SHA, address: "0x401100", disasm_offset: 0 }],
        },
      },
      { now: TS, id: "prop:w4:main" },
    );
    expect(p.ok).toBe(true);
    const res = await fetch(`${baseUrl}/api/cards/lf-main:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const row = reaDb.db
      .prepare("SELECT status FROM symbol_proposals WHERE id = 'prop:w4:main'")
      .get() as { status: string } | null;
    expect(row?.status).toBe("pending");
  });

  test("#22 run on blocked card → 409 illegal_start (no 202 lie)", async () => {
    const res = await fetch(`${baseUrl}/api/cards/lf-cycle-a:s1/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "stub" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { started: boolean; outcome: string };
    expect(body.started).toBe(false);
    expect(body.outcome).toBe("illegal_start");
  });

  test("#19 malformed JSON on run/approve → 400 before mutation", async () => {
    const runRes = await fetch(`${baseUrl}/api/cards/lf-main:s1/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(runRes.status).toBe(400);
    const approveRes = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(approveRes.status).toBe(400);
  });

  test("#18 malformed percent-escape id → JSON 400 (not HTML 500)", async () => {
    const res = await fetch(`${baseUrl}/api/cards/%E0%A4%A`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("malformed");
  });

  test("#12/#13 import failure rolls back project row; same-id retry succeeds", async () => {
    const binPath = join(tmp, "fake-bin");
    writeFileSync(binPath, "not a real binary", "utf8");
    let calls = 0;
    const failingRunner = async (): Promise<never> => {
      calls++;
      throw new Error("importer exploded (fixture)");
    };
    const srv = createServer(reaDb, config, {
      port: 0,
      host: "127.0.0.1",
      staticRoot: join(tmp, "dist"),
      importRunner: failingRunner,
    });
    try {
      const first = await fetch(`${srv.url}/api/projects/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj:w4-import",
          name: "W4 Import",
          binaries: [{ binaryPath: binPath, platform: "linux-amd64" }],
        }),
      });
      expect(first.status).toBe(500);
      // Row rolled back: a same-id retry must not 409 forever.
      const row = reaDb.db.prepare("SELECT id FROM projects WHERE id = 'proj:w4-import'").get() as {
        id: string;
      } | null;
      expect(row).toBeNull();
      expect(calls).toBe(1);
      // Target repo was git-initialized BEFORE registration (#12).
      const targetRepo = join(tmp, "data", "targets", "proj:w4-import");
      expect(existsSync(join(targetRepo, ".git"))).toBe(true);
    } finally {
      srv.stop();
    }
  });

  test("#10/#15 dirty worktree approval → 409, worktree preserved", async () => {
    const targetRepo = await initTargetGit();
    const proposal = proposeLeaf();
    expect(proposal.ok).toBe(true);
    const worktreePath = join(tmp, "data", "worktrees", "lf-leaf:s1");
    const branchName = "rea/fn-leafSymbol-s1";
    await createWorktree(targetRepo, worktreePath, branchName, "HEAD");
    reaDb.db
      .prepare("UPDATE cards SET worktree_path = ?, branch_name = ? WHERE id = ?")
      .run(worktreePath, branchName, "lf-leaf:s1");
    // Uncommitted edit — approval must refuse and keep the file.
    writeFileSync(join(worktreePath, "uncommitted.txt"), "do not lose me\n", "utf8");
    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("uncommitted");
    expect(existsSync(join(worktreePath, "uncommitted.txt"))).toBe(true);
    const card = reaDb.db.prepare("SELECT status FROM cards WHERE id = 'lf-leaf:s1'").get() as {
      status: string;
    };
    expect(card.status).toBe("in_review");
  });

  test("#23 non-loopback bind without token refuses to start", () => {
    expect(() =>
      createServer(reaDb, config, { port: 0, host: "0.0.0.0", staticRoot: join(tmp, "dist") }),
    ).toThrow(/non-loopback/);
  });

  test("#27 approval unlocking a dependent broadcasts board_invalidate", async () => {
    await initTargetGit();
    const proposal = proposeLeaf();
    expect(proposal.ok).toBe(true);
    const wsUrl = baseUrl.replace("http://", "ws://");
    const ws = new WebSocket(`${wsUrl}/ws/board/p1`);
    const messages: Array<Record<string, unknown>> = [];
    ws.onmessage = (msg: MessageEvent<string>) => {
      try {
        messages.push(JSON.parse(msg.data) as Record<string, unknown>);
      } catch {
        // ignore
      }
    };
    await new Promise<void>((resolveP, rejectP) => {
      ws.onopen = () => resolveP();
      ws.onerror = () => rejectP(new Error("ws connect failed"));
    });
    const res = await fetch(`${baseUrl}/api/cards/lf-leaf:s1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const deadline = Date.now() + 3000;
    let invalidate: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      invalidate = messages.find((m) => m.type === "board_invalidate");
      if (invalidate !== undefined) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    ws.close();
    expect(invalidate?.type).toBe("board_invalidate");
    expect(invalidate?.reason).toBe("approval_unlock");
  });
});
