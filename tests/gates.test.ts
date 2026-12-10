import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { loadConfig } from "../src/config";
import { classifyFailure, FAILURE_CLASS_TABLE, runQualityGate } from "../src/gates/runner";

/**
 * M6 gates suite (spec §7 M6 acceptance, D10/D15/D23):
 * - `classifyFailure` rule table pinned row-by-row (infra: timeout,
 *   spawn ENOENT, transport; code: gate exit≠0, schema/oracle/anchor).
 * - `debugger;` staged worktree → stop-verify-gate rejects →
 *   `passed=false`, `failureClass='code'`.
 * - Clean worktree → `passed=true` (hermetic: `gateCommands=[]`, no
 *   lefthook.yml, and the real fleet stop-gate script passes on a
 *   clean diff — the script exits 0 when there are no changed files
 *   or no hygiene hits).
 * - Staged `.rea-context/` → code failure.
 * All spawns are argv arrays in temp git repos; no live agents.
 */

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

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "rea-kanban-m6gate-"));
});

afterEach(() => {
  if (tmp !== undefined && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

/** Create a tiny committed git repo `repo/` with one file. */
async function makeRepo(name = "repo"): Promise<string> {
  const repo = join(tmp, name);
  mkdirSync(repo, { recursive: true });
  await run(["git", "init", "--quiet", repo]);
  await run(["git", "-C", repo, "config", "user.email", "m6@test.local"]);
  await run(["git", "-C", repo, "config", "user.name", "M6 Test"]);
  // Fixtures must not inherit a host-global commit.gpgsign=true (CI agents
  // without a signing key would fail every commit opaquely).
  await run(["git", "-C", repo, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "hello.txt"), "hello\n", "utf8");
  await run(["git", "-C", repo, "add", "hello.txt"]);
  await run(["git", "-C", repo, "commit", "--quiet", "-m", "initial"]);
  return repo;
}

// ---------------------------------------------------------------------------
// classifyFailure rule table (D23)
// ---------------------------------------------------------------------------

describe("classifyFailure rule table (D23)", () => {
  test("infra rows: timeout, spawn ENOENT, transport, container, agent crash", () => {
    expect(classifyFailure({ kind: "timeout" })).toBe("infra");
    expect(classifyFailure({ kind: "spawn_enoent" })).toBe("infra");
    expect(classifyFailure({ kind: "transport" })).toBe("infra");
    expect(classifyFailure({ kind: "container" })).toBe("infra");
    expect(classifyFailure({ kind: "agent_crash" })).toBe("infra");
    expect(classifyFailure({ timedOut: true })).toBe("infra");
    expect(classifyFailure({ spawnError: "spawn opencode ENOENT" })).toBe("infra");
    expect(classifyFailure({ message: "request timed out after 30000ms" })).toBe("infra");
    expect(classifyFailure({ message: "connect ECONNREFUSED 127.0.0.1:4096" })).toBe("infra");
  });

  test("code rows: gate exit≠0, schema validation, oracle mismatch, anchors", () => {
    expect(classifyFailure({ kind: "exit_nonzero" })).toBe("code");
    expect(classifyFailure({ kind: "schema_validation" })).toBe("code");
    expect(classifyFailure({ kind: "gate_rejection" })).toBe("code");
    expect(classifyFailure({ kind: "oracle_mismatch" })).toBe("code");
    expect(classifyFailure({ kind: "anchor_unresolvable" })).toBe("code");
    expect(classifyFailure({ kind: "name_conflict" })).toBe("code");
    expect(classifyFailure({ exitCode: 1 })).toBe("code");
    expect(classifyFailure({ exitCode: 2, checkName: "stop-verify-gate" })).toBe("code");
    expect(classifyFailure({ message: "Zod schema validation failed" })).toBe("code");
    expect(classifyFailure({ message: "oracle MISMATCH on case 3" })).toBe("code");
    expect(classifyFailure({ message: "2/3 evidence anchors unresolvable" })).toBe("code");
  });

  test("table is exhaustive over FailureKind and consistent", () => {
    const infra = ["timeout", "spawn_enoent", "transport", "container", "agent_crash"];
    for (const k of infra)
      expect(FAILURE_CLASS_TABLE[k as keyof typeof FAILURE_CLASS_TABLE]).toBe("infra");
    for (const [k, v] of Object.entries(FAILURE_CLASS_TABLE)) {
      expect(["infra", "code"]).toContain(v);
      if (!infra.includes(k)) expect(v).toBe("code");
    }
    expect(Object.keys(FAILURE_CLASS_TABLE).length).toBe(11);
  });
});

// ---------------------------------------------------------------------------
// runQualityGate hermetic behavior
// ---------------------------------------------------------------------------

describe("runQualityGate", () => {
  test("clean worktree → passed=true (gateCommands=[], no lefthook)", async () => {
    const repo = await makeRepo();
    const config = loadConfig(repo);
    expect(config.gateCommands).toEqual([]);
    const result = await runQualityGate(repo, config);
    expect(result.passed).toBe(true);
    expect(result.failureClass).toBeNull();
    const byName = new Map(result.checks.map((c) => [c.name, c]));
    expect(byName.get("no-staged-rea-context")?.ok).toBe(true);
    expect(byName.get("stop-verify-gate")?.ok).toBe(true);
    expect(byName.get("lefthook-pre-commit")?.ok).toBe(true);
    expect(byName.get("lefthook-pre-commit")?.note).toContain("skipped");
  }, 60_000);

  test("debugger; staged → passed=false, failureClass='code'", async () => {
    const repo = await makeRepo("repo-debug");
    writeFileSync(join(repo, "app.ts"), "const x = 1;\ndebugger;\n", "utf8");
    await run(["git", "-C", repo, "add", "app.ts"]);
    const config = loadConfig(repo);
    const result = await runQualityGate(repo, config);
    expect(result.passed).toBe(false);
    expect(result.failureClass).toBe("code");
    const gate = result.checks.find((c) => c.name === "stop-verify-gate");
    expect(gate?.ok).toBe(false);
    expect(gate?.failureClass).toBe("code");
    expect(gate?.exitCode).toBe(2);
  }, 60_000);

  test("staged .rea-context/ → passed=false, failureClass='code'", async () => {
    const repo = await makeRepo("repo-ctx");
    mkdirSync(join(repo, ".rea-context"), { recursive: true });
    writeFileSync(join(repo, ".rea-context", "task.json"), "{}\n", "utf8");
    await run(["git", "-C", repo, "add", ".rea-context/task.json"]);
    const config = loadConfig(repo);
    const result = await runQualityGate(repo, config);
    expect(result.passed).toBe(false);
    expect(result.failureClass).toBe("code");
    const ctx = result.checks.find((c) => c.name === "no-staged-rea-context");
    expect(ctx?.ok).toBe(false);
    expect(ctx?.failureClass).toBe("code");
    expect(ctx?.stderr).toContain(".rea-context");
  }, 60_000);

  test("gateCommands argv are honored: failing command → code; absent binary → infra", async () => {
    const repo = await makeRepo("repo-gc");
    const failing = loadConfig(repo);
    failing.gateCommands = [["bash", "-c", "exit 3"]];
    const r1 = await runQualityGate(repo, failing);
    expect(r1.passed).toBe(false);
    expect(r1.failureClass).toBe("code");

    const absent = loadConfig(repo);
    absent.gateCommands = [["rea-kanban-definitely-missing-binary-xyz"]];
    const r2 = await runQualityGate(repo, absent);
    expect(r2.passed).toBe(false);
    expect(r2.failureClass).toBe("infra");
  }, 60_000);

  test("relative worktreePath is resolved absolute at entry (cwd/-C/env consistent)", async () => {
    const repo = await makeRepo("repo-rel");
    const config = loadConfig(repo);
    // A path relative to the process cwd (not `/`-rooted): only a
    // resolve() at the runner entry makes cwd/-C/CLAUDE_PROJECT_DIR
    // point at the same directory.
    const rel = relative(process.cwd(), repo);
    const result = await runQualityGate(rel, config);
    expect(result.passed).toBe(true);
    const ctx = result.checks.find((c) => c.name === "no-staged-rea-context");
    expect(ctx?.ok).toBe(true);
  }, 60_000);

  test("staged .rea-context/ with non-ASCII name (café) is caught via -z records", async () => {
    const repo = await makeRepo("repo-cafe");
    mkdirSync(join(repo, ".rea-context"), { recursive: true });
    writeFileSync(join(repo, ".rea-context", "café.txt"), "x\n", "utf8");
    await run(["git", "-C", repo, "add", ".rea-context/café.txt"]);
    const config = loadConfig(repo);
    const result = await runQualityGate(repo, config);
    expect(result.passed).toBe(false);
    const ctx = result.checks.find((c) => c.name === "no-staged-rea-context");
    expect(ctx?.ok).toBe(false);
    expect(ctx?.failureClass).toBe("code");
    expect(ctx?.stderr).toContain("café");
  }, 60_000);
});
