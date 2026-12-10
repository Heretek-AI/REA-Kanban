import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeRunner, claudeArgv } from "../src/agents/claude";
import { ensureWorktreeHooks, fleetHookSettingsText } from "../src/agents/hook-injector";
import { OpencodeRunner, opencodeArgv } from "../src/agents/opencode";
import { ReplayRunner, recordRun, replayPathFor } from "../src/agents/replay";
import { normalizeClaudeLine, normalizeOpencodeLine } from "../src/agents/shared";
import { StubRunner, stubAnchorsFromInstances, stubNameFromCanonicalKey } from "../src/agents/stub";
import type { AgentEvent } from "../src/agents/types";
import { loadConfig } from "../src/config";
import { assembleBundle } from "../src/context/assembler";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  insertBinary,
  insertCard,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
  listPendingProposalsByCard,
} from "../src/db/queries";

/**
 * M6 agents suite (spec §7 M6 acceptance): NDJSON parsing against BOTH
 * captured M0 Spike E fixtures (event counts/types match fixture
 * lines), §5.3 argv traps pinned, StubRunner end-to-end (assemble
 * bundle in temp worktree → stub proposes → registry accepts with
 * resolvable anchors), determinism (two stub runs → identical
 * proposal), timeout/abort with a fake slow runner (**no real CLI in
 * CI** — live smoke is manual-only per D20, recorded NOT VERIFIED if
 * skipped), hook injector (settings.local.json only, idempotent,
 * never clobbers; fleet settings.json untouched), and ReplayRunner
 * (record → replay identical events; missing → error, never live).
 */

const TS = "2026-12-09T00:00:00.000Z";
const LINUX_SHA = "aa".repeat(32);
const WIN_SHA = "bb".repeat(32);

/** Read a fixture file's non-empty lines. */
function fixtureLines(rel: string): string[] {
  const path = join(import.meta.dir, "fixtures", rel);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);
}

/** Normalize every fixture line through a normalizer (test helper). */
function normalizeAll(
  lines: string[],
  normalize: (line: { parsed: unknown } | { text: string }) => AgentEvent[],
): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const line of lines) {
    let parsed: { parsed: unknown } | { text: string };
    try {
      parsed = { parsed: JSON.parse(line) as unknown };
    } catch {
      parsed = { text: line };
    }
    out.push(...normalize(parsed));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fixture NDJSON parsing (M0 Spike E shapes ONLY)
// ---------------------------------------------------------------------------

describe("NDJSON normalization against captured fixtures", () => {
  test("opencode fixture (3 lines): step_start + text(ok) + done(usage,cost)", () => {
    const lines = fixtureLines("opencode-sample.ndjson");
    expect(lines.length).toBe(3);
    const events = normalizeAll(lines, normalizeOpencodeLine);
    expect(events.map((e) => e.type)).toEqual(["step_start", "text", "done"]);
    const textEv = events[1] as Extract<AgentEvent, { type: "text" }>;
    expect(textEv.text).toBe("ok");
    const done = events[2] as Extract<AgentEvent, { type: "done" }>;
    expect(done.reason).toBe("stop");
    expect(done.usage).toEqual({
      inputTokens: 31862,
      outputTokens: 10,
      reasoningTokens: 55,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(done.costUsd).toBeCloseTo(0.00225309);
  });

  test("claude fixture (11 lines): 8 hook lines dropped, init kept, text(ok) + done", () => {
    const lines = fixtureLines("claude-sample.ndjson");
    expect(lines.length).toBe(11);
    const events = normalizeAll(lines, normalizeClaudeLine);
    // 4×hook_started + 4×hook_response dropped (0 events); init → system;
    // assistant text → text; result success → done.
    expect(events.map((e) => e.type)).toEqual(["system", "text", "done"]);
    const textEv = events.find((e) => e.type === "text") as Extract<AgentEvent, { type: "text" }>;
    expect(textEv.text).toBe("ok");
    const done = events.find((e) => e.type === "done") as Extract<AgentEvent, { type: "done" }>;
    expect(done.usage?.inputTokens).toBe(31131);
    expect(done.usage?.outputTokens).toBe(23);
    // The fixture's result text ("ok") must NOT be re-emitted as text.
    const texts = events.filter((e) => e.type === "text");
    expect(texts.length).toBe(1);
  });

  test("claude synthetic tool_use/tool_result blocks map through (unseen in fixture)", () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false }],
        },
      }),
    ];
    const events = normalizeAll(lines, normalizeClaudeLine);
    expect(events.map((e) => e.type)).toEqual(["tool_use", "tool_result"]);
    const tu = events[0] as Extract<AgentEvent, { type: "tool_use" }>;
    expect(tu.name).toBe("Bash");
    expect(tu.input).toEqual({ command: "ls" });
  });

  test("claude result is_error:true → error(infra); garbage line → system", () => {
    const errLines = [
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "boom",
      }),
    ];
    const events = normalizeAll(errLines, normalizeClaudeLine);
    expect(events).toEqual([
      { type: "error", message: "claude result error: boom", failureClass: "infra" },
    ]);
    const garbage = normalizeAll(["not json at all"], normalizeOpencodeLine);
    expect(garbage[0]?.type).toBe("system");
  });
});

// ---------------------------------------------------------------------------
// §5.3 argv traps (pinned shapes)
// ---------------------------------------------------------------------------

describe("argv contract (§5.3 traps)", () => {
  test("opencode: [opencode run --format json prompt]; NEVER --command", () => {
    const argv = opencodeArgv({ prompt: "reply ok", cwd: "/tmp/x" });
    expect(argv).toEqual(["opencode", "run", "--format", "json", "reply ok"]);
    expect(argv).not.toContain("--command");
    const withAttach = opencodeArgv({ prompt: "p", cwd: "/tmp/x" }, "http://127.0.0.1:4096");
    expect(withAttach).toEqual([
      "opencode",
      "run",
      "--format",
      "json",
      "--attach",
      "http://127.0.0.1:4096",
      "p",
    ]);
    expect(withAttach).not.toContain("--command");
  });

  test("claude: --verbose REQUIRED with stream-json + acceptEdits", () => {
    const argv = claudeArgv({ prompt: "reply ok", cwd: "/tmp/x" });
    expect(argv).toEqual([
      "claude",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "reply ok",
    ]);
    expect(argv).toContain("--verbose");
  });
});

// ---------------------------------------------------------------------------
// StubRunner end-to-end + determinism (board seeded like M5 suites)
// ---------------------------------------------------------------------------

let tmp: string;
let reaDb: ReaDb;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m6stub-"));
  reaDb = openDatabase(join(tmp, "board.db"));
});

afterEach(() => {
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

/** Seed p1 + one logical + stage-1 card; create a real worktree dir. */
function seedBoard(stage = 1): { cardId: string; worktreePath: string } {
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
  insertCard(reaDb, {
    id: `lf-1:s${stage}`,
    project_id: "p1",
    logical_function_id: "lf-1",
    stage,
    status: "ready",
    updated_at: TS,
  });
  const worktreePath = join(tmp, "worktrees", "lf-1");
  mkdirSync(worktreePath, { recursive: true });
  return { cardId: `lf-1:s${stage}`, worktreePath };
}

async function collect(
  runner: { name: string; run(o: never): AsyncIterable<AgentEvent>; abort(): void },
  opts: { prompt: string; cwd: string },
): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of runner.run(opts as never)) out.push(ev);
  return out;
}

describe("StubRunner end-to-end", () => {
  test("assemble → stub proposes → registry accepts (resolvable anchors), pending proposal stored", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    const bundle = assembleBundle(reaDb, cardId, worktreePath, config);
    expect(existsSync(bundle.taskJsonPath)).toBe(true);

    const stub = new StubRunner(reaDb);
    const events = await collect(stub, { prompt: "unused-by-stub", cwd: worktreePath });
    expect(events[0]?.type).toBe("text");
    expect(events[events.length - 1]?.type).toBe("done");

    const pending = listPendingProposalsByCard(reaDb, cardId);
    expect(pending.length).toBe(1);
    const row = pending[0] as NonNullable<(typeof pending)[number]>;
    expect(row.proposed_name).toBe("y_Fn");
    expect(row.c_signature).toContain("yFn");
    // PR1 W1 #7: stub anchors are disasm_offset-only ("guess" kind) →
    // confidence capped at GUESS_SOURCE_FACTOR (0.5), never 1.0.
    expect(row.confidence).toBe(0.5);
    // Anchors in the stored evidence resolve (2 instances).
    const evidence = JSON.parse(row.evidence_json) as { anchors: Array<Record<string, unknown>> };
    expect(evidence.anchors.length).toBe(2);
    for (const a of evidence.anchors) {
      expect([LINUX_SHA, WIN_SHA]).toContain(a.binary_sha256 as string);
    }
  }, 30_000);

  test("determinism: two stub runs → identical proposal row + identical events", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    assembleBundle(reaDb, cardId, worktreePath, config);

    const stub = new StubRunner(reaDb);
    const first = await collect(stub, { prompt: "p", cwd: worktreePath });
    const afterFirst = listPendingProposalsByCard(reaDb, cardId);
    const second = await collect(stub, { prompt: "p", cwd: worktreePath });
    const afterSecond = listPendingProposalsByCard(reaDb, cardId);

    expect(afterFirst.length).toBe(1);
    expect(afterSecond.length).toBe(1);
    expect(second).toEqual(first);
    const a = afterFirst[0] as NonNullable<(typeof afterFirst)[number]>;
    const b = afterSecond[0] as NonNullable<(typeof afterSecond)[number]>;
    expect(a.id).toBe(b.id);
    expect(a.proposed_name).toBe(b.proposed_name);
    expect(a.c_signature).toBe(b.c_signature);
    expect(a.evidence_json).toBe(b.evidence_json);
    expect(a.confidence).toBe(b.confidence);
    expect(a.created_at).toBe(b.created_at);
  }, 30_000);

  test("stub name/anchors derivation is pure and deterministic", () => {
    expect(stubNameFromCanonicalKey("github.com/x/y.Fn")).toBe("y_Fn");
    expect(stubNameFromCanonicalKey("main.main()")).toBe("main_main");
    expect(stubNameFromCanonicalKey("/weird..path/")).toBe("fn");
    expect(stubNameFromCanonicalKey("9lives.Fn2")).toBe("_9lives_Fn2");
    const anchors = stubAnchorsFromInstances([
      {
        binary_sha256: LINUX_SHA,
        platform: "linux-amd64",
        address: "0x401000",
        ghidra_name: "yFn",
        go_symbol: "github.com/x/y.Fn",
        size_bytes: 10,
        decompiled_c: "int yFn(void) { return 1; }",
        disassembly: "00401000: ret\n",
        strings: [],
      },
    ]);
    expect(anchors).toEqual([{ binary_sha256: LINUX_SHA, address: "0x401000", disasm_offset: 0 }]);
  });

  test("missing bundle → error(infra), never throws", async () => {
    const empty = join(tmp, "empty-wt");
    mkdirSync(empty, { recursive: true });
    const stub = new StubRunner(reaDb);
    const events = await collect(stub, { prompt: "p", cwd: empty });
    expect(events).toEqual([expect.objectContaining({ type: "error", failureClass: "infra" })]);
  });

  test("stage-2 stub writes deterministic file at contract path", async () => {
    const { cardId, worktreePath } = seedBoard(2);
    const config = loadConfig(worktreePath);
    assembleBundle(reaDb, cardId, worktreePath, config);
    const stub = new StubRunner(reaDb);
    const events = await collect(stub, { prompt: "p", cwd: worktreePath });
    expect(events[events.length - 1]?.type).toBe("done");
    const task = JSON.parse(
      readFileSync(join(worktreePath, ".rea-context", "task.json"), "utf8"),
    ) as { output_contract: Record<string, unknown> };
    const rel = task.output_contract.target_file_path as string;
    expect(rel.length).toBeGreaterThan(0);
    const body1 = readFileSync(join(worktreePath, rel), "utf8");
    expect(body1).toContain("rea-kanban stub");
    // (#58) Second run must RECREATE the deleted artifact (not merely
    // leave the first file in place) with byte-identical content.
    rmSync(join(worktreePath, rel), { force: true });
    expect(existsSync(join(worktreePath, rel))).toBe(false);
    await collect(stub, { prompt: "p", cwd: worktreePath });
    expect(existsSync(join(worktreePath, rel))).toBe(true);
    const body2 = readFileSync(join(worktreePath, rel), "utf8");
    expect(body2).toBe(body1);
  }, 30_000);

  test("abort during delay → error(infra) (fake slow runner, no real CLI)", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    assembleBundle(reaDb, cardId, worktreePath, config);
    const stub = new StubRunner(reaDb, { delayMs: 5_000 });
    const events: AgentEvent[] = [];
    const iter = stub.run({ prompt: "p", cwd: worktreePath });
    const consuming = (async () => {
      for await (const ev of iter) events.push(ev);
    })();
    await Bun.sleep(50);
    stub.abort();
    await consuming;
    expect(events.some((e) => e.type === "error")).toBe(true);
    const err = events.find((e) => e.type === "error") as Extract<AgentEvent, { type: "error" }>;
    expect(err.failureClass).toBe("infra");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Hook injector
// ---------------------------------------------------------------------------

describe("ensureWorktreeHooks", () => {
  test("writes settings.local.json only; fleet settings.json byte-untouched; idempotent; never clobbers", () => {
    const wt = join(tmp, "wt-hooks");
    mkdirSync(wt, { recursive: true });
    // Plant a fleet-managed settings.json to prove we never touch it.
    const fleetPath = join(wt, ".claude", "settings.json");
    mkdirSync(join(wt, ".claude"), { recursive: true });
    const fleetBody = '{"_managed_by":"fleet"}\n';
    writeFileSync(fleetPath, fleetBody, "utf8");

    const r1 = ensureWorktreeHooks(wt);
    expect(r1.action).toBe("written");
    expect(r1.path).toBe(join(wt, ".claude", "settings.local.json"));
    expect(readFileSync(fleetPath, "utf8")).toBe(fleetBody);
    const local = JSON.parse(readFileSync(r1.path, "utf8")) as Record<string, unknown>;
    const hooks = local.hooks as Record<string, unknown>;
    expect(Object.keys(hooks).sort()).toEqual(["PostToolUse", "PreToolUse", "Stop"]);
    const localText = readFileSync(r1.path, "utf8");
    expect(localText).toBe(fleetHookSettingsText());

    const r2 = ensureWorktreeHooks(wt);
    expect(r2.action).toBe("unchanged");

    // Different content → preserved, never clobbered.
    writeFileSync(r1.path, '{"hooks":{}}\n', "utf8");
    const r3 = ensureWorktreeHooks(wt);
    expect(r3.action).toBe("preserved");
    expect(readFileSync(r1.path, "utf8")).toBe('{"hooks":{}}\n');
    expect(readFileSync(fleetPath, "utf8")).toBe(fleetBody);
  });
});

// ---------------------------------------------------------------------------
// ReplayRunner + recording
// ---------------------------------------------------------------------------

describe("ReplayRunner + recordRun", () => {
  test("record fixture lines → replay yields identical events (zero model calls)", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    const bundle = assembleBundle(reaDb, cardId, worktreePath, config);
    const dataDir = join(tmp, "data");
    const lines = fixtureLines("opencode-sample.ndjson");
    const path = recordRun(dataDir, bundle.bundleSha256, lines);
    expect(path).toBe(replayPathFor(dataDir, bundle.bundleSha256));
    expect(existsSync(path)).toBe(true);
    const sha = createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
    expect(sha.length).toBe(64);

    const replay = new ReplayRunner({ dataDir });
    const events = await collect(replay, { prompt: "ignored", cwd: worktreePath });
    const expected = normalizeAll(lines, normalizeOpencodeLine);
    expect(events).toEqual(expected);
    expect(events.map((e) => e.type)).toEqual(["step_start", "text", "done"]);
  }, 30_000);

  test("missing recording → error(infra), never falls through to live", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    assembleBundle(reaDb, cardId, worktreePath, config);
    const replay = new ReplayRunner({ dataDir: join(tmp, "no-recordings") });
    const events = await collect(replay, { prompt: "p", cwd: worktreePath });
    expect(events).toEqual([expect.objectContaining({ type: "error", failureClass: "infra" })]);
  }, 30_000);

  test("replayPathFor rejects non-hex sha", () => {
    expect(() => replayPathFor(tmp, "../escape")).toThrow();
    expect(() => replayPathFor(tmp, "xyz")).toThrow();
  });

  test("M10 replay seam: lastRawLines captured by stock adapters → recordRun fires → replay round-trip identical", async () => {
    // M7 verifier debt closed in M10: the adapters expose
    // `lastRawLines` (accumulated by runLiveProcess) so dispatch's
    // maybeRecordTranscript persists real bytes. Driven here with
    // injected `buildArgv` pointing at `cat` over the M0 captured
    // fixtures — the real subprocess/normalization path, zero model
    // calls (D20: no real CLIs in CI).
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    const bundle = assembleBundle(reaDb, cardId, worktreePath, config);
    const dataDir = join(tmp, "seam-data");
    const opencodeFixture = join(import.meta.dir, "fixtures", "opencode-sample.ndjson");
    const claudeFixture = join(import.meta.dir, "fixtures", "claude-sample.ndjson");

    // OpenCode adapter over the captured fixture bytes.
    const opencode = new OpencodeRunner({
      buildArgv: () => ["cat", opencodeFixture],
    });
    const liveEvents = await collect(opencode, { prompt: "ignored", cwd: worktreePath });
    expect(opencode.lastRawLines).toEqual(fixtureLines("opencode-sample.ndjson"));
    const path = recordRun(dataDir, bundle.bundleSha256, opencode.lastRawLines);
    expect(existsSync(path)).toBe(true);
    const replay = new ReplayRunner({ dataDir });
    const replayed = await collect(replay, { prompt: "ignored", cwd: worktreePath });
    expect(replayed).toEqual(liveEvents);

    // Claude adapter same path (different normalizer, sniffed on replay).
    const claude = new ClaudeRunner({
      buildArgv: () => ["cat", claudeFixture],
    });
    const claudeEvents = await collect(claude, { prompt: "ignored", cwd: worktreePath });
    expect(claude.lastRawLines).toEqual(fixtureLines("claude-sample.ndjson"));
    // A second run resets the accumulator (no cross-run leakage).
    await collect(claude, { prompt: "ignored", cwd: worktreePath });
    expect(claude.lastRawLines).toEqual(fixtureLines("claude-sample.ndjson"));
    expect(claudeEvents.map((e) => e.type)).toEqual(["system", "text", "done"]);
  }, 30_000);
});

// PR1 CR2 regression (orchestrator): replaying the same bundle after
// proposal rejection must resubmit cleanly — the deterministic id's
// rejected row is deleted first (pending-only lookup missed it and the
// plain INSERT violated the PK, misclassified as infra).
describe("PR1 CR2 — stub replay after rejection", () => {
  test("rejected deterministic proposal does not crash the next stub run", async () => {
    const { cardId, worktreePath } = seedBoard(1);
    const config = loadConfig(worktreePath);
    assembleBundle(reaDb, cardId, worktreePath, config);

    const stub = new StubRunner(reaDb);
    const first = await collect(stub, { prompt: "p", cwd: worktreePath });
    expect(first[first.length - 1]?.type).toBe("done");
    const pending1 = listPendingProposalsByCard(reaDb, cardId);
    expect(pending1.length).toBe(1);

    // Reviewer rejects the pending proposal (same mutation the reject
    // handler performs via rejectCardProposals).
    reaDb.db
      .prepare("UPDATE symbol_proposals SET status = 'rejected' WHERE card_id = ?")
      .run(cardId);
    expect(listPendingProposalsByCard(reaDb, cardId).length).toBe(0);

    // Replay the identical bundle: must propose again and finish done.
    const second = await collect(stub, { prompt: "p", cwd: worktreePath });
    expect(second[second.length - 1]?.type).toBe("done");
    const pending2 = listPendingProposalsByCard(reaDb, cardId);
    expect(pending2.length).toBe(1);
    expect(pending2[0]?.id ?? "").toBe(pending1[0]?.id ?? "missing");
  }, 30_000);
});
