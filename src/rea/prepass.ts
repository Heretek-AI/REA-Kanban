import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PREPASS_PINS } from "../config";
import {
  parseUnstripDocument,
  parseUnstripXrefs,
  type UnstripDocument,
  type UnstripFunction,
} from "./schema";

/**
 * Go pclntab pre-pass (spec D22, §7 M3.3) — deterministic metadata beside
 * the REA dump, never a decompilation path (D3 clarification).
 *
 * Winner (Spike D-b bake-off): **unstrip 2.2.0** (Apache-2.0, pinned in
 * `PREPASS_PINS`). GoReSym v3.4.1 is the documented fallback. `diec`
 * fingerprinting stays NOT VERIFIED (404 after 3 bounded attempts in M0);
 * {@link fingerprintBinary} is the no-op seam, with no download attempted.
 *
 * Binary resolution (never a hardcoded absolute path in tracked code):
 *   1. `UNSTRIP_BIN` env (when `prepassTool` is `unstrip`),
 *   2. the pinned scratch binary `.scratch/tools/unstrip` resolved
 *      relative to the repo root (`process.cwd()`),
 *   3. `which unstrip` on PATH.
 * The resolved binary's SHA-256 is verified against
 * `PREPASS_PINS.unstrip.binarySha256` before EVERY spawn (PR1 #8: env,
 * scratch, and PATH resolutions alike — a tampered/swapped binary is
 * never auto-approved into the D22 symbol trust path). The bare PATH name
 * `"unstrip"` is resolved to an absolute file first; if it cannot be
 * resolved to a file, verification fails closed.
 */

export type FunctionOrigin = "own" | "stdlib" | "runtime" | "vendor";

/** One normalized pre-pass function record. */
export interface PrepassFunction {
  /** Bare Go symbol path (unstrip `name`), e.g. `fmt.Sprintf`. */
  goSymbol: string;
  /** Virtual address (decimal from unstrip → lowercase `0x…` in importer). */
  address: number;
  /** Function byte size (end − address). */
  sizeBytes: number;
  /** Recovered Go-syntax signature (`(args) results`), when present. */
  signature: string | null;
  /** How the signature was recovered (`reflection`/`stdlib`), when present. */
  signatureSource: "reflection" | "stdlib" | null;
  /** Source file from pclntab, when present. */
  file: string | null;
  /** D22 origin classification derived from the symbol path. */
  origin: FunctionOrigin;
}

/** One normalized pre-pass call edge (from `unstrip --xrefs`). */
export interface PrepassEdge {
  callerAddr: number;
  calleeAddr: number;
  callerName: string;
  calleeName: string;
}

/** Normalized pre-pass output for one binary. */
export interface PrepassResult {
  /** Main module path from buildinfo (e.g. `github.com/yetone/magpie`). */
  mainModule: string | null;
  goVersion: string | null;
  functions: PrepassFunction[];
  edges: PrepassEdge[];
}

/** Per-binary fingerprint JSON (diec seam; `null` while diec is unverified). */
export interface BinaryFingerprint {
  tool: string;
  version: string;
  compiler: string | null;
  packer: string | null;
}

/**
 * No-op fingerprint seam (D22 optional `diec` hook).
 *
 * `diec` is NOT VERIFIED (M0: not installed; GitHub releases endpoint
 * returned HTTP 404 after 3 bounded attempts — see docs/NOTES.md). This
 * seam returns `null` and never downloads; a future milestone may wire a
 * pinned diec release obtained via the project's own download page.
 * Recorded as NOT VERIFIED again in the M3 NOTES section.
 */
export function fingerprintBinary(_binaryPath: string): BinaryFingerprint | null {
  return null;
}

/**
 * Go standard-library package roots (single-segment names with no dot:
 * `fmt`, `net`, `crypto`, `internal`, `runtime`, …). A bare `pkg.Func`
 * name whose root is in this set is stdlib; a dotted module root
 * (`github.com/…`, `modernc.org/…`, `golang.org/x/…`, `vendor/…`) that is
 * not the main module is vendor. The set below is Go's public stdlib
 * package list (top-level dirs of GOROOT/src) — derived from the Spike D-b
 * census (top segments: net, crypto, internal, runtime, slices, encoding,
 * reflect, os, sync, math, time, …) plus the remaining GOROOT roots.
 */
export const STDLIB_ROOTS: ReadonlySet<string> = new Set([
  "archive",
  "arena",
  "bufio",
  "builtin",
  "bytes",
  "cmp",
  "compress",
  "container",
  "context",
  "crypto",
  "database",
  "debug",
  "embed",
  "encoding",
  "errors",
  "expvar",
  "flag",
  "fmt",
  "go",
  "hash",
  "html",
  "image",
  "index",
  "io",
  "iter",
  "log",
  "maps",
  "math",
  "mime",
  "net",
  "os",
  "path",
  "plugin",
  "reflect",
  "regexp",
  "runtime",
  "slices",
  "sort",
  "strconv",
  "strings",
  "structs",
  "sync",
  "syscall",
  "testing",
  "text",
  "time",
  "unicode",
  "unsafe",
  "vendor/internal",
  "weak",
]);

/** Package root of a Go symbol: text before the first `.` after the last `/`. */
export function goPackageRoot(symbol: string): string {
  const lastSlash = symbol.lastIndexOf("/");
  const searchFrom = lastSlash + 1;
  const dot = symbol.indexOf(".", searchFrom);
  return dot === -1 ? symbol : symbol.slice(0, dot);
}

/**
 * Classify a Go symbol's origin (D22). Rule (documented, deterministic):
 *
 * - `runtime.*` → `runtime` (compiler runtime, incl. `runtime/cgo.*`).
 * - compiler-generated `type:.…` / `go:…` names → `stdlib` (they carry no
 *   user code; 3,604 `type:.eq.*` entries on magpie).
 * - main-module prefix (`<mainModule>/…` or the bare `<mainModule>.…`) and
 *   the `main` package itself → `own`. (Spike D-b: `github.com/yetone/magpie`
 *   prefix reproduces the bake-off's exact 37,567/37,691 own-module counts.)
 * - single-segment stdlib root (no dot in the first path segment, root in
 *   {@link STDLIB_ROOTS}) → `stdlib` (`fmt.`, `net/http.`, `internal/abi.`,
 *   `crypto/tls.` …; `internal` roots resolve here via `internal/…`).
 * - everything else (dotted module roots `github.com/…`, `modernc.org/…`,
 *   `golang.org/x/…`, `vendor/golang.org/x/…`) → `vendor`.
 *
 * Internal packages of the stdlib (`internal/abi`) have `internal` as the
 * root only when the symbol has no deeper dotted segment; the root test
 * uses the full package path (`goPackageRoot`), so `internal/abi.X` →
 * root `internal/abi`… wait — `goPackageRoot("internal/abi.X")` is
 * `internal/abi`; `STDLIB_ROOTS` therefore also matches on any leading
 * segment in the set (`internal`, `vendor`, `crypto`, `net`, …) — see the
 * implementation: the first path segment decides, refined by the root.
 */
export function classifyOrigin(symbol: string, mainModule: string | null): FunctionOrigin {
  if (symbol.startsWith("runtime.") || symbol.startsWith("runtime/")) {
    return "runtime";
  }
  if (isCompilerGenerated(symbol)) {
    return "stdlib";
  }
  if (isOwnSymbol(symbol, mainModule)) {
    return "own";
  }
  if (symbol.startsWith("vendor/")) {
    return "vendor";
  }
  return classifyExternalPath(symbol);
}

/** Compiler-generated names (`type:.…`, `go:…`) carry no user code. */
function isCompilerGenerated(symbol: string): boolean {
  return symbol.startsWith("type:.") || symbol.startsWith("go:");
}

/**
 * Main-module (or `main` package) symbols are the project's own code.
 * PR1 #10: PACKAGE-boundary compare on the symbol's package path (text
 * before the last `.`): own iff the package path IS the module or sits
 * under `<module>/…`. A bare prefix match misclassified sibling modules
 * (`app.extra.Run` with mainModule `app` — package path `app.extra`,
 * a different module) as own; the package-path rule keeps `app.Run`
 * (root package) and `app/sub.Run` own while `app.extra.Run` is vendor.
 */
function isOwnSymbol(symbol: string, mainModule: string | null): boolean {
  if (symbol === "main" || symbol.startsWith("main.")) {
    return true;
  }
  if (mainModule === null || mainModule.length === 0) {
    return false;
  }
  if (symbol === mainModule) return true;
  const lastDot = symbol.lastIndexOf(".");
  const pkgPath = lastDot === -1 ? symbol : symbol.slice(0, lastDot);
  return pkgPath === mainModule || pkgPath.startsWith(`${mainModule}/`);
}

/**
 * Classify a non-own, non-runtime symbol: bare `pkg.Func` is stdlib iff
 * its root is a GOROOT root; multi-segment paths are stdlib when they
 * carry a GOROOT first segment (`net/http`, `internal/abi`), vendor
 * otherwise (dotted module roots, `vendor/…`).
 */
function classifyExternalPath(symbol: string): FunctionOrigin {
  const root = goPackageRoot(symbol);
  if (!symbol.includes("/")) {
    return STDLIB_ROOTS.has(root) ? "stdlib" : "vendor";
  }
  const firstSegment = symbol.split("/")[0] ?? symbol;
  if (firstSegment === "internal" || STDLIB_ROOTS.has(firstSegment) || STDLIB_ROOTS.has(root)) {
    return "stdlib";
  }
  return "vendor";
}

/** Resolve the pinned unstrip binary (env > scratch pin > PATH). */
export function resolveUnstripBin(): string {
  const envBin = process.env.UNSTRIP_BIN;
  if (envBin !== undefined && envBin.length > 0) {
    return envBin;
  }
  const scratchPin = join(process.cwd(), ".scratch", "tools", "unstrip");
  if (existsSync(scratchPin)) {
    return scratchPin;
  }
  return "unstrip";
}

/**
 * Resolve a bare command name to an absolute file via PATH (first hit).
 * Returns `null` when no PATH entry holds an executable file of that name.
 */
export function resolveOnPath(name: string): string | null {
  if (name.includes("/")) return existsSync(name) ? name : null;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** SHA-256 (hex) of a file's bytes — the pinned-artifact check input. */
export function sha256OfFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Verify the resolved unstrip binary against the pin (PR1 #8): EVERY
 * resolution path (env / scratch / PATH) must hash to
 * `PREPASS_PINS.unstrip.binarySha256` before `--info` runs. Returns the
 * verified absolute path to spawn. Throws on unresolvable name or any
 * digest mismatch — fail closed, never spawn unverified.
 */
export function verifyUnstripBin(bin: string): string {
  const resolved = resolveOnPath(bin);
  if (resolved === null) {
    throw new Error(
      `unstrip binary not resolvable for checksum verification: ${bin} (set UNSTRIP_BIN to the pinned binary)`,
    );
  }
  const actual = sha256OfFile(resolved);
  const expected = PREPASS_PINS.unstrip.binarySha256;
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `unstrip checksum mismatch for ${resolved}: got sha256 ${actual}, pinned ${expected} (refusing to run an unverified pre-pass binary)`,
    );
  }
  return resolved;
}

/** Run one argv array, capturing stdout (no shell). Throws on non-zero. */
async function runCapture(argv: string[], timeoutMs = 300_000): Promise<string> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(
        `prepass command failed (exit ${exitCode}): ${argv.join(" ")}: ${stderr.trim()}`,
      );
    }
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

/** Parse `unstrip --info` text for the main module + Go version lines. */
export function parseUnstripInfo(text: string): {
  mainModule: string | null;
  goVersion: string | null;
} {
  let mainModule: string | null = null;
  let goVersion: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("main module:")) {
      const rest = trimmed.slice("main module:".length).trim();
      mainModule = rest.split(/\s+/)[0] ?? null;
    } else if (trimmed.startsWith("go version:")) {
      goVersion = trimmed.slice("go version:".length).trim();
    }
  }
  return { mainModule, goVersion };
}

/** Normalize one unstrip function record (signature may be absent). */
export function normalizeUnstripFunction(
  fn: UnstripFunction,
  mainModule: string | null,
): PrepassFunction {
  return {
    goSymbol: fn.name,
    address: fn.address,
    sizeBytes: Math.max(0, fn.end - fn.address),
    signature: fn.signature ?? null,
    signatureSource: fn.signature_source ?? null,
    file: fn.file ?? null,
    origin: classifyOrigin(fn.name, mainModule),
  };
}

/**
 * Normalize a parsed unstrip document into the importer's records.
 * Pure (no I/O) so offline tests drive it with fixture JSON.
 */
export function normalizeUnstripDocument(
  doc: UnstripDocument,
  mainModule: string | null,
): PrepassFunction[] {
  return doc.functions.map((fn) => normalizeUnstripFunction(fn, mainModule));
}

/**
 * Run the pinned unstrip pre-pass on one binary:
 * `unstrip --info <bin>` (main module + Go version), `unstrip -f json <bin>`
 * (functions; NOT VERIFIED shape pinned in `schema.ts`), and
 * `unstrip -f json --xrefs <bin>` (direct call edges — 670,595 on magpie).
 * All argv spawns; no shell. Throws on tool failure or schema drift.
 */
export async function runPrepass(
  binaryPath: string,
  unstripBin = resolveUnstripBin(),
): Promise<PrepassResult> {
  // PR1 #8: checksum-verify the resolved binary before any spawn.
  const verifiedBin = verifyUnstripBin(unstripBin);
  const infoText = await runCapture([verifiedBin, "--info", binaryPath]);
  const { mainModule, goVersion } = parseUnstripInfo(infoText);

  const functionsText = await runCapture([verifiedBin, "-f", "json", binaryPath]);
  const doc = parseUnstripDocument(JSON.parse(functionsText) as unknown);
  const functions = normalizeUnstripDocument(doc, mainModule);

  const xrefsText = await runCapture([verifiedBin, "-f", "json", "--xrefs", binaryPath]);
  const xrefs = parseUnstripXrefs(JSON.parse(xrefsText) as unknown);
  const edges: PrepassEdge[] = xrefs.edges.map((e) => ({
    callerAddr: e.caller_addr,
    calleeAddr: e.callee_addr,
    callerName: e.caller_name,
    calleeName: e.callee_name,
  }));

  return { mainModule, goVersion, functions, edges };
}

/** Pinned unstrip identity (config pin constants, re-exported for callers). */
export const UNSTRIP_PIN = PREPASS_PINS.unstrip;
