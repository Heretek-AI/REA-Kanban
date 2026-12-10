import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/**
 * Git worktree manager (spec §7 M5.1, D7/D17).
 *
 * Every git invocation is an argv-array spawn (`Bun.spawn(["git", …])`) —
 * no shell strings anywhere (spec §2 hard rule). Worktrees live under
 * `<dataDir>/worktrees/<cardId>/` outside the target repo (D17) and are
 * registered against it; one branch per card:
 * `rea/fn-<slug>-<hash8(symbol)>-s<stage>` (digest keeps `pkg.Foo` /
 * `pkg.foo` distinct — PR1#5).
 *
 * Failure discipline:
 * - {@link mergeWorktreeBranch} never force-merges; conflict/dirty tree
 *   yields a typed {@link WorktreeMergeError} carrying the conflicting
 *   files the caller can surface verbatim.
 * - {@link removeWorktree} refuses a dirty worktree unless `force`.
 * - Path validation rejects `..` escapes before any spawn; a linked
 *   worktree's `.git` is a FILE, so membership is proven with
 *   `git -C <dir> rev-parse --is-inside-work-tree` (spec §8.8).
 */

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Base class for every worktree-manager failure (typed, no bare throws). */
export class WorktreeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WorktreeError";
    this.code = code;
  }
}

/** Merge failure: conflict, dirty tree, or unknown branch/base. Never forced. */
export class WorktreeMergeError extends WorktreeError {
  readonly conflictingFiles: string[];
  constructor(message: string, conflictingFiles: string[] = []) {
    super("merge_failed", message);
    this.name = "WorktreeMergeError";
    this.conflictingFiles = conflictingFiles;
  }
}

/** Refusing to remove a dirty worktree without `force`. */
export class WorktreeDirtyError extends WorktreeError {
  constructor(message: string) {
    super("worktree_dirty", message);
    this.name = "WorktreeDirtyError";
  }
}

/** A path argument escaped its required root (spec §2 path containment). */
export class WorktreePathError extends WorktreeError {
  constructor(message: string) {
    super("bad_path", message);
    this.name = "WorktreePathError";
  }
}

// ---------------------------------------------------------------------------
// Slug / branch naming (D7)
// ---------------------------------------------------------------------------

/** Max length of the slug segment of a card branch name. */
export const MAX_SLUG_LENGTH = 40;

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/**
 * Slugify a Go symbol for branch names / path segments (spec §8.5): `/`
 * and `.` separators, every run of non-alphanumerics collapses to `-`,
 * lowercase, leading/trailing `-` trimmed. When the slug exceeds
 * {@link MAX_SLUG_LENGTH} characters it is truncated and suffixed with
 * `-<8 hex sha256>` of the ORIGINAL symbol so distinct long symbols
 * never collide. Symbols containing only separators slugify to `fn`.
 */
export function slugifySymbol(symbol: string): string {
  const base = symbol
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (base.length === 0) return "fn";
  if (base.length <= MAX_SLUG_LENGTH) return base;
  const cut = base.slice(0, MAX_SLUG_LENGTH - 9).replace(/-+$/g, "");
  return `${cut}-${shortHash(symbol)}`;
}

/**
 * Card branch name `rea/fn-<slug>-<hash8>-s<stage>` (D7 + PR1#5). The
 * slug alone collides for `pkg.Foo` vs `pkg.foo` (both slugify to
 * `pkg-foo`), so EVERY branch carries a stable 8-hex sha256 digest of
 * the original symbol. The Go symbol here is the logical's canonical
 * key (or display name fallback) — never raw interpolated into a
 * shell string (spec §8.5).
 */
export function branchNameFor(symbol: string, stage: number): string {
  if (stage !== 1 && stage !== 2) {
    throw new WorktreeError("bad_stage", `stage must be 1 or 2, got ${stage}`);
  }
  return `rea/fn-${slugifySymbol(symbol)}-${shortHash(symbol)}-s${stage}`;
}

/** Default worktree path for a card: `<dataDir>/worktrees/<cardId>`. */
export function worktreePathFor(dataDir: string, cardId: string): string {
  if (cardId.includes("/") || cardId.includes("\\") || cardId.includes("..")) {
    throw new WorktreePathError(`cardId must be a single path segment: ${cardId}`);
  }
  return join(dataDir, "worktrees", cardId);
}

// ---------------------------------------------------------------------------
// Path validation
// ---------------------------------------------------------------------------

/**
 * Resolve `candidate` against `root` and require the result to stay
 * inside `root` (exact boundary: never the root itself for a worktree,
 * never `..`-escaping). Returns the absolute, `..`-free path.
 */
export function assertInsideRoot(root: string, candidate: string): string {
  const absRoot = resolve(root);
  const abs = resolve(candidate);
  const rel = abs.startsWith(absRoot + sep) ? abs.slice(absRoot.length + 1) : null;
  if (rel === null || rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new WorktreePathError(`path ${candidate} escapes root ${root}`);
  }
  return abs;
}

/** Require `path` to contain no `..` segment (pre-spawn sanity check). */
export function assertNoParentTraversal(path: string, label: string): void {
  const parts = path.split(/[\\/]/);
  if (parts.includes("..")) {
    throw new WorktreePathError(`${label} contains a '..' segment: ${path}`);
  }
}

// ---------------------------------------------------------------------------
// argv-array git runner
// ---------------------------------------------------------------------------

interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run one `git` argv array to completion (argv only, never a shell string). */
async function runGit(argv: string[], cwd?: string): Promise<GitResult> {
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
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

function gitError(argv: string[], result: GitResult): WorktreeError {
  const tail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ");
  return new WorktreeError(
    "git_failed",
    `git ${argv.slice(1).join(" ")} failed (${result.exitCode}): ${tail}`,
  );
}

/**
 * True when `dir` proves inside a git work tree via
 * `git -C <dir> rev-parse --is-inside-work-tree` — the only sound probe
 * for linked worktrees whose `.git` is a file (spec §8.8).
 */
export async function isInsideWorkTree(dir: string): Promise<boolean> {
  assertNoParentTraversal(dir, "dir");
  const result = await runGit(["git", "-C", dir, "rev-parse", "--is-inside-work-tree"]);
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

/** Current HEAD sha of the repo at `repoPath` (via `rev-parse HEAD`). */
export async function headSha(repoPath: string): Promise<string> {
  const result = await runGit(["git", "-C", repoPath, "rev-parse", "HEAD"]);
  if (result.exitCode !== 0) throw gitError(["git", "-C", repoPath, "rev-parse", "HEAD"], result);
  return result.stdout.trim();
}

// ---------------------------------------------------------------------------
// createWorktree
// ---------------------------------------------------------------------------

/**
 * Create a linked worktree at `worktreePath` on a NEW branch
 * `branchName` cut from `baseRef` (default HEAD). The parent dir is
 * created. Rejects: a `..`-traversing path, a non-card branch name, an
 * already-registered worktree at the path, or a branch that already
 * exists (git enforces the last two; the checks here keep the crate's
 * diagnostics deterministic). Worktrees live under
 * `<dataDir>/worktrees/<cardId>/` (D17) — see {@link worktreePathFor}.
 */
export async function createWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  baseRef?: string,
): Promise<{ worktreePath: string; branchName: string }> {
  assertNoParentTraversal(repoPath, "repoPath");
  assertNoParentTraversal(worktreePath, "worktreePath");
  if (!branchName.startsWith("rea/fn-")) {
    throw new WorktreeError(
      "bad_branch",
      `branch must match rea/fn-<slug>-s<stage>: ${branchName}`,
    );
  }
  if (existsSync(join(worktreePath, ".git"))) {
    throw new WorktreeError("worktree_exists", `worktree already registered: ${worktreePath}`);
  }
  mkdirSync(resolve(worktreePath, ".."), { recursive: true });
  const base = baseRef ?? "HEAD";
  const argv = ["git", "-C", repoPath, "worktree", "add", "-b", branchName, worktreePath, base];
  const result = await runGit(argv);
  if (result.exitCode !== 0) throw gitError(argv, result);
  return { worktreePath, branchName };
}

// ---------------------------------------------------------------------------
// getWorktreeDiff
// ---------------------------------------------------------------------------

/**
 * Combined staged+unstaged TRACKED diff text of a worktree (never
 * shell quoting): `git diff HEAD` covers staged+unstaged tracked
 * changes. Untracked files are APPENDED as additions (PR1#6) via
 * `git status --porcelain` + `git diff --no-index /dev/null <file>`
 * per file — the index is never mutated. Returns "" for a clean
 * worktree. Validates work-tree membership first (a linked
 * worktree's `.git` is a file — membership comes from git).
 */
export async function getWorktreeDiff(worktreePath: string): Promise<string> {
  assertNoParentTraversal(worktreePath, "worktreePath");
  if (!(await isInsideWorkTree(worktreePath))) {
    throw new WorktreeError("not_a_worktree", `not inside a work tree: ${worktreePath}`);
  }
  const argv = ["git", "-C", worktreePath, "diff", "HEAD"];
  const result = await runGit(argv);
  if (result.exitCode !== 0) throw gitError(argv, result);
  const parts: string[] = [];
  if (result.stdout.length > 0) parts.push(result.stdout);

  const statusArgv = ["git", "-C", worktreePath, "status", "--porcelain"];
  const status = await runGit(statusArgv);
  if (status.exitCode !== 0) throw gitError(statusArgv, status);
  for (const line of status.stdout.split("\n")) {
    if (!line.startsWith("?? ")) continue;
    const rel = line
      .slice(3)
      .trim()
      .replace(/^"(.*)"$/, "$1");
    if (rel.length === 0) continue;
    // Untracked directories: expand to the files git would report.
    const abs = join(worktreePath, rel);
    const files =
      existsSync(abs) && rel.endsWith("/") ? await listUntrackedFiles(worktreePath, rel) : [rel];
    for (const f of files) {
      const diffArgv = ["git", "-C", worktreePath, "diff", "--no-index", "--", "/dev/null", f];
      const d = await runGit(diffArgv);
      // `git diff --no-index` exits 1 when differences exist — normal here.
      if (d.exitCode !== 0 && d.exitCode !== 1) throw gitError(diffArgv, d);
      if (d.stdout.length > 0) parts.push(d.stdout);
    }
  }
  return parts.join("");
}

/** List untracked files under one untracked directory (porcelain -uall scoped). */
async function listUntrackedFiles(worktreePath: string, dirRel: string): Promise<string[]> {
  const argv = ["git", "-C", worktreePath, "status", "--porcelain", "-uall", "--", dirRel];
  const result = await runGit(argv);
  if (result.exitCode !== 0) throw gitError(argv, result);
  const files: string[] = [];
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("?? ")) {
      const rel = line
        .slice(3)
        .trim()
        .replace(/^"(.*)"$/, "$1");
      if (rel.length > 0) files.push(rel);
    }
  }
  return files.sort();
}

/** True when the worktree has any uncommitted change (staged or not). */
export async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  assertNoParentTraversal(worktreePath, "worktreePath");
  const argv = ["git", "-C", worktreePath, "status", "--porcelain"];
  const result = await runGit(argv);
  if (result.exitCode !== 0) throw gitError(argv, result);
  return result.stdout.trim().length > 0;
}

// ---------------------------------------------------------------------------
// mergeWorktreeBranch
// ---------------------------------------------------------------------------

export interface MergeResult {
  /** The merge commit sha (or HEAD sha when already up to date). */
  mergeSha: string;
  /** True when the branch was already contained in baseRef (no merge). */
  alreadyUpToDate: boolean;
}

/**
 * Merge `branchName` into `baseRef` (default: current HEAD branch)
 * with `--no-ff` so every card lands as an auditable merge commit
 * (D14). NEVER force: a dirty main tree, a conflict, or an unknown
 * ref yields a typed {@link WorktreeMergeError} — conflicts leave the
 * tree mid-merge for human inspection, never auto-resolved, never
 * `merge --abort`ed silently (the abort happens only after the
 * conflicting-file list is built, so the caller can report it).
 */
export async function mergeWorktreeBranch(
  repoPath: string,
  branchName: string,
  baseRef?: string,
): Promise<MergeResult> {
  assertNoParentTraversal(repoPath, "repoPath");
  assertNoParentTraversal(branchName, "branchName");

  const base = baseRef ?? "HEAD";
  const status = await runGit(["git", "-C", repoPath, "status", "--porcelain"]);
  if (status.exitCode !== 0) throw gitError(["git", "-C", repoPath, "status"], status);
  if (status.stdout.trim().length > 0) {
    throw new WorktreeMergeError(
      `refusing to merge ${branchName}: main worktree is dirty:\n${status.stdout.trim().slice(0, 2000)}`,
    );
  }

  // Verify both refs exist before attempting the merge.
  for (const ref of [base, branchName]) {
    const check = await runGit(["git", "-C", repoPath, "rev-parse", "--verify", ref]);
    if (check.exitCode !== 0) {
      throw new WorktreeMergeError(`mergeWorktreeBranch: unknown ref ${ref}`);
    }
  }

  const tree = await runGit(["git", "-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (tree.exitCode !== 0) throw gitError(["git", "-C", repoPath, "rev-parse"], tree);
  const currentBranch = tree.stdout.trim();
  if (base !== "HEAD" && currentBranch !== base) {
    const sw = await runGit(["git", "-C", repoPath, "checkout", base]);
    if (sw.exitCode !== 0) throw gitError(["git", "-C", repoPath, "checkout", base], sw);
  }

  const mergeArgv = [
    "git",
    "-C",
    repoPath,
    "merge",
    "--no-ff",
    "-m",
    `Merge branch '${branchName}'`,
    branchName,
  ];
  const merged = await runGit(mergeArgv);
  if (merged.exitCode !== 0) {
    const names = await runGit(["git", "-C", repoPath, "diff", "--name-only", "--diff-filter=U"]);
    const files = names.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .sort();
    await runGit(["git", "-C", repoPath, "merge", "--abort"]);
    throw new WorktreeMergeError(
      `merge of ${branchName} failed: ${(merged.stderr || merged.stdout).trim().split("\n").slice(-3).join(" | ")}`,
      files,
    );
  }

  const out = merged.stdout;
  const sha = await headSha(repoPath);
  return { mergeSha: sha, alreadyUpToDate: out.includes("Already up to date") };
}

// ---------------------------------------------------------------------------
// removeWorktree / pruneOrphanWorktrees
// ---------------------------------------------------------------------------

export interface RemoveWorktreeOptions {
  /** Delete the card branch after removal (`--force` segment semantics). */
  deleteBranch?: boolean;
  /**
   * Allow removal of a dirty worktree. Default false: dirty trees are
   * refused with {@link WorktreeDirtyError} — card work is never
   * silently discarded (D14 approval removes the worktree only after
   * a successful merge).
   */
  force?: boolean;
}

/**
 * Safely remove a linked worktree registered against `repoPath`.
 * Refuses (typed {@link WorktreeDirtyError}) when the worktree is
 * dirty and `force` is not set. With `deleteBranch`, deletes the
 * card branch afterwards. Never deletes a directory that is not a
 * registered worktree of this repo (git itself enforces this).
 */
export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  opts: RemoveWorktreeOptions = {},
): Promise<{ removed: boolean; branchDeleted: boolean }> {
  assertNoParentTraversal(repoPath, "repoPath");
  assertNoParentTraversal(worktreePath, "worktreePath");
  assertNoParentTraversal(branchName, "branchName");

  if (opts.force !== true && (await isWorktreeDirty(worktreePath))) {
    throw new WorktreeDirtyError(
      `refusing to remove dirty worktree ${worktreePath} (pass force:true to override)`,
    );
  }
  const argv = [
    "git",
    "-C",
    repoPath,
    "worktree",
    "remove",
    ...(opts.force === true ? ["--force"] : []),
    worktreePath,
  ];
  const result = await runGit(argv);
  if (result.exitCode !== 0) throw gitError(argv, result);

  let branchDeleted = false;
  if (opts.deleteBranch === true) {
    const del = await runGit(["git", "-C", repoPath, "branch", "-D", branchName]);
    if (del.exitCode !== 0)
      throw gitError(["git", "-C", repoPath, "branch", "-D", branchName], del);
    branchDeleted = true;
  }
  return { removed: true, branchDeleted };
}

/** One registered worktree as parsed from `git worktree list --porcelain`. */
export interface WorktreeListEntry {
  path: string;
  branch: string | null;
  head: string | null;
  bare: boolean;
}

/** Parse `git worktree list --porcelain` output (deterministic, sorted by path in callers). */
export function parseWorktreeList(porcelain: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const raw of porcelain.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length).trim(),
        branch: null,
        head: null,
        bare: false,
      };
      entries.push(current);
    } else if (current !== null && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current !== null && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (current !== null && line === "bare") {
      current.bare = true;
    }
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Parse `git worktree list --porcelain -z` output (PR1 CR2): verified
 * against Git 2.56.1 — with `-z` EVERY field line is its own
 * NUL-terminated record (`worktree <path>\0HEAD <sha>\0branch …\0\0`,
 * entries separated by a double NUL, NO embedded newlines; paths are
 * verbatim, so a trailing-space path round-trips exactly). Only the
 * `worktree ` field prefix is removed; the remainder is the path
 * byte-for-byte.
 */
export function parseWorktreeListPorcelainZ(zOutput: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const field of zOutput.split("\0")) {
    if (field.length === 0) {
      // Double NUL = entry boundary (also the stream terminator).
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      current = {
        path: field.slice("worktree ".length),
        branch: null,
        head: null,
        bare: false,
      };
      entries.push(current);
    } else if (current !== null && field.startsWith("HEAD ")) {
      current.head = field.slice("HEAD ".length).trim();
    } else if (current !== null && field.startsWith("branch ")) {
      current.branch = field.slice("branch ".length).replace("refs/heads/", "").trim();
    } else if (current !== null && field.trim() === "bare") {
      current.bare = true;
    }
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Prune orphan worktree registrations (directories deleted out from
 * under git) via `git worktree prune`. Returns the paths that
 * DISAPPEARED from `git worktree list --porcelain` across the prune
 * (before/after comparison, PR1#7 — never parses prune's own
 * human-readable stdout), sorted.
 */
export async function pruneOrphanWorktrees(repoPath: string): Promise<string[]> {
  assertNoParentTraversal(repoPath, "repoPath");
  // PR1 CR2: `-z` porcelain preserves exact paths (trailing spaces,
  // non-ASCII) — text mode trims/quotes and loses them.
  const listArgv = ["git", "-C", repoPath, "worktree", "list", "--porcelain", "-z"];
  const before = await runGit(listArgv);
  if (before.exitCode !== 0)
    throw gitError(["git", "-C", repoPath, "worktree", "list", "-z"], before);
  const known = new Set(parseWorktreeListPorcelainZ(before.stdout).map((e) => e.path));

  const prune = await runGit(["git", "-C", repoPath, "worktree", "prune", "-v"]);
  if (prune.exitCode !== 0) throw gitError(["git", "-C", repoPath, "worktree", "prune"], prune);

  const after = await runGit(listArgv);
  if (after.exitCode !== 0)
    throw gitError(["git", "-C", repoPath, "worktree", "list", "-z"], after);
  const remaining = new Set(parseWorktreeListPorcelainZ(after.stdout).map((e) => e.path));
  return [...known].filter((p) => !remaining.has(p)).sort();
}

/**
 * Canonicalize a path for registry comparison (realpath when it
 * exists, else the lexical resolution). Exported for callers that
 * compare worktree paths against `git worktree list` output.
 */
export function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
