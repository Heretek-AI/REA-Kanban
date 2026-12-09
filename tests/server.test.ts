import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ReaConfig, reaConfigSchema } from "../src/config";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  insertBinary,
  insertCallEdge,
  insertCard,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  insertSymbol,
} from "../src/db/queries";
import { transitionCard } from "../src/scheduler/state-machine";
import { createServer, type ServerHandle } from "../src/server/index";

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
