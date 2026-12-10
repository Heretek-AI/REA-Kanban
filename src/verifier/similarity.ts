import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Normalized-CST similarity (spec §7 M10.2, D24; Spike F adopted).
 *
 * **Verifier-side ONLY** — never imported by agents, dispatch, or
 * gates (M10 import-graph proof). Compares a candidate function
 * against ground truth by **structure only**: every node is reduced
 * to a subtree hash over its node *types* (identifiers, literals and
 * comments ignored), and similarity is the multiset Jaccard over
 * those hashes. A pure rename therefore scores 1.0; a logic
 * mutation scores strictly less (Spike F sanity shape).
 *
 * Runtime: `web-tree-sitter@0.27.2` (devDependency, MIT — pinned in
 * M10; Spike F proved it under Bun 1.4.4). The import is **dynamic**
 * and the whole parse pipeline degrades to
 * `{ verdict: "INCONCLUSIVE", score: null }` when the package, the
 * WASM runtime, or the grammar is unavailable — similarity is
 * evidence, never a gate, so absence must be honest, not fatal.
 *
 * Grammar resolution order (first hit wins):
 * 1. `REA_KANBAN_TREESITTER_DIR` env (directory holding
 *    `tree-sitter-<lang>.wasm` built artifacts),
 * 2. `<cwd>/.scratch/spike-f/` (Spike F self-built grammars),
 * 3. `<repo>/node_modules/web-tree-sitter/` (last resort hint for a
 *    future vendored grammar; absence ⇒ INCONCLUSIVE).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Languages with (Spike-F-built) grammars available to the verifier. */
export type SimilarityLanguage = "go" | "c";

/** Similarity outcome. `score` is null exactly when INCONCLUSIVE. */
export interface SimilarityResult {
  verdict: "SCORED" | "INCONCLUSIVE";
  /** Multiset-Jaccard score in [0, 1]; null when INCONCLUSIVE. */
  score: number | null;
  /** Why the verdict is what it is (never empty). */
  rationale: string;
  /** Node counts behind the score (both sides when SCORED). */
  nodes: { left: number; right: number } | null;
}

/** Options for {@link resolveGrammarPath} (tests pin a missing dir). */
export interface GrammarResolutionOpts {
  /** Skip the env override (hermetic degradation tests). */
  ignoreEnv?: boolean;
  /** Pinned search directory (replaces cwd/env resolution). */
  pinnedDir?: string;
}

// Minimal structural views of web-tree-sitter nodes (the package's
// own typings are heavy; we only need type + children traversal).
interface TsNodeLike {
  type: string;
  childCount: number;
  child(index: number): TsNodeLike | null;
  text?: string;
}

// ---------------------------------------------------------------------------
// Grammar resolution (degrades gracefully — never throws)
// ---------------------------------------------------------------------------

/** Candidate directories for `tree-sitter-<lang>.wasm`, in order. */
export function grammarSearchDirs(opts: GrammarResolutionOpts = {}): string[] {
  if (opts.pinnedDir !== undefined) return [opts.pinnedDir];
  const dirs: string[] = [];
  const envDir = opts.ignoreEnv ? undefined : process.env.REA_KANBAN_TREESITTER_DIR;
  if (envDir !== undefined && envDir.length > 0) dirs.push(envDir);
  dirs.push(join(process.cwd(), ".scratch", "spike-f"));
  dirs.push(join(process.cwd(), "node_modules", "web-tree-sitter"));
  return dirs;
}

/** Resolve the grammar WASM for `language`, or null (→ INCONCLUSIVE). */
export function resolveGrammarPath(
  language: SimilarityLanguage,
  opts: GrammarResolutionOpts = {},
): string | null {
  const fileName = `tree-sitter-${language}.wasm`;
  for (const dir of grammarSearchDirs(opts)) {
    const candidate = join(dir, fileName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Resolve the web-tree-sitter runtime WASM beside the package. */
export function resolveRuntimeWasmPath(): string | null {
  const candidate = join(process.cwd(), "node_modules", "web-tree-sitter", "web-tree-sitter.wasm");
  return existsSync(candidate) ? candidate : null;
}

// ---------------------------------------------------------------------------
// Structure-only hashing + multiset Jaccard
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit over a string (dependency-free, deterministic). */
function hashString(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Structure-only subtree hash: a node's type plus the ordered
 * hashes of its children. Identifiers, literals, operators as text
 * and comments contribute NOTHING — only the node-type skeleton.
 * (Operator tokens ARE node types in tree-sitter grammars, so a
 * changed operator still changes hashes — intended.)
 */
export function subtreeHash(node: TsNodeLike): string {
  const parts: string[] = [node.type];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    parts.push(child === null ? "null" : subtreeHash(child));
  }
  return hashString(parts.join("\x00"));
}

/** Multiset of subtree hashes over every node (root included). */
export function subtreeHashMultiset(root: TsNodeLike): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (node: TsNodeLike): void => {
    const h = subtreeHash(node);
    counts.set(h, (counts.get(h) ?? 0) + 1);
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child !== null) walk(child);
    }
  };
  walk(root);
  return counts;
}

/** Multiset Jaccard: Σ min / Σ max over the union of keys. */
export function multisetJaccard(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number>,
): number {
  let intersection = 0;
  let union = 0;
  const keys = new Set<string>([...left.keys(), ...right.keys()]);
  for (const key of keys) {
    const a = left.get(key) ?? 0;
    const b = right.get(key) ?? 0;
    intersection += Math.min(a, b);
    union += Math.max(a, b);
  }
  return union === 0 ? 1 : intersection / union;
}

// ---------------------------------------------------------------------------
// Comparison entry point (async: WASM init is async; degrades, never throws)
// ---------------------------------------------------------------------------

/** Options for {@link compareStructure}. */
export interface CompareOpts {
  /** Pinned grammar directory (tests); default resolution per header. */
  grammarDir?: string;
  /** Skip env override (hermetic degradation tests). */
  ignoreEnv?: boolean;
}

function inconclusive(rationale: string): SimilarityResult {
  return { verdict: "INCONCLUSIVE", score: null, rationale, nodes: null };
}

/**
 * Compare two source snippets structurally. NEVER throws: any
 * missing package/WASM/grammar or parse failure yields
 * INCONCLUSIVE with a rationale (similarity is evidence, not a
 * gate — D24). Scores are multiset-Jaccard over structure-only
 * subtree hashes in [0, 1]; identical structures score 1.
 */
export async function compareStructure(
  left: string,
  right: string,
  language: SimilarityLanguage,
  opts: CompareOpts = {},
): Promise<SimilarityResult> {
  try {
    const grammarPath = resolveGrammarPath(language, {
      ...(opts.grammarDir !== undefined ? { pinnedDir: opts.grammarDir } : {}),
      ...(opts.ignoreEnv !== undefined ? { ignoreEnv: opts.ignoreEnv } : {}),
    });
    if (grammarPath === null) {
      return inconclusive(
        `no tree-sitter-${language}.wasm grammar found (set REA_KANBAN_TREESITTER_DIR or build .scratch/spike-f grammars); similarity INCONCLUSIVE`,
      );
    }
    const runtimePath = resolveRuntimeWasmPath();
    if (runtimePath === null) {
      return inconclusive(
        "web-tree-sitter runtime WASM not found under node_modules; similarity INCONCLUSIVE",
      );
    }

    let mod: {
      Parser: {
        init(opts: { locateFile: (scriptName: string) => string }): Promise<void>;
        new (): {
          setLanguage(language: unknown): void;
          parse(source: string): { rootNode: TsNodeLike } | null;
          delete(): void;
        };
      };
      Language: { load(path: string): Promise<unknown> };
    };
    try {
      mod = (await import("web-tree-sitter")) as typeof mod;
    } catch (cause) {
      return inconclusive(
        `web-tree-sitter package unavailable (${cause instanceof Error ? cause.message : String(cause)}); similarity INCONCLUSIVE`,
      );
    }

    await mod.Parser.init({
      locateFile: (scriptName: string) => (scriptName.endsWith(".wasm") ? runtimePath : scriptName),
    });
    const languageObj = await mod.Language.load(grammarPath);
    const parser = new mod.Parser();
    try {
      parser.setLanguage(languageObj);
      const leftTree = parser.parse(left);
      const rightTree = parser.parse(right);
      if (leftTree === null || rightTree === null) {
        return inconclusive("tree-sitter parse returned null tree; similarity INCONCLUSIVE");
      }
      const leftHashes = subtreeHashMultiset(leftTree.rootNode);
      const rightHashes = subtreeHashMultiset(rightTree.rootNode);
      const countNodes = (m: ReadonlyMap<string, number>): number => {
        let n = 0;
        for (const v of m.values()) n += v;
        return n;
      };
      const score = multisetJaccard(leftHashes, rightHashes);
      return {
        verdict: "SCORED",
        score,
        rationale: `structure-only subtree-hash multiset Jaccard over ${countNodes(leftHashes)} vs ${countNodes(rightHashes)} nodes (identifiers/literals ignored)`,
        nodes: { left: countNodes(leftHashes), right: countNodes(rightHashes) },
      };
    } finally {
      parser.delete();
    }
  } catch (cause) {
    return inconclusive(
      `similarity pipeline failed (${cause instanceof Error ? cause.message : String(cause)}); similarity INCONCLUSIVE`,
    );
  }
}
