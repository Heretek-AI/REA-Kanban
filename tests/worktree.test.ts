import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { assembleBundle } from "../src/context/assembler";
import { openDatabase, type ReaDb } from "../src/db/client";
import {
  addMember,
  getCard,
  insertBinary,
  insertCard,
  insertDiffComment,
  insertFunctionInstance,
  insertLogicalFunction,
  insertProject,
} from "../src/db/queries";
import {
  branchNameFor,
  createWorktree,
  getWorktreeDiff,
  isWorktreeDirty,
  mergeWorktreeBranch,
  pruneOrphanWorktrees,
  removeWorktree,
  slugifySymbol,
  WorktreeMergeError,
} from "../src/git/worktree";

/**
 * M5 worktree suite (spec §7 M5.1/M5.2 acceptance):
 * create/diff/merge/remove on a temp git repo (argv-array spawns
 * only), `.rea-context/` invisible to `git status --porcelain`,
 * bundleSha256 stable across two assemblies, and the bundle contains
 * NO source-tree paths (D16 — a distinctive marker planted in a fake
 * "source tree" must never appear in the bundle text).
 */

const TS = "2026-12-09T00:00:00.000Z";
const LINUX_SHA = "aa".repeat(32);
const WIN_SHA = "bb".repeat(32);
const SOURCE_MARKER = "SECRET-SOURCE-LEAK-MARKER-42";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function run(argv: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(argv, {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  await new Response(proc.stdout).text();
  await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`argv failed (${code}): ${argv.join(" ")}`);
}

let tmp: string;
let reaDb: ReaDb;
// eslint-disable-next-line prefer-const -- reassigned in beforeEach/afterEach
let config: ReturnType<typeof loadConfig>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m5wt-"));
  reaDb = openDatabase(join(tmp, "board.db"));
  config = loadConfig(tmp);
});

afterEach(() => {
  try {
    reaDb.close();
  } catch {
    // already closed
  }
  if (tmp !== undefined && existsSync(tmp)) {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** Create a tiny committed git repo `repo/` with one file. */
async function makeRepo(): Promise<string> {
  const repo = join(tmp, "repo");
  mkdirSync(repo, { recursive: true });
  await run(["git", "init", "--quiet", repo]);
  await run(["git", "-C", repo, "config", "user.email", "m5@test.local"]);
  await run(["git", "-C", repo, "config", "user.name", "M5 Test"]);
  writeFileSync(join(repo, "hello.txt"), "hello\n", "utf8");
  await run(["git", "-C", repo, "add", "hello.txt"]);
  await run(["git", "-C", repo, "commit", "--quiet", "-m", "initial"]);
  return repo;
}

/** Seed a project with one logical (two instances) + its stage-1 card. */
function seedBoard(): { cardId: string; logicalId: string; worktreePath: string } {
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
    id: "lf-1:s1",
    project_id: "p1",
    logical_function_id: "lf-1",
    stage: 1,
    status: "ready",
    updated_at: TS,
  });
  const worktreePath = join(tmp, "worktrees", "lf-1");
  return { cardId: "lf-1:s1", logicalId: "lf-1", worktreePath };
}

// ---------------------------------------------------------------------------
// slugify / branch naming
// ---------------------------------------------------------------------------

describe("slugifySymbol + branchNameFor (D7)", () => {
  test("go symbol: separators to '-', lowercase, trimmed", () => {
    expect(slugifySymbol("github.com/x/y.Fn")).toBe("github-com-x-y-fn");
    expect(slugifySymbol("main.main()")).toBe("main-main");
    expect(slugifySymbol("/weird..path/")).toBe("weird-path");
  });

  test("overlong symbols truncate with a short-hash suffix (collision-safe)", () => {
    const longA = `pkg/${"a".repeat(60)}.Alpha`;
    const longB = `pkg/${"b".repeat(60)}.Alpha`;
    const slugA = slugifySymbol(longA);
    const slugB = slugifySymbol(longB);
    expect(slugA.length).toBeLessThanOrEqual(40);
    expect(slugA).not.toBe(slugB);
    const hashA = createHash("sha256").update(longA).digest("hex").slice(0, 8);
    expect(slugA.endsWith(hashA)).toBe(true);
  });

  test("branch names are rea/fn-<slug>-<hash8>-s<stage> (F5 digest)", () => {
    const h = createHash("sha256").update("github.com/x/y.Fn").digest("hex").slice(0, 8);
    expect(branchNameFor("github.com/x/y.Fn", 1)).toBe(`rea/fn-github-com-x-y-fn-${h}-s1`);
    expect(branchNameFor("github.com/x/y.Fn", 2)).toBe(`rea/fn-github-com-x-y-fn-${h}-s2`);
    expect(() => branchNameFor("x", 3)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// create / diff / merge / remove
// ---------------------------------------------------------------------------

describe("worktree lifecycle on a temp git repo", () => {
  test("create → modify → diff → merge → remove", async () => {
    const repo = await makeRepo();
    const wt = join(tmp, "worktrees", "card-1");
    const created = await createWorktree(repo, wt, "rea/fn-hello-s1");
    expect(created.branchName).toBe("rea/fn-hello-s1");
    expect(existsSync(join(wt, ".git"))).toBe(true);
    expect(existsSync(join(wt, "hello.txt"))).toBe(true);

    // Clean: empty diff, not dirty.
    expect(await getWorktreeDiff(wt)).toBe("");
    expect(await isWorktreeDirty(wt)).toBe(false);

    // Uncommitted change (staged+unstaged diff surface) — `git diff HEAD`.
    writeFileSync(join(wt, "hello.txt"), "hello card\n", "utf8");
    await run(["git", "-C", wt, "add", "hello.txt"]);
    const diff = await getWorktreeDiff(wt);
    expect(diff).toContain("hello card");
    await run(["git", "-C", wt, "commit", "--quiet", "-m", "card work"]);

    const merged = await mergeWorktreeBranch(repo, "rea/fn-hello-s1");
    expect(merged.alreadyUpToDate).toBe(false);
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toContain("hello card");

    const removed = await removeWorktree(repo, wt, "rea/fn-hello-s1", { deleteBranch: true });
    expect(removed.removed).toBe(true);
    expect(removed.branchDeleted).toBe(true);
    expect(existsSync(wt)).toBe(false);
  }, 30_000);

  test("dirty worktree removal is refused without force", async () => {
    const repo = await makeRepo();
    const wt = join(tmp, "worktrees", "card-2");
    await createWorktree(repo, wt, "rea/fn-dirty-s1");
    writeFileSync(join(wt, "scratch.txt"), "uncommitted\n", "utf8");
    await expect(removeWorktree(repo, wt, "rea/fn-dirty-s1")).rejects.toThrowError(/dirty/i);
    await expect(
      removeWorktree(repo, wt, "rea/fn-dirty-s1", { force: true }),
    ).resolves.toMatchObject({
      removed: true,
    });
    expect(existsSync(wt)).toBe(false);
  }, 30_000);

  test("merge conflict → typed error listing files, never forced", async () => {
    const repo = await makeRepo();
    const wt = join(tmp, "worktrees", "card-3");
    await createWorktree(repo, wt, "rea/fn-conflict-s1");
    writeFileSync(join(wt, "hello.txt"), "card version\n", "utf8");
    await run(["git", "-C", wt, "add", "hello.txt"]);
    await run(["git", "-C", wt, "commit", "--quiet", "-m", "card edit"]);
    writeFileSync(join(repo, "hello.txt"), "main version\n", "utf8");
    await run(["git", "-C", repo, "add", "hello.txt"]);
    await run(["git", "-C", repo, "commit", "--quiet", "-m", "main edit"]);

    let caught: unknown;
    try {
      await mergeWorktreeBranch(repo, "rea/fn-conflict-s1");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(WorktreeMergeError);
    expect((caught as WorktreeMergeError).conflictingFiles).toContain("hello.txt");
    // Main tree is untouched (merge aborted, never forced).
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toContain("main version");
  }, 30_000);

  test("createWorktree rejects .. paths and prune lists orphans", async () => {
    const repo = await makeRepo();
    // A literal `..` segment in the path string must be refused pre-spawn.
    await expect(createWorktree(repo, `${tmp}/../escape`, "rea/fn-escape-s1")).rejects.toThrowError(
      /\.\./,
    );
    const wt = join(tmp, "worktrees", "card-4");
    await createWorktree(repo, wt, "rea/fn-orphan-s1");
    rmSync(wt, { recursive: true, force: true });
    const pruned = await pruneOrphanWorktrees(repo);
    // F23: exact disappeared path (before/after porcelain comparison).
    expect(pruned).toEqual([wt]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Bundle assembly (D11/D16/D21)
// ---------------------------------------------------------------------------

describe("assembleBundle — content addressing, visibility, no-source", () => {
  test("writes task.json+PROMPT.md; .rea-context invisible to git status; stable sha256", async () => {
    const { cardId, worktreePath } = seedBoard();
    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");

    const first = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
    expect(existsSync(first.taskJsonPath)).toBe(true);
    expect(existsSync(first.promptPath)).toBe(true);
    expect(first.bundleSha256).toMatch(/^[0-9a-f]{64}$/);

    const task = JSON.parse(readFileSync(first.taskJsonPath, "utf8")) as Record<string, unknown>;
    expect(task.bundle_sha256).toBe(first.bundleSha256);
    expect(task.card_id).toBe(cardId);
    expect(task.stage).toBe(1);
    const instances = task.instances as Array<Record<string, unknown>>;
    expect(instances.length).toBe(2);
    expect(instances[0]?.binary_sha256).toBe(LINUX_SHA);

    const prompt = readFileSync(first.promptPath, "utf8");
    expect(prompt).toContain("Reverse-engineering discipline (full)");

    // `.rea-context/` invisible to git (info/exclude) — spec §8.10.
    const status = await (async () => {
      const proc = Bun.spawn(["git", "-C", worktreePath, "status", "--porcelain"], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      return out;
    })();
    expect(status).not.toContain(".rea-context");

    // Identical state → identical digest (content addressing, D11).
    const second = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
    expect(second.bundleSha256).toBe(first.bundleSha256);
  }, 30_000);

  test("deep card inlines the playbook and requires algorithm/types", async () => {
    const { worktreePath } = seedBoard();
    // Human-overridable depth (D2): flip the seeded stage-1 card to deep.
    reaDb.db.prepare("UPDATE cards SET report_depth = 'deep' WHERE id = ?").run("lf-1:s1");
    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");
    const bundle = assembleBundle(reaDb, "lf-1:s1", worktreePath, config, { now: TS });
    const prompt = readFileSync(bundle.promptPath, "utf8");
    expect(prompt).toContain("Reverse-engineering playbook (deep)");
    expect(prompt).toContain("algorithm_notes");
    expect(prompt).toContain("types_json");
  }, 30_000);

  test("retry feedback + unconsumed diff comments land in bundle and are consumed once", async () => {
    const { cardId, worktreePath } = seedBoard();
    insertDiffComment(reaDb, {
      id: "c1",
      card_id: cardId,
      file_path: "out.go",
      line_no: 7,
      body: "please rename the loop variable",
      created_at: TS,
    });
    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");
    const bundle = assembleBundle(reaDb, cardId, worktreePath, config, {
      now: TS,
      gateStderr: "gate boom",
      agentLogTail: "agent tail line",
    });
    const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
      feedback?: {
        gate_stderr?: string;
        agent_log_tail?: string;
        diff_comments?: Array<{ body: string }>;
      };
    };
    expect(task.feedback?.gate_stderr).toBe("gate boom");
    expect(task.feedback?.agent_log_tail).toBe("agent tail line");
    expect(task.feedback?.diff_comments?.[0]?.body).toContain("loop variable");
    const prompt = readFileSync(bundle.promptPath, "utf8");
    expect(prompt).toContain("gate boom");
    expect(prompt).toContain("loop variable");

    // F2: assembly alone no longer consumes — confirm via the handle,
    // then a second assembly has no comments (consumed exactly once).
    bundle.consumeComments();
    const again = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
    const task2 = JSON.parse(readFileSync(again.taskJsonPath, "utf8")) as {
      feedback?: { diff_comments?: unknown[] };
    };
    expect(task2.feedback?.diff_comments).toBeUndefined();
    expect(getCard(reaDb, cardId)?.status).toBe("ready");
  }, 30_000);

  test("bundle contains NO source-tree paths (D16) — planted marker never appears", async () => {
    const { cardId, worktreePath } = seedBoard();
    // Plant a fake "source tree" with a distinctive marker; the
    // assembler must never read it (it only reads SQLite + skill).
    const fakeSource = join(tmp, "secret-source");
    mkdirSync(fakeSource, { recursive: true });
    writeFileSync(join(fakeSource, "leak.go"), `// ${SOURCE_MARKER}\npackage main\n`, "utf8");

    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");
    const bundle = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
    const bundleText = [
      readFileSync(bundle.taskJsonPath, "utf8"),
      readFileSync(bundle.promptPath, "utf8"),
    ].join("\n");
    expect(bundleText).not.toContain(SOURCE_MARKER);
    expect(bundleText).not.toContain(fakeSource);
    expect(bundleText).not.toContain("leak.go");
  }, 30_000);
});

// ---------------------------------------------------------------------------
// PR1 fix W2 regressions (assembler deferred consumption, hashed paths,
// untracked diff, fail-closed exclude)
// ---------------------------------------------------------------------------

import { createHash as sha2 } from "node:crypto";
import { targetFilePathFor } from "../src/context/assembler";
import { insertCallEdge, insertSymbol } from "../src/db/queries";

describe("PR1 W2 — bundle deferred comment consumption (F2)", () => {
  test("assembleBundle does NOT consume; consumeComments() stamps once", async () => {
    const { cardId, worktreePath } = seedBoard();
    insertDiffComment(reaDb, {
      id: "c-w2-1",
      card_id: cardId,
      file_path: "out.go",
      line_no: 3,
      body: "deferred consumption body",
      created_at: TS,
    });
    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");

    const bundle = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
    expect(bundle.pendingCommentIds).toEqual(["c-w2-1"]);

    // NOT consumed by assembly alone (PR1#2) — only by the handle.
    const before = reaDb.db
      .prepare("SELECT consumed_at FROM diff_comments WHERE id = ?")
      .get("c-w2-1") as { consumed_at: string | null };
    expect(before.consumed_at).toBeNull();

    // The comment IS in the bundle (folded in, just not stamped).
    const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
      feedback?: { diff_comments?: Array<{ body: string }> };
    };
    expect(task.feedback?.diff_comments?.[0]?.body).toContain("deferred consumption body");

    bundle.consumeComments();
    const after = reaDb.db
      .prepare("SELECT consumed_at FROM diff_comments WHERE id = ?")
      .get("c-w2-1") as { consumed_at: string | null };
    expect(after.consumed_at).toBe(TS);

    // Idempotent: a second confirm is a no-op (still consumed once).
    bundle.consumeComments();
    const twice = reaDb.db
      .prepare("SELECT COUNT(*) AS n FROM diff_comments WHERE id = ? AND consumed_at IS NOT NULL")
      .get("c-w2-1") as { n: number };
    expect(twice.n).toBe(1);
  }, 30_000);
});

describe("PR1 W2 — Stage-2 own approved report (F3) + hashed target path (F4)", () => {
  test("stage2 bundle carries own_approved_report; callees stay callees-only", async () => {
    const { worktreePath } = seedBoard();
    // Leaf logical with NO callees: own report must still appear.
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-1",
      kind: "function",
      canonical_name: "yFnApproved",
      c_signature: "int yFnApproved(void)",
      summary: "approved leaf summary",
      confidence: 0.9,
      updated_at: TS,
    });
    reaDb.db.prepare("UPDATE cards SET stage = 2 WHERE id = ?").run("lf-1:s1");
    const repo = await makeRepo();
    await createWorktree(repo, worktreePath, "rea/fn-hello-s1");
    const bundle = assembleBundle(reaDb, "lf-1:s1", worktreePath, config, { now: TS });
    const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
      own_approved_report?: { canonical_name: string; c_signature: string; summary: string };
      approved_callees: unknown[];
      output_contract: { target_file_path: string };
    };
    expect(task.own_approved_report?.canonical_name).toBe("yFnApproved");
    expect(task.own_approved_report?.summary).toContain("approved leaf summary");
    expect(task.approved_callees).toEqual([]);

    // Target path carries the stable canonical digest (F4).
    const digest = sha2("sha256").update("github.com/x/y.Fn").digest("hex").slice(0, 8);
    expect(task.output_contract.target_file_path).toBe(`github-com-x-y-fn-${digest}.go`);
    const prompt = readFileSync(bundle.promptPath, "utf8");
    expect(prompt).toContain("Own approved Stage-1 report (this function)");
    expect(prompt).toContain("yFnApproved");
  }, 30_000);

  test("pkg.Foo vs pkg.foo → distinct target paths (F4)", () => {
    const a = targetFilePathFor("pkg.Foo", "lf-a", "go");
    const b = targetFilePathFor("pkg.foo", "lf-b", "go");
    expect(a).not.toBe(b);
    expect(a.endsWith(".go")).toBe(true);
    expect(b.endsWith(".go")).toBe(true);
    // Same key → same path (stable).
    expect(targetFilePathFor("pkg.Foo", "lf-a", "go")).toBe(a);
  });
});

describe("PR1 W2 — callee join resolves callees (F1)", () => {
  test("joined query returns the direct callee logical of the caller", () => {
    const { cardId, worktreePath } = seedBoard();
    // Callee logical lf-2 + approved symbol; edge lf-1(0x401000) -> lf-2(0x402000).
    insertLogicalFunction(reaDb, {
      id: "lf-2",
      project_id: "p1",
      canonical_key: "github.com/x/y.Gn",
      display_name: "Gn",
      origin: "own",
    });
    insertFunctionInstance(reaDb, {
      binary_id: "b-linux",
      address: "0x402000",
      ghidra_name: "yGn",
      go_symbol: "github.com/x/y.Gn",
      decompiled_c: "int yGn(void) { return 2; }",
      disassembly: "00402000: ret\n",
      strings_json: "[]",
    });
    addMember(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      binary_id: "b-linux",
      address: "0x402000",
    });
    insertCallEdge(reaDb, "b-linux", "0x401000", "0x402000");
    insertSymbol(reaDb, {
      project_id: "p1",
      logical_function_id: "lf-2",
      kind: "function",
      canonical_name: "yGn",
      c_signature: "int yGn(void)",
      summary: "callee",
      confidence: 1,
      updated_at: TS,
    });
    return (async () => {
      const repo = await makeRepo();
      await createWorktree(repo, worktreePath, "rea/fn-hello-s1");
      const bundle = assembleBundle(reaDb, cardId, worktreePath, config, { now: TS });
      const task = JSON.parse(readFileSync(bundle.taskJsonPath, "utf8")) as {
        approved_callees: Array<{ logical_function_id: string; canonical_name: string }>;
      };
      expect(task.approved_callees.map((c) => c.logical_function_id)).toEqual(["lf-2"]);
      expect(task.approved_callees[0]?.canonical_name).toBe("yGn");
    })();
  }, 30_000);
});

describe("PR1 W2 — worktree diff/prune/branch (F5/F6/F7/F23)", () => {
  test("branch names carry the symbol digest; pkg.Foo != pkg.foo", () => {
    const h = (s: string) => sha2("sha256").update(s).digest("hex").slice(0, 8);
    expect(branchNameFor("pkg.Foo", 1)).toBe(`rea/fn-pkg-foo-${h("pkg.Foo")}-s1`);
    expect(branchNameFor("pkg.foo", 1)).toBe(`rea/fn-pkg-foo-${h("pkg.foo")}-s1`);
    expect(branchNameFor("pkg.Foo", 1)).not.toBe(branchNameFor("pkg.foo", 1));
    expect(branchNameFor("github.com/x/y.Fn", 2)).toBe(
      `rea/fn-github-com-x-y-fn-${h("github.com/x/y.Fn")}-s2`,
    );
  });

  test("getWorktreeDiff includes untracked additions without mutating the index", async () => {
    const repo = await makeRepo();
    const wt = join(tmp, "worktrees", "card-w2diff");
    await createWorktree(repo, wt, "rea/fn-untracked-s1");
    writeFileSync(join(wt, "brand-new.txt"), "untracked content marker\n", "utf8");
    const diff = await getWorktreeDiff(wt);
    expect(diff).toContain("brand-new.txt");
    expect(diff).toContain("untracked content marker");
    // Index untouched: the file is still untracked afterwards.
    expect(await describeStatus(wt)).toContain("?? brand-new.txt");
    // Tracked change still present alongside.
    writeFileSync(join(wt, "hello.txt"), "tracked change marker\n", "utf8");
    const diff2 = await getWorktreeDiff(wt);
    expect(diff2).toContain("tracked change marker");
    expect(diff2).toContain("untracked content marker");
  }, 30_000);

  test("prune returns exactly the disappeared path; registration gone (F7/F23)", async () => {
    const repo = await makeRepo();
    const wt = join(tmp, "worktrees", "card-w2prune");
    await createWorktree(repo, wt, "rea/fn-prune-s1");
    rmSync(wt, { recursive: true, force: true });
    const pruned = await pruneOrphanWorktrees(repo);
    expect(pruned).toEqual([wt]);
    const listed = await (async () => {
      const proc = Bun.spawn(["git", "-C", repo, "worktree", "list", "--porcelain"], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;
      if (code !== 0) throw new Error(`worktree list failed (${code})`);
      return out;
    })();
    expect(listed).not.toContain(wt);
  }, 30_000);

  test("run() helper surfaces git failures with exit code (F23)", async () => {
    await run(["git", "-C", join(tmp, "repo"), "status"]).catch(() => undefined);
    // Deliberately failing git argv must reject with the exit code in the message.
    let msg = "";
    try {
      await run(["git", "-C", join(tmp, "definitely-missing"), "status"]);
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    expect(msg).toMatch(/failed \(\d+\)/);
  }, 30_000);
});

/** Porcelain status helper for the diff test (asserts exit 0). */
async function describeStatus(wt: string): Promise<string> {
  const proc = Bun.spawn(["git", "-C", wt, "status", "--porcelain"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`git status failed (${code}) in ${wt}`);
  return out;
}

// PR1 CR2 regression (orchestrator): `-z` porcelain preserves exact
// paths (trailing space) that text mode trims away.
describe("PR1 CR2 — porcelain -z exact paths", () => {
  test("parseWorktreeListPorcelainZ keeps trailing-space paths verbatim", () => {
    const z = [
      "worktree /tmp/repo/main",
      "HEAD abcdef0123456789",
      "branch refs/heads/main",
      "",
      "worktree /tmp/repo/space ",
      "HEAD abcdef0123456789",
      "branch refs/heads/spacebr",
      "",
      "",
    ].join("\0");
    const { parseWorktreeListPorcelainZ } =
      require("../src/git/worktree") as typeof import("../src/git/worktree");
    const entries = parseWorktreeListPorcelainZ(z);
    expect(entries.map((e) => e.path)).toEqual(["/tmp/repo/main", "/tmp/repo/space "]);
    expect(entries[1]?.path.endsWith(" ")).toBe(true);
    expect(entries[1]?.branch).toBe("spacebr");
  });
});
