import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplayRunner, recordRun } from "../src/agents/replay";
import { StubRunner } from "../src/agents/stub";
import type { AgentEvent } from "../src/agents/types";
import { reaConfigSchema } from "../src/config";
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
import { runCard } from "../src/dispatch/runner";
import { resolveAnchor } from "../src/symbols/registry";

/**
 * M10 golden prompt/skill regression suite (spec §7 M10.3, D20/D23):
 * a fixed tiny fixture bundle + a committed ReplayRunner transcript
 * (recorded from a real StubRunner dispatcher run; see the
 * generation note in docs/NOTES.md M10) + deterministic graders.
 *
 * Graders (exact, no LLM judgment):
 * 1. skill-file hash pins — `src/context/skill/skill-full.md` /
 *    `skill-deep.md` sha256 must equal the constants below; ANY
 *    prompt-text edit fails loudly here (deliberate drift).
 * 2. bundle identity — reassembled bundle sha must equal the
 *    committed `expected.json` digest (prompt/model drift detector).
 * 3. transcript replay — ReplayRunner over the committed
 *    transcript yields the exact expected event sequence.
 * 4. proposal grading — a fresh StubRunner run over the fixture
 *    bundle proposes the pinned name/signature and its anchors
 *    resolve against the fixture DB (anchor resolution grader).
 *
 * No magpie source anywhere (D16) — the fixture is synthetic and
 * hand-authored (`example.com/golden/…`).
 */

const GOLDEN_DIR = join(import.meta.dir, "fixtures", "golden");
const SKILL_DIR = join(import.meta.dir, "..", "src", "context", "skill");

// Pinned at M10 delivery. Changing a skill file MUST change these
// constants in the same commit (that is the point of the pin).
const SKILL_FULL_SHA256 = "caa5c8370426b0bcd5291cdb4f079de8c6cffea363f149fb38777d06f6fd65c9";
const SKILL_DEEP_SHA256 = "e38537b9548d31615505f6a4b2a133c6c683ff0eede54bfc010d28b4dfd0c653";

const TS = "2026-12-09T00:00:00.000Z";

interface GoldenExpected {
  task: string;
  prompt: string;
  bundle_sha256: string;
  expected_name: string;
  expected_signature: string;
  expected_confidence: number;
  card_id: string;
  canonical_key: string;
  transcript: string;
}

function readExpected(): GoldenExpected {
  return JSON.parse(readFileSync(join(GOLDEN_DIR, "expected.json"), "utf8")) as GoldenExpected;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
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

/** Seed the exact fixture DB the golden bundle was recorded from. */
async function seedGoldenDb(): Promise<{ dataDir: string }> {
  const targetRepo = join(tmp, "target");
  mkdirSync(targetRepo, { recursive: true });
  await runGit(["git", "init", "--quiet", targetRepo]);
  await runGit(["git", "-C", targetRepo, "config", "user.email", "golden@test.local"]);
  await runGit(["git", "-C", targetRepo, "config", "user.name", "Golden Test"]);
  writeFileSync(join(targetRepo, "hello.txt"), "hello\n", "utf8");
  await runGit(["git", "-C", targetRepo, "add", "hello.txt"]);
  await runGit(["git", "-C", targetRepo, "commit", "--quiet", "-m", "initial"]);

  insertProject(reaDb, {
    id: "p1",
    name: "golden",
    target_repo_path: targetRepo,
    target_language: "go",
    created_at: TS,
  });
  insertBinary(reaDb, {
    id: "b-linux",
    project_id: "p1",
    platform: "linux-amd64",
    source_path: "fixture",
    sha256: "aa".repeat(32),
    imported_at: TS,
  });
  insertLogicalFunction(reaDb, {
    id: "lf-golden",
    project_id: "p1",
    canonical_key: "example.com/golden/hash.HashString",
    display_name: "HashString",
    origin: "own",
  });
  insertFunctionInstance(reaDb, {
    binary_id: "b-linux",
    address: "0x401000",
    ghidra_name: "main.HashString",
    go_symbol: "example.com/golden/hash.HashString",
    decompiled_c: "uint32_t HashString(char *s) { return 0; }",
    disassembly: "00401000: push rbp\n00401001: ret\n",
    strings_json: '["golden-string"]',
  });
  addMember(reaDb, {
    project_id: "p1",
    logical_function_id: "lf-golden",
    binary_id: "b-linux",
    address: "0x401000",
  });
  insertCard(reaDb, {
    id: "lf-golden:s1",
    project_id: "p1",
    logical_function_id: "lf-golden",
    stage: 1,
    status: "ready",
    updated_at: TS,
  });
  return { dataDir: join(tmp, "data") };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m10-golden-"));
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

describe("golden skill hash pins (prompt-text drift fails loudly, D20)", () => {
  test("skill-full.md sha256 equals the pinned constant", () => {
    expect(sha256File(join(SKILL_DIR, "skill-full.md"))).toBe(SKILL_FULL_SHA256);
  });

  test("skill-deep.md sha256 equals the pinned constant", () => {
    expect(sha256File(join(SKILL_DIR, "skill-deep.md"))).toBe(SKILL_DEEP_SHA256);
  });
});

describe("golden bundle identity (committed fixture)", () => {
  test("committed task.json + prompt exist and carry the pinned bundle sha", () => {
    const expected = readExpected();
    const taskPath = join(GOLDEN_DIR, expected.task);
    const promptPath = join(GOLDEN_DIR, expected.prompt);
    expect(existsSync(taskPath)).toBe(true);
    expect(existsSync(promptPath)).toBe(true);
    const task = JSON.parse(readFileSync(taskPath, "utf8")) as { bundle_sha256?: string };
    expect(task.bundle_sha256).toBe(expected.bundle_sha256);
    expect(readFileSync(promptPath, "utf8").length).toBeGreaterThan(0);
    // D16 hygiene: no target-module text in golden fixtures.
    const all = `${readFileSync(taskPath, "utf8")}\n${readFileSync(promptPath, "utf8")}`;
    expect(all).not.toContain("yetone");
    expect(all).not.toContain("magpie");
  });

  test("reassembled bundle reproduces the pinned sha exactly (drift detector)", async () => {
    const expected = readExpected();
    const { dataDir } = await seedGoldenDb();
    const config = reaConfigSchema.parse({ dataDir, gateCommands: [] });
    const report = await runCard(reaDb, config, expected.card_id, {
      runner: new StubRunner(reaDb),
    });
    expect(report.outcome).toBe("in_review");
    expect(report.bundleSha256s[0]).toBe(expected.bundle_sha256);
  }, 60_000);
});

describe("golden transcript replay (ReplayRunner, zero model calls)", () => {
  test("committed transcript replays to the exact pinned event sequence", async () => {
    const expected = readExpected();
    const { dataDir } = await seedGoldenDb();
    const config = reaConfigSchema.parse({ dataDir, gateCommands: [] });
    // Assemble the identical bundle so ReplayRunner finds its task.json.
    const report = await runCard(reaDb, config, expected.card_id, {
      runner: new StubRunner(reaDb),
    });
    expect(report.bundleSha256s[0]).toBe(expected.bundle_sha256);

    const transcriptLines = readFileSync(join(GOLDEN_DIR, expected.transcript), "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    const replayDataDir = join(tmp, "replays");
    recordRun(replayDataDir, expected.bundle_sha256, transcriptLines);

    const worktree = join(dataDir, "worktrees", expected.card_id);
    const replay = new ReplayRunner({ dataDir: replayDataDir });
    const events: AgentEvent[] = [];
    for await (const ev of replay.run({ prompt: "ignored", cwd: worktree })) events.push(ev);

    expect(events.map((e) => e.type)).toEqual(["text", "text", "done"]);
    expect((events[0] as Extract<AgentEvent, { type: "text" }>).text).toContain(
      "stub: proposing hash_HashString",
    );
    // PR1 W1 #7: stub anchors are offset-only ("guess") → capped 0.5.
    expect((events[1] as Extract<AgentEvent, { type: "text" }>).text).toContain(
      "computed confidence 0.5",
    );
    const done = events[2] as Extract<AgentEvent, { type: "done" }>;
    expect(done.reason).toBe("stop");
  }, 60_000);
});

describe("golden proposal grading (exact name/signature + anchors, D23)", () => {
  test("StubRunner proposal equals pinned name/signature/confidence; every anchor resolves", async () => {
    const expected = readExpected();
    const { dataDir } = await seedGoldenDb();
    const config = reaConfigSchema.parse({ dataDir, gateCommands: [] });
    const report = await runCard(reaDb, config, expected.card_id, {
      runner: new StubRunner(reaDb),
    });
    expect(report.outcome).toBe("in_review");

    const pending = listPendingProposalsByCard(reaDb, expected.card_id);
    expect(pending.length).toBe(1);
    const proposal = pending[0] as NonNullable<(typeof pending)[number]>;
    expect(proposal.proposed_name).toBe(expected.expected_name);
    expect(proposal.c_signature).toBe(expected.expected_signature);
    expect(proposal.confidence).toBe(expected.expected_confidence);

    // Anchor-resolution grader: every stored anchor resolves (D23).
    const evidence = JSON.parse(proposal.evidence_json) as {
      anchors: Array<{ binary_sha256: string; address: string; disasm_offset?: number }>;
    };
    expect(evidence.anchors.length).toBeGreaterThan(0);
    for (const anchor of evidence.anchors) {
      expect(resolveAnchor(reaDb, "p1", anchor)).toBe(true);
    }
  }, 60_000);
});
