import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/**
 * Pinned REA container image (M0 Spike C digest; never a mutable tag).
 * Verify via `docker images --digests` — see docs/NOTES.md §Spike C.
 */
export const REA_IMAGE_DEFAULT =
  "ghcr.io/alexmi256/rea-agent-ghidra@sha256:085fb81c08838789dbdd576576a6163e36f8d3bcef2e23671b6da82fab4a9cdb";

/**
 * Go pclntab pre-pass tool pins from M0 Spike D-b bake-off.
 * Winner: unstrip 2.2.0 (Apache-2.0). Fallback: GoReSym v3.4.1 (MIT, archived).
 * Checksums are of the delivered Linux x86_64 artifacts; M3 must re-verify
 * before spawning the pinned binaries. Binaries live in .scratch at M0 time;
 * M3 decides their durable home — config only carries the identity pins.
 */
export const PREPASS_PINS = {
  unstrip: {
    tool: "unstrip" as const,
    version: "2.2.0",
    artifact: "unstrip-v2.2.0-x86_64-unknown-linux-gnu.tar.gz",
    tarballSha256: "7b2ed269cac477fbee36a06b0332a211e8b4fafb038de77d4133f2643045d5fa",
    binarySha256: "1514cd718774171ad906d32a77352472b1c847b28ee9005475458df7deced249",
    license: "Apache-2.0",
  },
  goresym: {
    tool: "goresym" as const,
    version: "v3.4.1",
    artifact: "GoReSym-linux.zip",
    zipSha256: "a557124857f95a589f8ce3525119c2d18c7c7fc7c4225c92ff94e3effb38748d",
    binarySha256: "821cb44d7bc139a46ff213fbd26ab42e76017c525c71876104708d61c68dd416",
    license: "MIT",
  },
} as const;

export type PrepassTool = keyof typeof PREPASS_PINS;

/**
 * A gate command is an argv array — never a shell string (spec §2 hard rule).
 * Every element is passed positionally to a spawn; no interpolation, no `sh -c`.
 */
const argvCommandSchema = z.array(z.string().min(1)).min(1);

export const reaConfigSchema = z.object({
  /** Pinned GHCR image reference (digest form; mutable tags rejected). */
  reaImage: z
    .string()
    .min(1)
    .refine((value) => value.includes("@sha256:"), {
      message: "reaImage must be digest-pinned (…@sha256:…), never a mutable tag",
    })
    .default(REA_IMAGE_DEFAULT),
  reaEngine: z.enum(["docker", "podman"]).default("docker"),
  containerName: z.string().min(1).default("rea-agent-ghidra"),
  defaultAgent: z.enum(["opencode", "claude"]).default("opencode"),
  maxConcurrency: z.number().int().positive().default(4),
  retryLimit: z.number().int().nonnegative().default(5),
  /**
   * D2 report-depth knob: a logical with fan-in (distinct internal caller
   * logicals) ≥ this threshold gets `report_depth='deep'` at seed time
   * (SCC members are always deep). Default 5 per spec §7 M4/M5.
   */
  reportDepthFanInThreshold: z.number().int().nonnegative().default(5),
  /**
   * Hard ceiling note (D10): infra retries stop at retryLimit and the card
   * parks — there is no unbounded retry loop. Kept as a documented config
   * invariant rather than a separate field; see retryLimit above.
   */
  serverPort: z.number().int().min(1).max(65535).default(4173),
  /**
   * Runtime data directory (board DB, dumps, logs, worktrees). Resolution
   * order: REA_KANBAN_DATA_DIR env > config file > XDG default.
   * Empty string means "resolve the XDG default".
   */
  dataDir: z.string().default(""),
  /**
   * D22 winner from the M0 bake-off. `"goresym"` is REJECTED at parse time
   * (PR1 #11): the pinned GoReSym constants in {@link PREPASS_PINS} document
   * the fallback identity, but no adapter exists — the importer always
   * runs unstrip, so accepting the value would silently ignore an
   * operator's explicit tool choice. Re-admit only with a real adapter.
   */
  prepassTool: z
    .enum(["unstrip", "goresym"])
    .default("unstrip")
    .refine((value) => value === "unstrip", {
      message:
        'prepassTool "goresym" is not implemented (importer always runs unstrip; pinned constants documented only) — use "unstrip"',
    }),
  /** Spike F ADOPT (web-tree-sitter + gopls under Bun). */
  treeSitterEnabled: z.boolean().default(true),
  /** Per-project L2 gate argv arrays (target build/lint/test). Never shell strings. */
  gateCommands: z.array(argvCommandSchema).default([]),
});

export type ReaConfig = z.output<typeof reaConfigSchema>;
export type ReaConfigInput = z.input<typeof reaConfigSchema>;

/**
 * XDG-style default data dir: `<XDG_DATA_HOME|~/.local/share>/rea-kanban[/<project>]`.
 * The project segment is appended by callers using per-project databases;
 * `loadConfig` returns the app-level dir and M2+ code appends the project name.
 */
export function defaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  const base = xdg !== undefined && xdg.length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, "rea-kanban");
}

/**
 * Load and Zod-validate `rea-kanban.json` (searched in the given directory,
 * defaulting to the current working directory), falling back to defaults.
 * `REA_KANBAN_DATA_DIR` overrides `dataDir` when set and non-empty.
 * Throws on malformed JSON or schema violations — never silently defaults
 * past a broken config file the user explicitly wrote.
 */
export function loadConfig(configDir: string = process.cwd()): ReaConfig {
  const configPath = join(configDir, "rea-kanban.json");
  let parsed: unknown = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (cause) {
      throw new Error(`Invalid JSON in ${configPath}: ${String(cause)}`, { cause });
    }
  }

  const config = reaConfigSchema.parse(parsed);

  const envDataDir = process.env.REA_KANBAN_DATA_DIR;
  const dataDir =
    envDataDir !== undefined && envDataDir.length > 0
      ? envDataDir
      : config.dataDir.length > 0
        ? config.dataDir
        : defaultDataDir();

  return { ...config, dataDir };
}
