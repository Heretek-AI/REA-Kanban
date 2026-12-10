import { describe, expect, test } from "bun:test";
import {
  generateOracleCases,
  type OracleSignature,
  runOracleComparison,
  scoreStage1,
  stableSerialize,
} from "../src/verifier/oracle";

/**
 * M10 oracle differential suite (spec §7 M10.2, D23): seeded
 * deterministic case generation from an approved signature,
 * honest verdicts (finite-pass ⇒ TESTED_ONLY, never PROVEN;
 * PROVEN reserved for identical-bytes proof), first-mismatch
 * preservation, and Stage-1 ground-truth scoring. Verifier-side
 * only (D16) — nothing here is reachable from agents/dispatch.
 */

const INT_SIG: OracleSignature = {
  name: "add",
  params: [
    { name: "a", kind: "int32" },
    { name: "b", kind: "int32" },
  ],
};

const add = (a: unknown, b: unknown): number => (a as number) + (b as number);

describe("generateOracleCases — seeded determinism (D23)", () => {
  test("same (signature, seed) ⇒ byte-identical cases; different seed differs", () => {
    const a = generateOracleCases(INT_SIG, 42);
    const b = generateOracleCases(INT_SIG, 42);
    expect(b).toEqual(a);
    const c = generateOracleCases(INT_SIG, 43);
    expect(c.map((x) => x.id)).toEqual(a.map((x) => x.id));
    // Random slots differ across seeds (baseline/boundary slots may not).
    const randomA = a.filter((x) => x.tag === "random").map((x) => x.args);
    const randomC = c.filter((x) => x.tag === "random").map((x) => x.args);
    expect(randomC).not.toEqual(randomA);
  });

  test("boundary coverage: 0/±1/±2/MinInt32/MaxInt32 present per int param", () => {
    const cases = generateOracleCases(INT_SIG, 1);
    const argsFor = (param: number): unknown[] =>
      cases
        .filter((c) => c.tag.startsWith(`${param === 0 ? "a" : "b"}-boundary-`))
        .map((c) => c.args[param]);
    for (const param of [0, 1]) {
      const values = argsFor(param);
      expect(values).toContain(0);
      expect(values).toContain(1);
      expect(values).toContain(-1);
      expect(values).toContain(-2147483648);
      expect(values).toContain(2147483647);
    }
    // One baseline + one malformed case always present.
    expect(cases.some((c) => c.tag === "baseline")).toBe(true);
    const malformed = cases.find((c) => c.tag === "malformed");
    expect(malformed).toBeDefined();
    expect(malformed?.args.every((v) => typeof v === "number" && Number.isNaN(v))).toBe(true);
  });

  test("float/string/bytes pools include NaN, ±Infinity, empty and NUL strings", () => {
    const sig: OracleSignature = {
      name: "mix",
      params: [
        { name: "f", kind: "float64" },
        { name: "s", kind: "string" },
        { name: "blob", kind: "bytes" },
      ],
    };
    const cases = generateOracleCases(sig, 7, { randomCount: 2 });
    const floatVals = cases
      .filter((c) => c.tag.startsWith("f-boundary-"))
      .map((c) => c.args[0] as number);
    expect(floatVals.some((v) => Number.isNaN(v))).toBe(true);
    expect(floatVals).toContain(Number.POSITIVE_INFINITY);
    expect(floatVals).toContain(Number.NEGATIVE_INFINITY);
    const stringVals = cases
      .filter((c) => c.tag.startsWith("s-boundary-"))
      .map((c) => c.args[1] as string);
    expect(stringVals).toContain("");
    expect(stringVals.some((v) => v.includes("\u0000"))).toBe(true);
    const blobVals = cases.filter((c) => c.tag.startsWith("blob-boundary-")).map((c) => c.args[2]);
    expect(blobVals).toContainEqual([]);
    expect(blobVals).toContain(null);
  });
});

describe("runOracleComparison — honest verdicts (D23)", () => {
  test("identical functions ⇒ TESTED_ONLY (never PROVEN from finite tests)", () => {
    const cases = generateOracleCases(INT_SIG, 3);
    const result = runOracleComparison({ oracleFn: add, candidateFn: add, cases });
    expect(result.verdict).toBe("TESTED_ONLY");
    expect(result.casesRun).toBe(cases.length);
    expect(result.mismatch).toBeNull();
    expect(result.caseCorpusSha256).toMatch(/^[0-9a-f]{8}$/);
  });

  test("divergent candidate ⇒ MISMATCH with first failing case preserved", () => {
    const cases = generateOracleCases(INT_SIG, 3);
    const offByOne = (a: unknown, b: unknown): number => (a as number) + (b as number) + 1;
    const result = runOracleComparison({ oracleFn: add, candidateFn: offByOne, cases });
    expect(result.verdict).toBe("MISMATCH");
    expect(result.mismatch).not.toBeNull();
    expect(result.mismatch?.caseId).toBe("case-0000-baseline");
    expect(result.mismatch?.oracleOutput).toBe("ok:0");
    expect(result.mismatch?.candidateOutput).toBe("ok:1");
    // Preserved args are the actual baseline inputs (regression corpus).
    expect(result.mismatch?.args).toEqual([0, 0]);
    expect(result.casesRun).toBe(1);
  });

  test("missing oracle/candidate or empty cases ⇒ INCONCLUSIVE (no claim)", () => {
    const cases = generateOracleCases(INT_SIG, 3);
    expect(runOracleComparison({ oracleFn: null, candidateFn: add, cases }).verdict).toBe(
      "INCONCLUSIVE",
    );
    expect(runOracleComparison({ oracleFn: add, candidateFn: null, cases }).verdict).toBe(
      "INCONCLUSIVE",
    );
    const empty = runOracleComparison({ oracleFn: add, candidateFn: add, cases: [] });
    expect(empty.verdict).toBe("INCONCLUSIVE");
    expect(empty.casesRun).toBe(0);
  });

  test("PROVEN only with identical-byte proof + all-agree; unequal digests never PROVEN", () => {
    const cases = generateOracleCases(INT_SIG, 3);
    const digest = "a".repeat(64);
    const proven = runOracleComparison({
      oracleFn: add,
      candidateFn: add,
      cases,
      proof: { kind: "identical", oracleDigest: digest, candidateDigest: digest },
    });
    expect(proven.verdict).toBe("PROVEN");

    const unequal = runOracleComparison({
      oracleFn: add,
      candidateFn: add,
      cases,
      proof: {
        kind: "identical",
        oracleDigest: digest,
        candidateDigest: "b".repeat(64),
      },
    });
    expect(unequal.verdict).toBe("TESTED_ONLY");

    // Proof supplied but candidate disagrees ⇒ MISMATCH still wins.
    const divergent = runOracleComparison({
      oracleFn: add,
      candidateFn: (a: unknown, b: unknown) => (a as number) + (b as number) + 1,
      cases,
      proof: { kind: "identical", oracleDigest: digest, candidateDigest: digest },
    });
    expect(divergent.verdict).toBe("MISMATCH");
  });

  test("throwing sides compare as thrown:<msg> (same throw agrees, different disagrees)", () => {
    const cases = generateOracleCases(INT_SIG, 3);
    const throwing = (): never => {
      throw new Error("boom");
    };
    const same = runOracleComparison({
      oracleFn: throwing,
      candidateFn: () => {
        throw new Error("boom");
      },
      cases,
    });
    expect(same.verdict).toBe("TESTED_ONLY");

    const different = runOracleComparison({
      oracleFn: throwing,
      candidateFn: add,
      cases,
    });
    expect(different.verdict).toBe("MISMATCH");
    expect(different.mismatch?.oracleOutput).toBe("thrown:boom");
  });
});

describe("stableSerialize — equality surface", () => {
  test("NaN/-0/Infinity/bigint are distinct; object key order irrelevant", () => {
    expect(stableSerialize(Number.NaN)).toBe("NaN");
    expect(stableSerialize(-0)).toBe("-0");
    expect(stableSerialize(0)).toBe("0");
    expect(stableSerialize(Number.POSITIVE_INFINITY)).toBe("Infinity");
    expect(stableSerialize(5n)).toBe("5n");
    expect(stableSerialize({ b: 1, a: 2 })).toBe(stableSerialize({ a: 2, b: 1 }));
    expect(stableSerialize([1, [2]])).toBe("[1,[2]]");
  });
});

describe("scoreStage1 — exact name/signature ground-truth scoring (D16 harness-side)", () => {
  test("exact matches counted; Jaccard-lite covers expected ∪ proposed", () => {
    const score = scoreStage1(
      [
        { canonicalKey: "pkg.A", proposedName: "alphaFn", proposedSignature: "int alphaFn(void)" },
        {
          canonicalKey: "pkg.B",
          proposedName: "betaWrong",
          proposedSignature: "int betaFn(int x)",
        },
        {
          canonicalKey: "pkg.Extra",
          proposedName: "extraFn",
          proposedSignature: "int extraFn(void)",
        },
      ],
      [
        { canonicalKey: "pkg.A", expectedName: "alphaFn", expectedSignature: "int alphaFn(void)" },
        { canonicalKey: "pkg.B", expectedName: "betaFn", expectedSignature: "int betaFn(int x);" },
        { canonicalKey: "pkg.C", expectedName: "gammaFn", expectedSignature: "int gammaFn(void)" },
      ],
    );
    expect(score.total).toBe(3);
    expect(score.nameMatches).toBe(1);
    // pkg.B signature matches once whitespace/semicolon normalization applies.
    expect(score.signatureMatches).toBe(2);
    expect(score.fullMatches).toBe(1);
    // shared keys {A,B} / union {A,B,C,Extra} = 2/4.
    expect(score.jaccardLite).toBeCloseTo(0.5);
    expect(score.rows[1]).toEqual({
      canonicalKey: "pkg.B",
      nameMatch: false,
      signatureMatch: true,
    });
  });

  test("empty both sides ⇒ Jaccard-lite 1; proposal-only ⇒ 0", () => {
    expect(scoreStage1([], []).jaccardLite).toBe(1);
    const only = scoreStage1(
      [{ canonicalKey: "pkg.X", proposedName: "xFn", proposedSignature: "int xFn(void)" }],
      [],
    );
    expect(only.jaccardLite).toBe(0);
    expect(only.nameMatches).toBe(0);
  });
});
