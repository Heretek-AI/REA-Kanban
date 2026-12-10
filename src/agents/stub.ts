import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BundleTask } from "../context/assembler";
import type { ReaDb } from "../db/client";
import { deleteProposalById, getProposalById, listPendingProposalsByCard } from "../db/queries";
import { C_IDENTIFIER_RE, type EvidenceAnchor, proposeSymbol } from "../symbols/registry";
import type { AgentEvent, AgentRunner, RunOpts } from "./types";

/**
 * StubRunner (spec §7 M6.1, D18/D20): deterministic offline adapter.
 *
 * Reads `<cwd>/.rea-context/task.json` (written by the M5 assembler),
 * derives a symbol proposal **purely** from the bundle evidence, and
 * submits it via `registry.proposeSymbol` (injected `ReaDb`):
 *
 * - **Name**: last segment of `canonical_key` (after the final `/`),
 *   with every non-`[A-Za-z0-9_]` run replaced by `_`, leading digits
 *   prefixed `_`, empty → `fn`; must match `C_IDENTIFIER_RE`.
 *   (`github.com/x/y.Fn` → `y_Fn` — deterministic, no randomness.)
 * - **Signature**: derived from the first instance's `decompiled_c`:
 *   the text before the first `{` (or the whole string), trimmed —
 *   the C-style signature line `int yFn(void)`. Falls back to
 *   `int <name>(void)` when no decompiled text exists.
 * - **Anchors** (the part that must satisfy M5's anchor check): one
 *   anchor per instance, `{binary_sha256, address, disasm_offset: 0}`.
 *   Offset 0 always resolves when the instance exists and its
 *   disassembly is non-empty; when disassembly is empty we fall back
 *   to the instance's first string xref, else offset 0 (the registry
 *   treats `0 ≤ off < max(1,len)` as resolvable — see
 *   `resolveAnchor`). Every anchor points at the REAL instance
 *   address/sha carried in `task.json`, so the registry accepts it.
 * - **Stage 2**: writes a stub file at
 *   `output_contract.target_file_path` (relative to the worktree)
 *   with a deterministic placeholder body derived from the name and
 *   approved-callee table — no source ever read (D16). The stub
 *   proposal is also submitted (the registry stores it as a pending
 *   proposal; M7/M9 approval still gates promotion).
 *
 * Determinism: same `task.json` ⇒ identical proposal fields, identical
 * stub file bytes, identical event sequence (modulo the proposal id,
 * which the registry derives from `now`+random — the StubRunner passes
 * a **fixed** `now` derived from `bundle_sha256` and a **fixed**
 * proposal id derived from `card_id+name+sha256(bundle)` so two runs
 * produce byte-identical stored proposals; the test asserts equality
 * of the normalized proposal input AND the stored row).
 *
 * Failure paths (all terminal `error` events, never throws across the
 * stream): missing `task.json` → `error('infra', …)` (a dispatch bug,
 * not a code failure); empty instances → `error('code', …)` (bundle
 * contract violated — unresolvable anchors would fail anyway);
 * registry rejection (`conflict`/`unresolvable_anchor`/`invalid_name`)
 * → `error('code', reason)` because D23 maps all three to
 * `failure_class='code'`.
 */

/** Derive a C identifier from a Go canonical key (deterministic). */
export function stubNameFromCanonicalKey(canonicalKey: string): string {
  const tail = canonicalKey.split("/").pop() ?? canonicalKey;
  let name = tail.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (name.length === 0) name = "fn";
  if (/^[0-9]/.test(name)) name = `_${name}`;
  if (!C_IDENTIFIER_RE.test(name)) name = "fn";
  return name;
}

/** Derive a C-style signature from the first instance's decompiled C. */
export function stubSignatureFromDecompiled(decompiledC: string | undefined, name: string): string {
  if (decompiledC !== undefined && decompiledC.trim().length > 0) {
    const brace = decompiledC.indexOf("{");
    const head = (brace >= 0 ? decompiledC.slice(0, brace) : decompiledC).trim();
    // Take the last statement-ish line (decompiled bodies may lead with
    // comments); a single-line head is the common case.
    const lines = head
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const last = lines[lines.length - 1] ?? "";
    if (last.length > 0 && last.includes("(")) return last;
    if (head.length > 0) return head.split("\n")[0]?.trim() ?? head;
  }
  return `int ${name}(void)`;
}

/** Build resolvable anchors from bundle instances (pure, exported for tests). */
export function stubAnchorsFromInstances(instances: BundleTask["instances"]): EvidenceAnchor[] {
  const anchors: EvidenceAnchor[] = [];
  for (const inst of instances) {
    const disasm = typeof inst.disassembly === "string" ? inst.disassembly : "";
    const strings = Array.isArray(inst.strings) ? inst.strings.map(String) : [];
    if (disasm.length > 0) {
      anchors.push({ binary_sha256: inst.binary_sha256, address: inst.address, disasm_offset: 0 });
    } else if (strings.length > 0) {
      anchors.push({
        binary_sha256: inst.binary_sha256,
        address: inst.address,
        string_xref: strings[0] as string,
      });
    } else {
      anchors.push({ binary_sha256: inst.binary_sha256, address: inst.address, disasm_offset: 0 });
    }
  }
  return anchors;
}

export interface StubRunnerOptions {
  /** Fixed `now` for proposal ids (defaults to a bundle-derived stamp). */
  now?: string;
  /** Injectable `sleep` argv delay — tests only; no real CLI needed. */
  /** @internal delay in ms before emitting (simulates a slow agent). */
  delayMs?: number;
}

export class StubRunner implements AgentRunner {
  readonly name = "stub" as const;
  private readonly reaDb: ReaDb;
  private readonly opts: StubRunnerOptions;
  private aborted = false;

  constructor(reaDb: ReaDb, opts: StubRunnerOptions = {}) {
    this.reaDb = reaDb;
    this.opts = opts;
  }

  async *run(runOpts: RunOpts): AsyncIterable<AgentEvent> {
    this.aborted = false;
    const { cwd } = runOpts;
    if (this.opts.delayMs !== undefined && this.opts.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.opts.delayMs as number));
      if (this.aborted) {
        yield { type: "error", message: "stub run aborted", failureClass: "infra" };
        return;
      }
    }

    const taskPath = join(cwd, ".rea-context", "task.json");
    if (!existsSync(taskPath)) {
      yield {
        type: "error",
        message: `StubRunner: no bundle at ${taskPath} (assembleBundle must run first)`,
        failureClass: "infra",
      };
      return;
    }

    let task: BundleTask;
    try {
      task = JSON.parse(readFileSync(taskPath, "utf8")) as BundleTask;
    } catch (cause) {
      yield {
        type: "error",
        message: `StubRunner: task.json is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        failureClass: "code",
      };
      return;
    }

    const instances = Array.isArray(task.instances) ? task.instances : [];
    if (instances.length === 0) {
      yield {
        type: "error",
        message: "StubRunner: bundle carries no instances (nothing to anchor against)",
        failureClass: "code",
      };
      return;
    }

    const name = stubNameFromCanonicalKey(task.canonical_key);
    const first = instances[0] as BundleTask["instances"][number];
    const signature = stubSignatureFromDecompiled(first.decompiled_c, name);
    const anchors = stubAnchorsFromInstances(instances);
    const summary = `stub proposal for ${task.canonical_key} (${instances.length} instance(s), depth=${task.report_depth})`;

    yield {
      type: "text",
      text: `stub: proposing ${name} for ${task.canonical_key} from ${instances.length} instance(s)`,
    };
    if (this.aborted) {
      yield { type: "error", message: "stub run aborted", failureClass: "infra" };
      return;
    }

    // Deterministic proposal id + timestamp (same bundle ⇒ same row).
    // Idempotency: if THIS deterministic proposal is already stored
    // pending (a prior StubRunner pass over the same bundle), short-
    // circuit to the identical event sequence instead of throwing on
    // the PK — same input ⇒ same output, byte-for-byte (D23).
    const bundleSha = typeof task.bundle_sha256 === "string" ? task.bundle_sha256 : "";
    const now = this.opts.now ?? "2026-12-09T00:00:00.000Z";
    const proposalId = `prop:stub:${task.card_id}:${name}:${bundleSha.slice(0, 16)}`;
    // PR1 CR2: after rejection the SAME deterministic id exists as a
    // `rejected` row (pending-only lookup misses it → plain INSERT
    // violates the PK and dispatch misclassifies it as infra). Delete
    // the rejected row so the replayed bundle resubmits cleanly;
    // a `pending` row still short-circuits below (idempotent replay).
    const priorRow = getProposalById(this.reaDb, proposalId);
    if (priorRow !== null && priorRow.status === "rejected") {
      deleteProposalById(this.reaDb, proposalId);
    }
    const existing = listPendingProposalsByCard(this.reaDb, task.card_id).find(
      (p) => p.id === proposalId,
    );
    if (existing !== undefined) {
      yield {
        type: "text",
        text: `stub: proposal ${existing.id} pending (computed confidence ${existing.confidence})`,
      };
      if (this.aborted) {
        yield { type: "error", message: "stub run aborted", failureClass: "infra" };
        return;
      }
      if (task.stage === 2) {
        const contract = task.output_contract ?? {};
        const relPath =
          typeof contract.target_file_path === "string" ? contract.target_file_path : null;
        if (
          relPath !== null &&
          relPath.length > 0 &&
          !relPath.startsWith("/") &&
          !relPath.includes("..")
        ) {
          const target = join(cwd, relPath);
          mkdirSync(dirname(target), { recursive: true });
          const body = [
            `// rea-kanban stub (deterministic) — ${name}`,
            `// canonical_key: ${task.canonical_key}`,
            `// package stub — replace with a real reimplementation`,
          ];
          if (typeof contract.target_language === "string") {
            body.push(`// target_language: ${contract.target_language}`);
          }
          body.push("", `func ${name}Stub() {}`);
          writeFileSync(target, `${body.join("\n")}\n`, "utf8");
          yield { type: "text", text: `stub: wrote ${relPath}` };
        }
      }
      yield {
        type: "done",
        reason: "stop",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
      return;
    }

    const result = proposeSymbol(
      this.reaDb,
      {
        cardId: task.card_id,
        kind: "function",
        proposedName: name,
        cSignature: signature,
        summary,
        algorithmNotes:
          task.report_depth === "deep"
            ? "stub: deterministic placeholder algorithm notes (deep depth)"
            : undefined,
        typesJson:
          task.report_depth === "deep"
            ? JSON.stringify({ params: [], returns: "int", structs: {} })
            : undefined,
        evidence: { anchors },
        confidenceAdvisory: 1,
      },
      { now, id: proposalId },
    );

    if (!result.ok) {
      yield {
        type: "error",
        message: `StubRunner proposal rejected (${result.code}): ${result.reason}`,
        failureClass: "code",
      };
      return;
    }

    yield {
      type: "text",
      text: `stub: proposal ${result.proposalId} pending (computed confidence ${result.computedConfidence})`,
    };
    if (this.aborted) {
      yield { type: "error", message: "stub run aborted", failureClass: "infra" };
      return;
    }

    // Stage 2: write the deterministic stub file named by the contract.
    if (task.stage === 2) {
      const contract = task.output_contract ?? {};
      const relPath =
        typeof contract.target_file_path === "string" ? contract.target_file_path : null;
      if (
        relPath !== null &&
        relPath.length > 0 &&
        !relPath.startsWith("/") &&
        !relPath.includes("..")
      ) {
        const target = join(cwd, relPath);
        mkdirSync(dirname(target), { recursive: true });
        const body = [
          `// rea-kanban stub (deterministic) — ${name}`,
          `// canonical_key: ${task.canonical_key}`,
          `// package stub — replace with a real reimplementation`,
        ];
        if (typeof contract.target_language === "string") {
          body.push(`// target_language: ${contract.target_language}`);
        }
        body.push("", `func ${name}Stub() {}`);
        writeFileSync(target, `${body.join("\n")}\n`, "utf8");
        yield { type: "text", text: `stub: wrote ${relPath}` };
      }
    }

    yield {
      type: "done",
      reason: "stop",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    };
  }

  abort(): void {
    this.aborted = true;
  }
}
