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

  test("branch names are rea/fn-<slug>-s<stage>", () => {
    expect(branchNameFor("github.com/x/y.Fn", 1)).toBe("rea/fn-github-com-x-y-fn-s1");
    expect(branchNameFor("github.com/x/y.Fn", 2)).toBe("rea/fn-github-com-x-y-fn-s2");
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
    expect(Array.isArray(pruned)).toBe(true);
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

    // Consumed exactly once: second assembly has no comments.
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
