import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Fleet-hook injector (spec §7 M6.1, D15-L1).
 *
 * Writes **`<worktree>/.claude/settings.local.json`** ONLY — never the
 * fleet `.claude/settings.json` (managed; editing it is blocked by the
 * fleet pre-edit guard and would strand the card under fleet-sync).
 *
 * The wired hooks mirror the fleet `settings.json` shape
 * (`../github` templates ported in M1, verified live in this repo's
 * `.claude/settings.json`):
 * - `PreToolUse` Edit|Write → `pre-edit-guard.sh` (secrets/fleet guard)
 * - `PostToolUse` Edit|Write → `post-edit-format.sh` (single-file format)
 * - `Stop` → `stop-verify-gate.sh` (hygiene gate)
 *
 * Hook **script paths** are emitted worktree-relative
 * (`${CLAUDE_PROJECT_DIR}/.claude/hooks/<name>`) exactly like the fleet
 * file — Claude Code expands `${CLAUDE_PROJECT_DIR}` to the worktree.
 * The fleet scripts themselves are expected at those paths in the
 * target repo (the target repo carries its own `.claude/hooks/` from
 * fleet-sync); when the worktree lacks them the hooks simply no-op
 * (missing-script degradation is Claude's behavior, and the M6 gate
 * runner invokes the REA-Kanban-repo copy directly — see
 * `src/gates/runner.ts`).
 *
 * Idempotency / merge policy (documented): if
 * `settings.local.json` does not exist it is created with the fleet
 * hook wiring. If it exists and is **byte-identical** to what we would
 * write, it is a no-op (returns `unchanged`). If it exists with
 * **different** content it is left untouched and the result reports
 * `preserved` — we never clobber a human's local overrides; the caller
 * (M7 dispatch) surfaces it in the run log.
 * `settings.local.json` is gitignored in this repo's `.gitignore`
 * convention (`*.local.json`-style local files) — the injector never
 * writes any tracked file.
 */

export interface HookInjectResult {
  /** Which file was (or would be) written. */
  path: string;
  /** `written` = created; `unchanged` = already identical; `preserved` = existed with other content, left alone. */
  action: "written" | "unchanged" | "preserved";
}

/** The fleet hook wiring, serialized deterministically (2-space JSON). */
export function fleetHookSettingsText(): string {
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: "Edit|Write",
          hooks: [
            {
              type: "command",
              // biome-ignore lint/suspicious/noTemplateCurlyInString: CLAUDE_PROJECT_DIR is expanded by Claude Code, not JS.
              command: "${CLAUDE_PROJECT_DIR}/.claude/hooks/pre-edit-guard.sh",
              timeout: 10,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "Edit|Write",
          hooks: [
            {
              type: "command",
              // biome-ignore lint/suspicious/noTemplateCurlyInString: CLAUDE_PROJECT_DIR is expanded by Claude Code, not JS.
              command: "${CLAUDE_PROJECT_DIR}/.claude/hooks/post-edit-format.sh",
              timeout: 15,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              // biome-ignore lint/suspicious/noTemplateCurlyInString: CLAUDE_PROJECT_DIR is expanded by Claude Code, not JS.
              command: "${CLAUDE_PROJECT_DIR}/.claude/hooks/stop-verify-gate.sh",
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/**
 * Ensure `<worktree>/.claude/settings.local.json` carries the fleet
 * hook wiring. Never touches `.claude/settings.json`. See the module
 * header for the merge policy.
 */
export function ensureWorktreeHooks(worktreePath: string): HookInjectResult {
  const claudeDir = join(worktreePath, ".claude");
  const localPath = join(claudeDir, "settings.local.json");
  const wanted = fleetHookSettingsText();
  if (existsSync(localPath)) {
    const existing = readFileSync(localPath, "utf8");
    if (existing === wanted) return { path: localPath, action: "unchanged" };
    return { path: localPath, action: "preserved" };
  }
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(localPath, wanted, "utf8");
  return { path: localPath, action: "written" };
}
