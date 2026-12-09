import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareStructure,
  multisetJaccard,
  resolveGrammarPath,
  subtreeHashMultiset,
} from "../src/verifier/similarity";

/**
 * M10 tree-sitter similarity suite (spec §7 M10.2, D24, Spike F):
 * renamed-only candidate scores ≫ mutated-logic candidate against
 * a tiny hand-authored Go ground truth; missing grammar degrades
 * to INCONCLUSIVE (never throws, never gates). Snippets below are
 * authored inline for this suite — no target source (D16).
 */

const ORIGINAL = `package gt

func HashString(s string) uint32 {
\tvar h uint32 = 2166136261
\tfor i := 0; i < len(s); i++ {
\t\th ^= uint32(s[i])
\t\th *= 16777619
\t}
\treturn h
}
`;

// Identifiers renamed everywhere; structure, operators and literals
// untouched ⇒ structure-only similarity must be 1.
const RENAMED = `package gt

func ComputeDigest(x string) uint32 {
\tvar acc uint32 = 2166136261
\tfor j := 0; j < len(x); j++ {
\t\tacc ^= uint32(x[j])
\t\tacc *= 16777619
\t}
\treturn acc
}
`;

// Logic mutated: extra branch, extra XOR, shifted return ⇒ score drops.
const MUTATED = `package gt

func HashString(s string) uint32 {
\tvar h uint32 = 2166136261
\tfor i := 0; i < len(s); i++ {
\t\th ^= uint32(s[i]) + 1
\t\th *= 16777619
\t\tif i%3 == 0 {
\t\t\th ^= h >> 16
\t\t}
\t}
\treturn h >> 8
}
`;

describe("multisetJaccard (pure)", () => {
  test("identical multisets ⇒ 1; disjoint ⇒ 0; both empty ⇒ 1", () => {
    const a = new Map([
      ["x", 2],
      ["y", 1],
    ]);
    expect(multisetJaccard(a, new Map(a))).toBe(1);
    expect(multisetJaccard(a, new Map([["z", 3]]))).toBe(0);
    expect(multisetJaccard(new Map(), new Map())).toBe(1);
    // counts matter: {x:2} vs {x:1,y:1} ⇒ min-sum 1 / max-sum 3.
    expect(
      multisetJaccard(
        new Map([["x", 2]]),
        new Map([
          ["x", 1],
          ["y", 1],
        ]),
      ),
    ).toBeCloseTo(1 / 3);
  });
});

describe("compareStructure — Spike-F shapes under Bun (D24)", () => {
  test("renamed-only ≫ mutated-logic vs original", async () => {
    const renamed = await compareStructure(ORIGINAL, RENAMED, "go");
    const mutated = await compareStructure(ORIGINAL, MUTATED, "go");
    // Grammar may be absent on a fresh checkout (`.scratch/` is
    // git-ignored); INCONCLUSIVE is the honest degradation — but
    // when grammars ARE present the ordering must hold loudly.
    if (renamed.verdict === "INCONCLUSIVE") {
      expect(mutated.verdict).toBe("INCONCLUSIVE");
      expect(renamed.score).toBeNull();
      expect(renamed.rationale.length).toBeGreaterThan(0);
      return;
    }
    expect(renamed.verdict).toBe("SCORED");
    expect(mutated.verdict).toBe("SCORED");
    expect(renamed.score).toBe(1);
    expect(mutated.score).not.toBeNull();
    expect(renamed.score as number).toBeGreaterThan(mutated.score as number);
    expect(renamed.nodes?.left).toBeGreaterThan(0);
    expect(renamed.nodes?.right).toBe(renamed.nodes?.left ?? -1);
  }, 30_000);

  test("identical source ⇒ score 1; empty-ish source still scored or inconclusive", async () => {
    const same = await compareStructure(ORIGINAL, ORIGINAL, "go");
    if (same.verdict === "SCORED") {
      expect(same.score).toBe(1);
    } else {
      expect(same.score).toBeNull();
    }
    const empty = await compareStructure("", ORIGINAL, "go");
    expect(["SCORED", "INCONCLUSIVE"]).toContain(empty.verdict);
  }, 30_000);
});

describe("compareStructure — graceful degradation (never throws, never gates)", () => {
  test("pinned missing grammar dir ⇒ INCONCLUSIVE with rationale", async () => {
    const missing = mkdtempSync(join(tmpdir(), "rea-kanban-nogrammar-"));
    try {
      expect(resolveGrammarPath("go", { pinnedDir: missing })).toBeNull();
      const result = await compareStructure(ORIGINAL, RENAMED, "go", { grammarDir: missing });
      expect(result.verdict).toBe("INCONCLUSIVE");
      expect(result.score).toBeNull();
      expect(result.nodes).toBeNull();
      expect(result.rationale).toContain("INCONCLUSIVE");
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
  }, 30_000);

  test("subtreeHashMultiset counts every node once (root included)", () => {
    // Minimal hand-built node tree through the exported pure helper.
    const leaf = (type: string) => ({
      type,
      childCount: 0,
      child: (_i: number) => null,
      text: "",
    });
    const root = {
      type: "root",
      childCount: 2,
      child: (i: number) => (i === 0 ? leaf("leaf") : leaf("leaf")),
      text: "",
    };
    const counts = subtreeHashMultiset(root);
    let total = 0;
    for (const v of counts.values()) total += v;
    expect(total).toBe(3);
    // Two identical leaves share one hash key with count 2.
    expect([...counts.values()].sort()).toEqual([1, 2]);
  });
});
