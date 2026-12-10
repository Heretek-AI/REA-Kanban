# REA-Kanban — Implementation Prompt & Architecture Spec (v2)

> **Status:** Rewritten spec. This document supersedes the original Gemini-authored
> draft (retained outside tracked files at `.scratch/implementation_prompt_google_original.md`).
> Every architectural decision below was confirmed by the project owner on 2026-12-09
> through eight grilling rounds (49 decisions, traced in Appendix A). Where this spec
> disagrees with the Gemini draft, **this spec wins**. Facts verified locally on
> 2026-12-09 are marked as such; facts carried over from the Gemini draft's VM spikes
> are marked "carried — re-verify in M0".
>
> **Read this entire document top to bottom before writing a single line of code.**
> Tool traps (Bun, Biome v2.5, Lefthook v2.2+, OpenCode/Claude Code headless streaming,
> REA MCP, container Ghidra) are documented in §5 and §8 with verified contracts.
> Never guess APIs, tool names, or CLI flags — capture them in M0 (§7) first.

---

## 1. Mission

Build **`Heretek-AI/REA-Kanban`**: a local-first, deterministic reverse-engineering
Kanban orchestrator (Bun + TypeScript + SQLite + React) that:

1. Imports binaries through **REA** (`morluto/rea`, `rea-agents` 7.0.0) running
   **only inside a pinned container image** with Ghidra 12.2 — no host Ghidra install,
   no hand-written Ghidra dump scripts as the primary path.
2. Turns every function into a Kanban card and schedules isolated per-function AI
   agent sessions (1 card = 1 function = 1 session = 1 git worktree).
3. Runs **both stages in v1**: Stage 1 produces a full RE report (name, signature,
   types, algorithm notes, evidence, confidence); Stage 2 reimplements the function
   in the project's target language (per-project config; Go for the magpie fixture).
4. Synchronizes shared symbol knowledge transactionally in SQLite and regenerates
   deterministic exports (`rea/symbols.json`, `rea/rea_symbols.h`,
   `rea/import_symbols_ghidra.py`) into a separate target repo on every approval.
5. Enforces quality with deterministic gates (fleet hooks + lefthook strict +
   target build/lint/test argv). No LLM ever decides state transitions, symbol
   conflicts, or merge gating.
6. Presents the work **backend-first, UI immediately after**: the run/gate/approve
   loop is proven headlessly first (M5–M7), then the live Kanban board with a
   call-graph pane (M8) and the full approval drawer (M9) ship on top of real APIs —
   no disabled-button placeholders, no stub-fed demo data. (Round-7 tension
   resolution: strict gates must exist before UI-first means anything.)
7. Is verified against **magpie v0.1.6047** (Linux ELF + Windows PE) whose source
   code is held by the test harness as verifier-only ground truth — agents never
   read the source; they work from binary evidence only.

Reference material in `review/` (vibe-kanban, rea, ghidra source trees) is
**untracked inspiration only**. Borrow patterns; copy no source. vibe-kanban is
sunsetting — we take its proven shapes (1 workspace = 1 worktree + 1 agent, diff
review, executor adapters), not its Rust codebase.

---

## 2. How to Work

1. **Execute milestones strictly in order (`M0` → `M10`).** Never skip ahead or
   combine milestones. (Sequencing is backend-first per D19: the run/gate loop
   is proven headlessly in M5–M7 before any UI ships in M8–M9.)
2. **Pass every acceptance check before advancing.** Every check is a runnable
   command with a binary pass/fail. Do not mark a milestone complete until every
   check passes verbatim.
3. **Commit once per milestone with explicit staging.** `git add <explicit paths>`
   (never `git add -A` / `git add .`), Conventional Commits, sign-off
   (`git commit --signoff`). Work on a topic branch; never push to `main`.
4. **Never skip, delete, or weaken tests.** No `.skip`, `.only`, `NOSONAR`, or
   lowered thresholds to make a gate pass.
5. **Never invent APIs, MCP tool names, or CLI flags.** Lookup order: (1) captured
   M0 fixtures in `docs/NOTES.md` / `tests/fixtures/`, (2) installed source in
   `node_modules`, (3) `<tool> --help`, (4) a 10-line throwaway in `.scratch/`.
   REA's MCP tool catalog (~255 tools) must be captured via `tools/list` in M0
   before M3 codes against any of it.
6. **Log every discovery in `docs/NOTES.md`** with exact commands and verbatim output.
7. **Stop after 3 failed attempts on the same error.** Record exact error + 3
   approaches + hypothesis in `docs/NOTES.md`, then stop and report.
8. **Hard NEVER rules:**
   - **NEVER** commit machine-local paths (`/home/<user>/...`, `/Users/<user>/...`,
     `file:///...`) into tracked files.
   - **NEVER** commit the magpie binaries or source zip. They live only under
     git-ignored `.scratch/fixtures/` with a SHA-256 manifest (M0).
   - **NEVER** interpolate untrusted strings (function names, paths, branch names,
     prompts) into shell command strings. Always spawn with argv arrays
     (`Bun.spawn(["docker", "exec", "-i", ...])`).
   - **NEVER** edit fleet-managed files containing
     `Managed by Heretek-AI/.github fleet-sync` (`lefthook.yml`, `.editorconfig`,
     `.gitattributes`, `.claude/settings.json`, `.claude/hooks/*`). Repo overrides
     go in `lefthook-local.yml` and `.claude/settings.local.json`.
   - **NEVER** let an LLM decide Kanban transitions, symbol conflicts, or merge
     gating. Orchestration is deterministic TypeScript.
   - **NEVER** expose the magpie source (or any target source) to agent bundles.
     Source is verifier-only ground truth (§4 D16).
   - **NEVER** run live tests against production API keys. Automated tests use
     `StubRunner`; the live magpie smoke is manually gated (`REA_KANBAN_LIVE_SMOKE=1`),
     never in CI.
   - **NEVER** reference container images by mutable tags (`:latest`) in committed
     config. Pin the GHCR digest captured in M0 (`ghcr.io/alexmi256/rea-agent-ghidra@sha256:...`).

---

## 3. Paths, Toolchain, and Setup

### Repository & Working Paths

- **Target repository:** `Heretek-AI/REA-Kanban` (`$REPO_ROOT`; never hardcode it
  in committed files).
- **Branch:** `feat/initial-mvp`.
- **Scratch (git-ignored):** `$REPO_ROOT/.scratch/` — reference clones, spikes,
  and downloaded fixtures. The Heretek-AI fleet templates are ported from the
  sibling checkout (`../github`, i.e. `Heretek-AI/github`) per §3.1; `review/`
  stays untracked reference material and is never committed.
- **Runtime data dir:** external per-project directory (configurable; XDG-style
  default, e.g. `$XDG_DATA_HOME/rea-kanban/<project>/`). Holds the board SQLite
  DB, import dumps, agent logs, gate results, and worktrees. Target repos receive
  only `rea/` exports + Stage-2 code (§4 D17).

### 3.1 Toolchain (verified locally 2026-12-09)

| Tool | Local version | Notes |
| --- | --- | --- |
| Bun | 1.4.4 | primary runtime |
| Git | 2.56.1 | worktrees, merges |
| Lefthook | 2.2.4 | fleet `bun-biome` requires ≥ 2.2.4 |
| OpenCode CLI | 2.5.0 | production agent runner |
| Claude Code | 2.1.332 | production agent runner |
| Docker | 29.10.1 | REA container engine (default) |
| Podman | 6.2.1 | alternate REA container engine (config) |
| Node | v26.13.1 | REA engines `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1` (for reference only; REA runs in-container) |
| Java | OpenJDK 25 / 27 present | **irrelevant** — Ghidra runs in-container (JDK 25 inside image) |
| `analyzeHeadless` | **not installed on host** | by design; Ghidra only via REA container |

Re-verify every row in M0 and record actual output in `docs/NOTES.md`.

### 3.2 REA Container (the Ghidra/REA runtime)

- **Image:** `ghcr.io/alexmi256/rea-agent-ghidra:7.0.0-linux-amd64` (Ghidra-only
  engine image from `alexmi256/rea-agent-docker`, MIT). Manifest existence
  verified 2026-12-09 (`docker manifest inspect` OK; **not yet pulled** — first
  pull is ~8 GB, budget setup time accordingly). Upstream-claimed contents
  (verify in M0): `rea-agents` 7.0.0 (Node 24.22.3), Ghidra 12.2, JDK 25.
- **Access pattern:** REA's MCP server over stdio through `docker exec`:
  ```bash
  docker exec -i rea-agent-ghidra rea mcp
  ```
  (Container name configurable; Podman accepted via config.)
- **Contract:** REA imports one target into an **ephemeral** Ghidra database;
  executable bytes unchanged; analysis state exposed only after auto-analysis
  completes; inventories (procedures/symbols/strings) return complete matching
  collections in one response. See `review/rea/docs/providers/ghidra-provider.md`.
- **Sizing risk (must falsify in M0, Spike D):** REA returns whole inventories.
  The magpie Linux binary is **114,264,728 bytes** (verified 2026-12-09) with
  thousands of functions. REQ: full REA dump once at import is usable; per-card
  context is assembled from the stored dump afterwards (§4 D11). If Spike D
  proves this unworkable, **stop and report recorded numbers** before M3 —
  falling back to a hand-written dumper requires an owner decision.

### 3.3 Files to Port from `Heretek-AI/.github` (sibling `../github`)

Verified present 2026-12-09 under `templates/`:

| Source (sibling `../github`) | Destination (`$REPO_ROOT`) |
| --- | --- |
| `templates/lefthook/bun-biome.yml` | `lefthook.yml` |
| `templates/configs/biome.jsonc` | `biome.jsonc` |
| `templates/configs/typos.toml` | `typos.toml` |
| `templates/configs/rumdl.toml` | `rumdl.toml` |
| `templates/claude/settings/bun-biome.json` | `.claude/settings.json` |
| `templates/claude/hooks/*.sh` (`pre-bash-guard`, `pre-edit-guard`, `post-edit-format`, `stop-verify-gate`) | `.claude/hooks/` (keep `chmod +x`) |
| `templates/workflows/*.yml` (code-quality, coverage, dead-code-and-deps, docs-lint, hygiene, ocr, osv-scanner, sast-semgrep, secrets, security-scan, …) | `.github/workflows/` |
| `.editorconfig` (fleet-synced) | `.editorconfig` |

Profile: `bun-biome` (`fleet-manifest.json`, `schema_version: 2`).

### 3.4 License

Apache-2.0 (Heretek-AI fleet default). Retain fleet headers verbatim. REA and
rea-agent-docker are MIT — we depend on them as external tools/images, we do not
vendor their code.

---

## 4. Architecture & Design Decisions (locked — do not revisit)

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| D1 | Stack & layout | **Greenfield Bun + TypeScript + `bun:sqlite` + React 19 (Vite), flat `src/` + `web/`, single `package.json`.** vibe-kanban patterns only, zero copied source. | Avoids sunsetted Rust baggage; matches `bun-biome` fleet profile. |
| D2 | Per-function deliverable | **Both stages in v1.** Stage 1 = RE report (name, C-style signature, types, algorithm notes, callees/impact, evidence refs, confidence) at a **per-function `report_depth` knob**: `full` (leaf callees, small helpers) vs `deep` (high-fan-in / SCC members, full algorithm + types analysis). Depth is a deterministic function of graph metadata (fan-in ≥ threshold or SCC member → `deep`; else `full`), overridable per card by a human. Stage 2 = reimplementation in the per-project target language (configurable; **Go for magpie**). | Owner picked both stages + depth knob (Round 7, T2): rich reports where they pay, short reports where throughput matters. |
| D3 | Provider | **REA as the only *decompilation* path in v1:** pinned GHCR `rea-agent-ghidra` image (digest pinned in M0), REA MCP via `docker exec -i … rea mcp`. No custom `ExportReaKanban.py` dumper. **Clarification (Round 8):** deterministic metadata enrichments at import (Go pclntab pre-pass, D22) may supplement symbol identity beside the REA dump; they never decompile and never replace REA evidence. | REA already ships ephemeral-DB Ghidra bridge, budgets, evidence contracts. Enrichment de-risks Ghidra Go-version gating (REA #2297). |
| D4 | First fixture | **magpie v0.1.6047**: `magpie-linux-amd64` + `magpie-windows-amd64.exe` + source zip. Downloaded in M0 to git-ignored `.scratch/fixtures/magpie-v0.1.6047/` with SHA-256 manifest; never committed. | Real-world-scale Go binary *with* known-source verification. |
| D5 | Project shape | **One project, both binaries.** Symbols shared by Go function identity; per-binary addresses stay distinct (`function_instances` → `logical_functions`). | Same Go function, two addresses — one canonical symbol. |
| D6 | Card identity | **One card per Go (logical) function**, evidence merged from all binary instances. Stage 1 and Stage 2 cards both seeded at import; Stage 2 unlocks per D9. | Owner decision (Round 6). |
| D7 | Task granularity | **Strict 1 logical function = 1 card = 1 session = 1 worktree** (`rea/fn-<slug>-s<stage>` branch). SCC peers are separate linked cards. No batching of tiny helpers. | Uniform model; clean diffs/rollback. |
| D8 | Scheduling | **Per-card unlock.** A card becomes `ready` when its direct callees (outside its SCC) are `approved` for the same stage. Tarjan SCC + wave numbers are **filter/display metadata only** — no wave barriers. | Same no-guessing guarantee, faster pipelining. |
| D9 | Stage gating & SCC | Stage 2 card additionally requires its own Stage 1 `approved`. **SCC cycles unlock as a unit** once outside-SCC callees are approved; members may run concurrently (each bundle includes peer stubs). | Mutual recursion is normal in Go; unit-unlock avoids deadlock-by-wave. |
| D10 | Concurrency & retries | **Max 4 concurrent sessions** (`maxConcurrency`, per-project). **Auto-retry ONLY for infrastructure failures** (`failure_class='infra'`: agent crash/timeout, container hiccup, MCP/transport error) up to `retryLimit: 5`, reusing the worktree with prior stderr + log tail appended. **Code/gate failures** (`failure_class='code'`) never auto-retry: card goes straight to `gate_failed` for human triage (Run again manually, or reject with feedback). Exhausted infra retries → `parked`; human resets to `ready`. Every attempt records `task_attempts.failure_class`. | Round-7 T3 resolution: 5 identical gate failures burn quota for zero signal; infra flakiness is what retries are for. |
| D11 | Context sizing | **Full REA dump once at import** (stored in data dir + normalized into SQLite) **plus the D22 pre-pass enrichment**, merged at import; per-card bundles fetch only that function (+ instances), strings, and approved callee/SCC-peer tables. No whole-dump prompts. Bundle output contract honors the card's `report_depth` (D2): `deep` requires full algorithm/types sections, `full` requires the short form only. Bundles are content-addressed (`sha256(task.json+PROMPT+evidence)`) and every run persists its NDJSON transcript for deterministic replay (D23). | Bounds per-session tokens on ~109 MB binaries. |
| D12 | Knowledge authority | **SQLite canonical** (`BEGIN IMMEDIATE` transactions). Every approval atomically regenerates `rea/symbols.json`, `rea/rea_symbols.h`, `rea/import_symbols_ghidra.py` in the target repo (byte-deterministic, sorted by address). | Parallel worktrees race on names; transactional store + diffable exports solve it. |
| D13 | Renames | **Canonical names immutable once approved.** A rename is a new proposal requiring re-approval; changed name/signature cascades approved callers → `stale` for re-verification. | Deterministic stale cascade (Gemini D5, kept). |
| D14 | Approval | **Human approves every promotion**, via one atomic UI action: merge Stage-2 branch (if any) + promote symbols + regenerate exports + unlock callers/SCC peers + remove worktree. Reject returns card to `ready` with reviewer note. | Maximum auditability, minimum clicks. |
| D15 | Gates | **Strict two-layer gates** before `in_progress → in_review`: (L1) in-session fleet hooks; (L2) `lefthook run pre-commit` with `LEFTHOOK_STRICT=1` (if target has lefthook) + configured target build/lint/test argv. Any failure blocks; no override in v1. | Deterministic, no LLM judgment. |
| D16 | Source handling | **Verifier-only.** Magpie source is held by the harness to score Stage-1 names/signatures/reports and diff Stage-2 Go output. Agent bundles (`.rea-context/`) must never contain source. | Proves genuine RE; keeps verification mechanical. |
| D17 | Target repo | **Separate target repo per project** (created or existing). Worktrees register against it; it receives `rea/` exports + Stage-2 code. REA-Kanban's own repo never receives card branches. | Clean separation; board DB lives in the external data dir. |
| D18 | Agents | **OpenCode + Claude Code + StubRunner adapters in v1.** Thin argv-array subprocess interface, NDJSON/stream-json event normalization. StubRunner = deterministic offline tests. | Both installed CLIs (2.5.0 / 2.1.332) are first-class from day one. |
| D19 | UI sequencing & transport | **Backend-first, UI immediately after:** worktrees/symbols/agents/gates land M5–M7; server + board shell M8; full drawer M9. No disabled-button placeholders and no stub-fed demo data in the shipped UI — every button drives a real API. **WebSocket push only** — no watcher, no polling. Kanban core + call-graph pane; no dev-server preview / PR creation in v1. | Round-7 T1 resolution: changed mind from UI-first ordering; strict gates before reviewable UI. |
| D20 | Tests | **StubRunner E2E automated** (deterministic, offline, incl. two-binary fixture) **plus golden prompt/skill regression suite** (fixed tiny binaries + recorded transcripts + deterministic graders on exact name/signature/anchor match, D23). **Live magpie smoke manually gated** (`REA_KANBAN_LIVE_SMOKE=1`), never CI. | No quota/Ghidra-hour burn in CI; real fidelity on demand. Prompt/model drift fails tests instead of shipping silently. |
| D22 | Go pre-pass & auto-resolve (Round 8) | **Deterministic pclntab pre-pass at import, before REA evidence is sliced:** pinned GoReSym (MIT, archived — pin exact release+checksum) vs unstrip (MIT/Apache-2.0) **bake-off in Spike D** on both magpie binaries; ship ONE, keep the other as documented fallback (never both). Zero-dep probe first (`go version -m`/`debug/gosym`): magpie Go version + strip status. Pre-pass seeds names, stdlib-vs-own classification, method/stdlib signatures, struct/interface layouts, files into `function_instances`/`logical_functions` (schema already anticipates `go_symbol`). **Stdlib/runtime logicals with fully recovered signatures are auto-resolved (`symbols.source='prepass'`, `confidence=1.0`) with NO cards**; cards are created only for main-module logicals whose signature remains unrecovered. Cross-binary `canonical_key` = Go symbol path from the pre-pass (D5/D6), never guessed. If both tools fail magpie's Go version (documented cliff: Ghidra *and* GoReSym fail Go 1.27-class builds, REA #2297) → **stop, record counts, owner decision** (own TS pclntab parser vs fallback provider). | Two research lanes converged: pclntab is compiler metadata, not inference — naming stdlib mechanically removes the largest LLM surface and most agent sessions. GoReSym caveat: repo archived 2026-12-02, Go 1.27 open issue. redress/GoRE (AGPL-3.0) explicitly rejected. |
| D23 | Determinism stack (Round 8) | **All four upgrades, phased:** (1) **Evidence-anchored reports** — every Stage-1 claim in `evidence_json` must resolve to `{binary_sha256, address, disasm_offset\|string_xref\|rtype_va}` in the stored dump (M5 registry rejects unresolvable anchors as `failure_class='code'`); **confidence computed in registry** from anchor coverage × source factor (prepass=1.0, reflection-derived=0.9, pattern/FID=score, guess=capped low) — agent-proposed number is advisory only; **signature unification** — proposed signatures checked against approved callee constraints + ABI arity/width before `in_review`, contradictions listed in drawer (M5/M6). (2) **Failure-class rule table** — exit/timeout/container/transport ⇒ `infra`; Zod-schema/gate/oracle-mismatch ⇒ `code` (M6 gates). (3) **Obligation ledger as approval precondition** — per-card finite claims (name/signature/oracle cases) with owner-digest binding; `fail/unknown/unsupported/skipped` NEVER aggregate to pass; Approve disabled until ledger ready, explicit override recorded (model M5, UI M9). (4) **Stage-2 oracle differential harness** — seeded inputs generated deterministically from the approved signature, ground-truth-oracle compiled harness-side only (never in agent worktrees, D16), verdicts `PROVEN` (formal, rare) / `TESTED_ONLY` / `MISMATCH` (preserved as regression input) / `INCONCLUSIVE` — finite tests NEVER yield `PROVEN` (gates M6 light → M10 full). Plus: content-addressed bundles + recorded-transcript `ReplayRunner` (M5/M6). | Owner choice: traditional software around a shrinking LLM residue (understand + synthesize), verified mechanically. |
| D24 | AST/LSP stack (Round 8) | **Spike F first, then adopt:** M0 proves `web-tree-sitter@0.27.2` (WASM, MIT) + self-built `tree-sitter-go`/`tree-sitter-c` `.wasm` under Bun 1.4.4 (~half day, `.scratch/` only, pinned versions — never `tree-sitter-wasms` prebuilts, never native `node-tree-sitter`). If Spike F passes: AST feature extraction in M5 bundles (pseudo-C call sites/params — evidence, not scoring), normalized-CST similarity + exact name/signature scoring in the M10 verifier (harness-side only, D16), pinned `staticcheck` (MIT) in M6 Go `gateCommands` (no `golangci-lint` — GPL-3.0 — without legal review), and `vscode-jsonrpc` LSP client → **gopls** verifier services (hover/references/callHierarchy) in M10. If Bun WASM fails → documented fallback decision (Node sidecar) recorded in `docs/NOTES.md` before M5. REA p-code/HighSymbol features are used ONLY if M0 Spike C proves REA exposes them — never assumed in the M3 schema. | Tree-sitter is error-tolerant on Ghidra pseudo-C (`SUB41`, `undefined4`); native bindings are the fragile Bun path. gopls replaces LLM-guessed callers/types for Stage-2 Go code. |
| D21 | UI/UX design (Round 7) | **Dark, comfortable density** (larger cards, more whitespace, mono for addresses/code). **Tailwind v4 (CSS-first config) + shadcn/ui (Radix primitives) + lucide-react + dnd-kit** for columns; **CodeMirror** read-only for decompiled C/disassembly. **Wave-layered DAG call-graph pane** (callees bottom, SCC highlighted, zoom/pan, click node → card; scope filter keeps thousands of nodes navigable). **Compact cards** (logical name, stage badge, confidence chip, attempt dots, wave tag, `report_depth` badge) + **right slide-over drawer**, tabs `Evidence \| Report/Proposals \| Diff \| Log \| Gates`, Approve/Reject/Run pinned in drawer footer. **All four review extras ship in v1:** inline diff comments (fed back into next agent prompt), keyboard shortcuts (`j/k` nav, `r` run, `a` approve, `x` reject, `/` filter), virtualized board rendering, rich filters (wave, stage, platform, confidence, SCC-only). | Owner-settled 2026-12-09: same proven family as vibe-kanban (Tailwind + Radix/shadcn + dnd-kit + CodeMirror), current versions, zero copied source. Google's 'minimal clean CSS' assumption is superseded. |

---

## 5. Verified Facts

### 5.1 Fleet & hook contracts — carried from Gemini draft, re-verify in M1

- `bun-biome` profile: `templates/lefthook/bun-biome.yml` (`min_version: 2.2.4`);
  Biome schema `2.5.15`, 2-space indent, `lineWidth: 100`, `noUnusedVariables:
  "error"`, `noUnusedImports: "error"`, `noDebugger: "error"`, `noExplicitAny: "warn"`,
  `noConsole: "warn"`; `sync_biome_config: true`.
- Lefthook pre-commit: `no-local-paths`, `gitleaks`, `biome-check` (stage_fixed),
  `typos`, `markdown-rumdl`, `agent-config-agnix`, `shellcheck`,
  `workflow-audit` (actionlint + zizmor). Pre-push: `typecheck-and-test`,
  `fallow-health`, `fallow-dead-code`, `qlty-check`. Missing tools exit `0`
  unless `LEFTHOOK_STRICT=1` (then `1`).
- Claude hooks: `pre-edit-guard.sh` exits `2` on `.env*` (except examples),
  private keys, `.git/`, fleet-managed files. `post-edit-format.sh` formats
  single files, always degrades to exit `0`. `stop-verify-gate.sh` exits `2`
  on machine-local paths, `debugger;`/`pdb.set_trace()`/`breakpoint()`, new
  `NOSONAR`, new skipped/focused tests; exits `0` immediately when
  `stop_hook_active` is true. All three were executed successfully in a linked
  worktree during Gemini-draft authoring — re-run Spike B in M0.

### 5.2 SQLite & Tarjan — carried, re-verify in M0/M2/M4

- Gemini-draft VM verification (SQLite 3.40.1; Bun embeds 3.45+): WAL mode,
  `UNIQUE(project_id, kind, canonical_name)` conflict raising, stale-cascade
  UPDATE rowcount — all confirmed. The verified DDL shape and the exact
  `computeBottomUpWaves` Tarjan implementation + 7-function fixture expectations
  (wave 0 leaves; wave 1 diamond + mutual-recursion SCC `0x00401040/0x00401050`;
  wave 2 `main`) are **carried into §6.1/§7 M4** as starting points. Waves are now
  metadata only (D8); the fixture still pins `sccId`/`wave`/`isCycle` computation.
- M0 must re-confirm `bun:sqlite` `STRICT` + `db.transaction(fn).immediate()`
  on Bun 1.4.4 (Spike A).

### 5.3 Agent CLI contracts — carried, re-capture in M0 (Spike E)

```bash
claude -p --output-format stream-json --verbose --permission-mode acceptEdits "<prompt>"
opencode run --format json "<prompt>"            # optional: --attach http://127.0.0.1:4096
```

Traps: `--verbose` is **required** with Claude stream-json; never pass
`--command` with `opencode run --format json` (suppresses JSON output). Capture
one real sample of each into `tests/fixtures/` during M0; event shapes are
version-specific — never code against remembered shapes.

### 5.4 Verified locally 2026-12-09 (this machine)

- Toolchain: Bun 1.4.4, Git 2.56.1, Lefthook 2.2.4, OpenCode 2.5.0, Claude Code
  2.1.332, Docker 29.10.1, Podman 6.2.1, Node v26.13.1, Java 25/27 (unused).
  `analyzeHeadless` absent from `PATH` (by design — container only).
- GHCR: `docker manifest inspect ghcr.io/alexmi256/rea-agent-ghidra:7.0.0-linux-amd64`
  succeeded. Image not yet pulled; no `ghidra`/`rea` image cached locally.
- Magpie v0.1.6047 release assets resolve (HTTP 200): Linux ELF
  `content-length: 114264728`; Windows `.exe` and source zip also 200.
  URLs (use exactly these in M0):
  - `https://github.com/yetone/magpie/releases/download/v0.1.6047/magpie-linux-amd64`
  - `https://github.com/yetone/magpie/releases/download/v0.1.6047/magpie-windows-amd64.exe`
  - `https://github.com/yetone/magpie/archive/refs/tags/v0.1.6047.zip`
- Fleet templates exist in sibling `../github/templates/` (`lefthook/bun-biome.yml`,
  `configs/{biome.jsonc,typos.toml,rumdl.toml}`, `claude/settings/bun-biome.json`,
  `claude/hooks/*.sh`, `workflows/*.yml`) — port from there in M1.
- REA (from `review/rea`, version `7.0.0`, MIT): Ghidra provider = ephemeral DB,
  one Program per `analyzeHeadless` import, lowercase `0x` addresses, complete
  inventories in one response, socket only after auto-analysis, decompiler
  budgets with named recovery. REA MCP also serves ~255 tools — catalog must be
  captured in M0, never assumed.

### 5.5 Not verified — M0 must resolve before dependent milestones

1. REA MCP exact tool names/shapes for: open/import binary, list procedures,
   decompile function, call graph/xrefs, strings. (Spike C — capture `tools/list`.)
2. REA whole-dump sizing on magpie (payload bytes, wall time, function count,
   Go symbol legibility, cross-binary Go-symbol matching). **Decision gate for M3.**
3. Go symbol identity: does the REA/Ghidra dump expose stable Go function paths
   (pclntab names) identical across Linux/Windows builds? If not, D5/D6 merging
   needs an owner-approved fallback (Spike D).
4. Container mechanics: `docker exec -i … rea mcp` handshake, UID/GID mapping so
   bind-mounted fixture dirs stay writable/readable correctly, startup timeouts
   for a 109 MB binary (`GHIDRA_HEADLESS_MAXMEM`, MCP client timeout — upstream
   suggests 1800 s).
5. `bun:sqlite` STRICT + immediate transactions on Bun 1.4.4 (Spike A).
6. Lefthook inside a linked worktree + stop-gate behavior (Spike B).
7. OpenCode/Claude event JSON shapes on installed versions (Spike E).

---

## 6. Target Layout & Canonical Artifacts

```text
REA-Kanban/
├── .claude/ {settings.json, settings.local.json (ignored), hooks/}   # fleet-ported
├── .github/workflows/                                                  # fleet-ported
├── .scratch/                                                           # ignored: fixtures, spikes
├── biome.jsonc  lefthook.yml  lefthook-local.yml                       # fleet + local override
├── package.json  tsconfig.json
├── docs/ {NOTES.md, IMPLEMENTATION_PROMPT.md}                          # spikes + this spec
├── scripts/live-magpie-smoke.sh                                        # manual-gated only (M10)
├── src/
│   ├── cli.ts                  # import | serve | export | gate | run
│   ├── config.ts               # Zod app+project config (image digest, engine, concurrency=4, retries=5)
│   ├── db/ {schema.sql, client.ts, queries.ts}
│   ├── rea/ {client.ts (docker-exec MCP), schema.ts (Zod dump validation), importer.ts (normalize+seed)}
│   ├── scheduler/ {graph.ts (Tarjan metadata), state-machine.ts (per-card unlock, SCC unit, stale, park)}
│   ├── git/worktree.ts         # argv-array git worktree ops
│   ├── context/assembler.ts    # .rea-context/task.json + PROMPT.md (merged cross-binary evidence)
│   ├── symbols/ {registry.ts (proposals/conflicts/approve), exporter.ts (3 deterministic files)}
│   ├── agents/ {types.ts, opencode.ts, claude.ts, stub.ts, hook-injector.ts}
│   ├── gates/runner.ts         # L2 deterministic gate runner
│   ├── mcp/server.ts           # OUR board-knowledge MCP tools (distinct from upstream REA MCP)
│   └── server/ {index.ts (Bun.serve + WS), routes.ts}
├── web/ {index.html, vite.config.ts, components.json (shadcn), src/
│         {main.tsx, App.tsx, api.ts, components/{board,graph,drawer}/}} # D21 UI
└── tests/ {fixtures/, db.test.ts, scheduler.test.ts, rea.test.ts,
            worktree.test.ts, symbols.test.ts, agents.test.ts,
            gates.test.ts, server.test.ts, e2e.test.ts}
```

There is **no** `ghidra/ExportReaKanban.py` in v1 (D3). The only Ghidra script
this repo produces is the generated `rea/import_symbols_ghidra.py` in target
repos (M6), written Python-2.7/3-compatible because Ghidra 12.2's scripting may
still be Jython/PyGhidra-dependent — verify in M0, keep the generated script
compatible either way (no f-strings, no `pathlib`).

### 6.1 Verbatim root artifacts (from Gemini draft — unchanged, still valid)

`package.json` (root; `web/` gets its own with React 19 + Vite + Tailwind v4 in M8):

```json
{
  "name": "@heretek-ai/rea-kanban",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "bun run --watch src/cli.ts serve",
    "dev:web": "cd web && bunx --bun vite",
    "build:web": "cd web && bunx --bun vite build",
    "typecheck": "bunx --bun tsc --noEmit",
    "lint": "bunx --bun @biomejs/biome check .",
    "lint:fix": "bunx --bun @biomejs/biome check --write .",
    "test": "bun test",
    "test:e2e": "bun test tests/e2e.test.ts"
  },
  "dependencies": { "zod": "3.24.2" },
  "devDependencies": {
    "@biomejs/biome": "2.5.15",
    "@types/bun": "1.2.5",
    "typescript": "5.8.2"
  }
}
```

`tsconfig.json` and `lefthook-local.yml`: take Gemini draft §6 verbatim
(strict, `noUncheckedIndexedAccess`, `noImplicitOverride`, types `["bun-types"]`;
local lefthook adds only `rea-kanban-typecheck` on pre-push).

### 6.2 Canonical schema — `src/db/schema.sql` (adapted for D5/D6/D10)

Gemini's verified DDL is the base; changes: `binaries` + `function_instances` +
`logical_functions` + `logical_members` replace the single-binary `functions`
table; `cards` key on logical functions and gain `parked` status + retry fields;
`symbols` key on logical functions; `symbol_proposals` gain full-report fields;
new `task_attempts` records every retry. `PRAGMA journal_mode=WAL,
foreign_keys=ON, busy_timeout=5000` on open. All write transactions via
`immediateTransaction()` (`BEGIN IMMEDIATE`).

```sql
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  target_repo_path TEXT NOT NULL,
  target_language TEXT NOT NULL CHECK (target_language IN ('go','c','cpp','rust','gdscript','python','typescript','none')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS binaries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,               -- e.g. 'linux-amd64', 'windows-amd64'
  source_path TEXT NOT NULL, sha256 TEXT NOT NULL,
  image_base TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL,
  UNIQUE (project_id, platform)
) STRICT;

CREATE TABLE IF NOT EXISTS function_instances (
  binary_id TEXT NOT NULL REFERENCES binaries(id) ON DELETE CASCADE,
  address TEXT NOT NULL,                -- canonical lowercase '0x…' per binary
  ghidra_name TEXT NOT NULL,
  go_symbol TEXT,                       -- stable Go path if REA/Ghidra exposes it
  is_external INTEGER NOT NULL DEFAULT 0 CHECK (is_external IN (0,1)),
  is_thunk INTEGER NOT NULL DEFAULT 0 CHECK (is_thunk IN (0,1)),
  size_bytes INTEGER NOT NULL DEFAULT 0,
  decompiled_c TEXT NOT NULL DEFAULT '',
  disassembly TEXT NOT NULL DEFAULT '',
  strings_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (binary_id, address)
) STRICT;

CREATE TABLE IF NOT EXISTS logical_functions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  canonical_key TEXT NOT NULL,          -- Go symbol path when available, else 'instance:<binary>:<addr>'
  display_name TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'own' CHECK (origin IN ('own','stdlib','runtime','vendor')),
  -- 'own' => cards are created (D6); stdlib/runtime/vendor with a recovered
  -- signature are auto-resolved at import with NO cards (D22).
  scc_id INTEGER NOT NULL DEFAULT -1,
  topo_wave INTEGER NOT NULL DEFAULT -1,  -- metadata only (D8)
  is_cycle INTEGER NOT NULL DEFAULT 0 CHECK (is_cycle IN (0,1)),
  UNIQUE (project_id, canonical_key)
) STRICT;

CREATE TABLE IF NOT EXISTS logical_members (
  project_id TEXT NOT NULL,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  binary_id TEXT NOT NULL, address TEXT NOT NULL,
  PRIMARY KEY (project_id, logical_function_id, binary_id, address),
  FOREIGN KEY (binary_id, address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS call_edges (
  binary_id TEXT NOT NULL,
  caller_address TEXT NOT NULL, callee_address TEXT NOT NULL,
  PRIMARY KEY (binary_id, caller_address, callee_address),
  FOREIGN KEY (binary_id, caller_address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE,
  FOREIGN KEY (binary_id, callee_address) REFERENCES function_instances(binary_id, address) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  stage INTEGER NOT NULL CHECK (stage IN (1,2)),
  status TEXT NOT NULL CHECK (status IN ('blocked','ready','in_progress','gate_failed','in_review','approved','stale','parked')),
  assigned_agent TEXT, worktree_path TEXT, branch_name TEXT,
  report_depth TEXT NOT NULL DEFAULT 'full' CHECK (report_depth IN ('full','deep')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  infra_retry_count INTEGER NOT NULL DEFAULT 0,
  retry_limit INTEGER NOT NULL DEFAULT 5,
  last_gate_json TEXT, reviewer_note TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, logical_function_id, stage)
) STRICT;

CREATE TABLE IF NOT EXISTS symbols (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('function','global','struct','enum')),
  canonical_name TEXT NOT NULL,
  c_signature TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
  -- confidence is COMPUTED by the registry from evidence anchors x source
  -- factor (D23), never trusted from the agent. source='prepass' rows are
  -- deterministic pclntab recoveries (D22), approved_by_card_id NULL.
  confidence REAL NOT NULL DEFAULT 0.0,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','prepass')),
  version INTEGER NOT NULL DEFAULT 1,
  approved_by_card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, logical_function_id, kind),
  UNIQUE (project_id, kind, canonical_name)
) STRICT;

CREATE TABLE IF NOT EXISTS symbol_proposals (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  logical_function_id TEXT NOT NULL REFERENCES logical_functions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('function','global','struct','enum')),
  proposed_name TEXT NOT NULL, c_signature TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '', algorithm_notes TEXT NOT NULL DEFAULT '',
  types_json TEXT NOT NULL DEFAULT '{}',
  -- evidence_json: anchor contract (D23) — every claim carries
  -- {binary_sha256, address, disasm_offset|string_xref|rtype_va}; the registry
  -- mechanically resolves each anchor against the stored dump before
  -- in_review. Unresolvable anchors => failure_class='code', no LLM judge.
  evidence_json TEXT NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL DEFAULT 0.0,  -- agent-advisory only; registry recomputes
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','conflict')),
  conflict_reason TEXT, created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS task_attempts (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL, agent TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT,
  exit_code INTEGER, gate_json TEXT, log_path TEXT,
  failure_class TEXT CHECK (failure_class IN ('infra','code')),
  UNIQUE (card_id, attempt_no)
) STRICT;

CREATE TABLE IF NOT EXISTS diff_comments (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL, line_no INTEGER NOT NULL,
  body TEXT NOT NULL, created_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS obligations (
  -- Finite per-card claim ledger (D23). A card is approval-ready only when
  -- every required obligation is 'satisfied'; fail/unknown/unsupported/
  -- skipped NEVER aggregate to pass. Approve requires all-satisfied or an
  -- explicit recorded override.
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('name','signature','evidence_anchors','oracle_cases')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','satisfied','failed','unknown','unsupported','skipped')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  -- owner_sha256 binds the obligation to exact candidate/harness/corpus
  -- digests; any digest change makes prior satisfaction inapplicable.
  owner_sha256 TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (card_id, kind)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_cards_project_status ON cards(project_id, status);
CREATE INDEX IF NOT EXISTS idx_edges_callee ON call_edges(binary_id, callee_address);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(project_id, kind, canonical_name);
CREATE INDEX IF NOT EXISTS idx_members_logical ON logical_members(project_id, logical_function_id);
```

Legal card transitions (enforce in `state-machine.ts`, throw
`Error("Illegal card transition: <from> -> <to>")` otherwise):
`blocked→ready`, `ready→blocked` (import-reconcile demotion ONLY: a later
binary import adds an unapproved outside-SCC callee to a card seeded `ready`
against an incomplete graph; `demoteInconsistentReadyCards` in
`state-machine.ts` — added PR1/W3, the single `ready→blocked` driver),
`ready→in_progress`, `in_progress→gate_failed` (code failure —
never auto-retried, D10), `in_progress→ready` (infra failure with retries left —
auto-requeue with feedback appended), `in_progress→parked` (infra retries
exhausted), `gate_failed→in_progress` (human manual Run only),
`in_progress→in_review`, `in_review→approved`, `in_review→ready` (reject, note
required), `approved→stale` (cascade only), `stale→ready` (human re-run),
`parked→ready` (human reset, infra counter cleared).

---

## 7. Milestones

### M0: Environment, Container & Spike Verification (~half day + pull/analysis time)
- **Do:**
  1. Branch `feat/initial-mvp`; `.scratch/` created + git-ignored; record all §3.1 versions.
  2. **Spike A** — `bun:sqlite` STRICT + WAL + `transaction(fn).immediate()` throwaway.
  3. **Spike B** — git worktree + `lefthook run pre-commit` + `stop-verify-gate.sh` inside linked worktree.
  4. **Spike C** — pull pinned GHCR image (record **digest**; ~8 GB), start `rea-agent-ghidra`, `rea doctor --json`, MCP `initialize` + `tools/list` capture, one `open_binary`/`analyze_function` round-trip on a tiny self-compiled ELF through REA MCP. Record exact tool names/shapes.
  5. **Spike D (decision gate, two parts)** — download magpie Linux + Windows + source zip to `.scratch/fixtures/magpie-v0.1.6047/`, write SHA-256 manifest.
     - **D-a REA sizing:** REA-import the Linux binary; record dump bytes, elapsed time, function count, `FUN_` vs. named fraction (Ghidra Go analyzer may refuse magpie's Go version entirely — REA #2297), and whether identical symbols match across both binaries. If REA whole-dump is unusable at this scale, **stop**: record numbers in `docs/NOTES.md` and report to owner before M3 (D3 fallback needs owner decision).
     - **D-b pre-pass bake-off (D22):** zero-dep probe (`go version -m`/`debug/gosym`) for magpie's Go version + strip status; then run BOTH GoReSym and unstrip (checksum-pinned releases in `.scratch/`) on both binaries; record per-tool: named fraction, stdlib/own split, signature/type recovery, cross-binary key stability. Pick the winner for M3; the loser is the documented fallback. If BOTH fail magpie's Go version → **stop before M3**, record counts, owner decision (own TS pclntab parser vs. fallback). Also run `diec` (MIT) once per binary: compiler/packer/garble fingerprint stored for import-time routing.
  6. **Spike E** — capture one real NDJSON sample each from `opencode run --format json` and `claude -p --output-format stream-json --verbose` into `tests/fixtures/`.
  7. **Spike F — AST/LSP under Bun (D24, ~half day, `.scratch/` only)** — `web-tree-sitter@0.27.2` + self-built `tree-sitter-go`/`tree-sitter-c` `.wasm` (CLI 0.27.2, pinned grammar tags — never `tree-sitter-wasms` prebuilts, never native `node-tree-sitter`): parse under Bun 1.4.4 (small Go file; magpie pseudo-C sample with `SUB41`/`undefined4`; ground-truth Go function); record loads/time/ERROR-node rate. Similarity sanity: renamed-identifiers-only variant must score ≫ mutated-logic variant. gopls smoke via `vscode-jsonrpc` client (hover/references/callHierarchy + startup latency). **Kill criteria:** Bun WASM fails → Node-sidecar fallback is an owner decision recorded before M5; pseudo-C ERROR rate high → tree-sitter-C restricted to signature-line parsing.
- **Acceptance:**
  - `docs/NOTES.md` contains verbatim outputs for Spikes A–F (or explicit `NOT INSTALLED`).
  - `git status --porcelain` shows `.scratch/` ignored; magpie manifest hashes recorded.
  - Pinned image digest **and** winning pre-pass tool (name + version + SHA-256) recorded in `docs/NOTES.md` for M1/M3 config; Spike F verdict (adopt tree-sitter/gopls vs. fallback) recorded.

### M1: Repo Scaffold & Fleet Governance (~1–2 h)
- **Do:** Port §3.3 files from sibling `../github`; write §6.1 root artifacts,
  `.gitignore` (incl. `.scratch/`, `.rea-context/`, `review/`), and `src/config.ts`
  (Zod: `reaImage` digest-pinned, `reaEngine: docker|podman`, `containerName`,
  `defaultAgent: opencode|claude`, `maxConcurrency: 4`, `retryLimit: 5`,
  `serverPort: 4173`, `dataDir`, per-project `gateCommands` argv arrays — never shell strings).
  `bun install && lefthook install`.
- **Acceptance:** `bun run typecheck` → 0; `bun run lint` → 0;
  `LEFTHOOK_STRICT=0 lefthook run pre-commit` → 0.

### M2: SQLite Layer (~3–4 h)
- **Do:** `src/db/schema.sql` (§6.2 verbatim), `client.ts` (`openDatabase`,
  pragmas, idempotent apply, `immediateTransaction()`), `queries.ts` (typed
  prepared statements incl. logical/instance/member joins).
- **Acceptance:** `bun test tests/db.test.ts` → 0 covering: WAL mode, STRICT
  rejection, `UNIQUE(project,kind,canonical_name)` conflict, cross-binary logical
  merge (two instances → one logical), cascade deletes, `parked` status accepted.

### M3: REA Provider Client, Go Pre-Pass & Importer (~1.5 days; gated by Spike D)
- **Do:**
  1. `src/rea/client.ts` — spawn `["docker","exec","-i",container,"rea","mcp"]`
     (or podman), minimal stdio JSON-RPC MCP client; `ensureContainer()` with argv
     arrays; long MCP timeouts for magpie-scale analysis; **target binaries
     bind-mounted read-only** (e.g. `/targets:ro`).
  2. `src/rea/schema.ts` — Zod validation of captured REA dump shapes (from M0 fixtures only).
  3. `src/rea/prepass.ts` (D22) — run the Spike-D-winning tool (checksum-pinned
     binary, argv spawn) per binary; parse JSON → names, `origin`
     (own/stdlib/runtime/vendor), method/stdlib signatures, struct layouts,
     files, buildinfo; store per-instance `go_symbol` + types JSON. Also run
     `diec` once per binary (pinned DB version) → per-binary fingerprint JSON.
  4. `src/rea/importer.ts` — MERGE pre-pass + REA dump → `binaries`/
     `function_instances`/`logical_functions` (with `origin`)/`logical_members`/
     `call_edges`; canonical key = pre-pass Go symbol path, else REA name, else
     `instance:<binary>:<address>` (never guess-merge). **Auto-resolve (D22):**
     stdlib/runtime/vendor logicals with recovered signatures get
     `symbols(source='prepass', confidence=1.0)` rows and **NO cards**; invoke
     M4 seeding for `own` logicals only (both stage cards). Compute SHA-256;
     idempotent re-import (identical row counts).
- **Acceptance:** `bun test tests/rea.test.ts` → 0 (schema validation on fixture
  dump; pre-pass fixture: stdlib logical auto-resolved with zero cards, own
  logical carded; two-binary fixture merges shared Go functions into single
  logicals; re-import idempotent).

### M4: Scheduler — Tarjan Metadata + Per-Card State Machine (~half day)
- **Do:**
  1. `src/scheduler/graph.ts` — Gemini's verified `computeBottomUpWaves`
     (Tarjan SCC over internal logical graph; external/thunk excluded from edges).
     Waves stored as metadata (D8).
  2. `src/scheduler/state-machine.ts` — legal-transition map (§6.2);
     `seedInitialCards()` (`own` logicals only, leaves `ready`, rest `blocked`,
     both stages; pre-pass auto-resolved logicals never seed — D22);
     `recomputeUnblockedCards()` (per-card unlock D8; SCC unit-unlock D9;
     Stage-2 gating D9; auto-resolved callees count as approved);
     `markCallersStale()` (D13, through logical edges);
     concurrency guard (`count(status='in_progress') < maxConcurrency`).
- **Acceptance:** `bun test tests/scheduler.test.ts` → 0 asserting Gemini's exact
  7-function fixture (`sccId`/`wave`/`isCycle`/`sccMembers`) **plus**: per-card
  unlock fires before whole-wave approval, SCC unit-unlock, Stage1→Stage2 gating,
  stale cascade, illegal transitions throw.

### M5: Worktree Manager, Context Bundle & Symbol Registry (~1 day, backend-first per D19)
- **Do:**
  1. `src/git/worktree.ts` — argv-array git only: `createWorktree`, `getWorktreeDiff`,
     `mergeWorktreeBranch` (conflict → explicit error, never force), `removeWorktree`,
     `pruneOrphanWorktrees`. Worktrees live under `<dataDir>/worktrees/<cardId>/`.
  2. `src/context/assembler.ts` — writes `.rea-context/task.json` + `PROMPT.md`
     in the worktree, excluded via the worktree's `.git/info/exclude` (never
     committed, asserted absent from staged files by M6 gates). Bundle contains
     **only**: per-instance evidence for the logical function (both binaries:
     disassembly, decompiled C, strings), table of already-approved callee
     symbols (logical name/signature/summary), SCC-peer stubs, output contract —
     Stage 1: RE-report JSON honoring the card's `report_depth` (D2);
     Stage 2: target file path + build/test command — and, on infra retries,
     prior stderr + agent-log tail; on human re-runs after `gate_failed`,
     the recorded gate output + unconsumed `diff_comments` (D21).
     **Never** target source (D16).
  3. `src/symbols/registry.ts` inside `immediateTransaction()` (D23):
     `proposeSymbol()` (C-identifier regex; name claimed at different logical →
     `conflict` with reason; **anchor resolution** — every `evidence_json` claim
     must resolve against the stored dump or the proposal fails as
     `failure_class='code'`; **computed confidence** from anchor coverage ×
     source factor, agent number advisory only; **signature unification** vs.
     approved callees — contradictions recorded as obligation failures, never
     silently accepted); obligation seeding (`name`/`signature`/
     `evidence_anchors` rows per card); `approveCardProposals()` (atomic
     promote, version bump, stale cascade on changed name/signature, unblock
     recompute, export regeneration). Also: vendored **RE skill** —
     `src/context/skill/` holds the adapted REA `reverse-engineer-anything`
     evidence/recovery discipline + EncidXVII playbook shapes mapped to
     `report_depth` (full=checklist, deep=playbook), pinned to the M0 tool
     catalog; bundle assembly inlines the depth-appropriate sections.
  4. `src/symbols/exporter.ts` — byte-deterministic (sorted by address, 2-space
     JSON + trailing newline) into `<target_repo>/rea/`: `symbols.json`
     (per-logical canonical entries incl. per-instance addresses + full report),
     `rea_symbols.h`, `import_symbols_ghidra.py` (Py2/3-compatible).
  5. `src/mcp/server.ts` — **our** MCP tools for agent sessions:
     `rea_get_symbol`, `rea_search_symbols`, `rea_list_callee_symbols`,
     `rea_propose_symbol` (backed by registry; distinct from upstream REA MCP).
  6. `src/scheduler/` depth assignment: at seed time, `report_depth='deep'` for
     SCC members and fan-in ≥ project threshold (config, default 5), else `'full'`;
     human-overridable per card.
- **Acceptance:** `bun test tests/worktree.test.ts` → 0 (create/diff/merge/remove
  on temp repo; `.rea-context/` invisible to `git status --porcelain`; bundle
  contains no source-tree paths) **and** `bun test tests/symbols.test.ts` → 0
  (conflict rejection, approval promotion, stale cascade, double-export SHA-256
  identical ×3 files, depth assignment on fixture graph).

### M6: Agent Runners & Deterministic Gates (~1 day)
- **Do:**
  1. `src/agents/{types,opencode,claude,stub,hook-injector}.ts` per §5.3 captured
     shapes; StubRunner reads `task.json`, proposes a symbol, optionally writes
     a stub file — fully deterministic offline. Hook injector wires fleet hooks
     via `.claude/settings.local.json` only.
  2. `src/gates/runner.ts` — sequential argv-array checks in worktree: no staged
     `.rea-context/`; `stop-verify-gate.sh` (`CLAUDE_PROJECT_DIR=<worktree>`,
     stdin `{"stop_hook_active":false}`); `lefthook run pre-commit` with
     `LEFTHOOK_STRICT=1` when target has lefthook; configured `gateCommands`
     (Go projects: pinned `go vet` + `staticcheck` — D24; never `golangci-lint`
     without legal review); light oracle cases for pure Stage-2 functions when
     the ground-truth harness is configured (full verdict model in M10).
  3. Failure classification rule table (D10/D23): exit-code/timeout/container/
     transport ⇒ `'infra'`; Zod-schema failure, anchor failure, gate rejection,
     oracle `MISMATCH` ⇒ `'code'`. Written to `task_attempts.failure_class` for
     every attempt; no auto-retry logic here — dispatch consumes it in M7.
  4. `src/agents/replay.ts` — `ReplayRunner`: persists every live run's NDJSON
     transcript keyed by bundle `sha256` (D11); identical bundle ⇒ replay
     recording through the same event-normalization path (real shapes, zero
     model calls) — used by M8/M9 UI development and the golden suite.
- **Acceptance:** `bun test tests/agents.test.ts` → 0 (fixture NDJSON parsing,
  abort/timeout cleanup, StubRunner end-to-end) **and**
  `bun test tests/gates.test.ts` → 0 (`debugger;` worktree → `failure_class='code'`;
  clean worktree → pass; killed agent → `failure_class='infra'`).

### M7: Run Dispatch with Infra-Only Auto-Retry (~half day)
- **Do:** `POST /api/cards/:id/run` + scheduler dispatch (headless; UI wiring in
  M8/M9 consumes the same endpoints): concurrency semaphore (D10, max 4),
  worktree create, bundle assemble, agent stream, gate run → `in_review` on pass.
  On `'infra'` failure: `infra_retry_count++`, record attempt, rebuild bundle
  with feedback, reuse worktree, requeue while `< retry_limit (5)`, else `parked`.
  On `'code'` failure: `gate_failed`, **no retry** — human Run again (now with
  gate output + `diff_comments` in bundle) or reject with feedback.
- **Acceptance:** `bun test tests/dispatch.test.ts` (new) → 0: StubRunner infra
  failure ×5 → `parked` with 5 `task_attempts`; gate failure → `gate_failed`
  after exactly 1 attempt; manual re-Run consumes feedback + comments and
  clears `consumed_at`; concurrency never exceeds `maxConcurrency`.

### M8: Server + Board Shell UI — backend APIs complete, UI lands (~1 day)
- **Do:**
  1. `src/server/{index,routes}.ts` — `Bun.serve` on `127.0.0.1` (configurable
     `HOST`/`PORT`): `GET /api/projects`, `POST /api/projects/import` (real,
     via M3 importer), `GET /api/projects/:id/board` (cards grouped by status
     incl. `parked`, wave metadata, `report_depth`, logical→instance addresses),
     `GET /api/projects/:id/graph` (logical nodes/edges + SCC groups),
     `GET /api/cards/:id/diff`, `POST /api/cards/:id/run|approve|reject`,
     `POST /api/cards/:id/comments`, `WS /ws/board/:id` push on any card
     transition. Serve built `web/` at `/`.
  2. `web/` per **D21**: React 19 + Vite + **Tailwind v4 + shadcn/ui +
     lucide-react + dnd-kit**, dark comfortable theme, CodeMirror read-only panes.
     8-column board (`Blocked, Ready, In Progress, Gate Failed, In Review,
     Approved, Stale, Parked`) with **compact cards** (logical name, stage badge,
     confidence chip, attempt dots, wave tag, depth badge), **virtualized
     rendering**, rich filters (wave/stage/platform/confidence/SCC-only),
     concurrency indicator, keyboard shortcuts (`j/k`, `r`, `a`, `x`, `/`),
     and the **wave-layered DAG call-graph pane** (SCC highlighted, zoom/pan,
     click node → card, scope filter). Run/Approve are **real actions** driving
     M7/M9 APIs — no placeholders, no stub data.
- **Acceptance:** `bun run build:web` → 0; `bun test tests/server.test.ts` → 0
  (ephemeral port: `GET /api/projects` 200, board/graph payload shapes, `/`
  serves UI, WS receives a transition event).

### M9: Card Drawer, Inline Diff Comments & Atomic Approval UI (~1 day)
- **Do:** Complete `web/` **right slide-over drawer** (D21): tabs
  `Evidence \| Report/Proposals \| Diff \| Log \| Gates` — per-instance
  disassembly/decompiled/strings (CodeMirror), report + proposals (conflicts
  highlighted), git diff with **inline comments** persisted via
  `POST /api/cards/:id/comments` → `diff_comments` (consumed into next bundle,
  M5), live streaming log (WS), gate output + attempt history
  (`failure_class` shown), **obligation ledger panel** (D23: per-claim
  `pending/satisfied/failed/unknown` + digests; Approve disabled until all
  satisfied or explicit override recorded with reason), graph scoped to card.
  **Run / Approve & Merge / Reject** pinned in drawer footer (D14 atomic
  action: merge → promote → export → unlock → worktree removal; reject →
  `ready` + note).
- **Acceptance:** `bun run build:web` → 0; `bun test tests/server.test.ts` → 0
  extended (approve flow end-to-end via StubRunner: symbols promoted, exports
  regenerated, callers unlocked, worktree removed, comment round-trip consumed).

### M10: E2E Verification, Oracle Differential & Live Magpie Smoke (~1 day + smoke time)
- **Do:**
  1. `tests/e2e.test.ts` (StubRunner, real Git/SQLite/gates, no network/keys):
     two-binary fixture (same Go functions in fake Linux+Windows instances) →
     pre-pass auto-resolves stdlib logicals (zero cards), `own` leaves `ready`,
     callers `blocked` → concurrent runs in isolated worktrees → gates →
     approve → `rea/` exports committed, callers auto-unlock; anchor-failure
     proposal rejected as `failure_class='code'`; collision → `conflict`;
     rename of approved symbol → caller `stale`; SCC unit-unlock;
     infra-failure card → `parked` after 5 attempts; code-failure card →
     `gate_failed` after 1 attempt (no auto-retry).
  2. **Oracle differential harness (D23/D24, verifier-side only — never in
     agent worktrees, D16):** seeded deterministic inputs generated from the
     approved signature (boundary scalars, empty/nil, malformed cases); oracle
     = harness-compiled ground-truth function; verdicts
     `PROVEN`/`TESTED_ONLY`/`MISMATCH` (failing input preserved as regression
     case)/`INCONCLUSIVE` — finite tests never yield `PROVEN`. Scoring:
     exact name/signature match vs. ground truth + normalized-CST similarity
     evidence (tree-sitter, Spike-F permitting) + gopls hover/references/
     callHierarchy checks. **Original binary is never executed on the host.**
  3. **Golden prompt/skill regression suite (D20/D23):** fixed tiny binaries +
     `ReplayRunner` transcripts; deterministic graders (exact-match name/
     signature, anchor resolution) in `bun test`; prompt/model change that
     regresses the golden score fails the suite.
  4. `scripts/live-magpie-smoke.sh` (**manual gate**, `REA_KANBAN_LIVE_SMOKE=1`):
     import both real magpie binaries via container REA + pre-pass, run one
     Stage-1 card with a real agent, score proposed name/signature against
     verifier-only source, record results in `docs/NOTES.md`. Never invoked by CI.
  5. Full suite + spec audit checklist in `docs/NOTES.md`; PR to `main` with
     Summary / Milestones / Verification outputs / `Closes #N` per fixed issue.
- **Acceptance:** `bun run typecheck && bun run lint && bun test && bun run build:web`
  → 0 with 0 failures, 0 skipped. Live smoke recorded separately (pass or honest
  failure notes — never faked).

---

## 8. Gotchas (re-read before every milestone)

1. **No host Ghidra.** `analyzeHeadless` is absent by design; all Ghidra access is
   REA-in-container. Never add a host-install step.
2. **Pin the image by digest** captured in M0; `:latest`/floating tags forbidden
   in committed config. First pull ~8 GB; container needs several GB RAM and
   long MCP timeouts (upstream guide: `GHIDRA_HEADLESS_MAXMEM=4G`, client timeout
   up to 1800 s) for the 109 MB magpie binary.
3. **UID/GID mapping:** upstream image runs as uid/gid 1000 (`REA_UID/REA_GID`).
   Bind-mount targets read-only; verify ownership in Spike C before M3.
4. **REA inventories are whole-response** (no paging). Store the full dump once;
   never put it in a prompt. Per-card bundles only (D11) — and Spike D is the
   kill-switch if this proves unusable.
5. **Go symbols contain `/` and `.`** (`github.com/x/y.Func`). Slugify +
   short-hash logical IDs and branch names (`rea/fn-<slug>-s<stage>`); never
   interpolate raw symbols into paths, branches, or shell strings.
6. **Generated Ghidra re-import script must be Py2/3-compatible** (no f-strings,
   no `pathlib`) until M0 proves PyGhidra-only.
7. **`claude -p --output-format stream-json` REQUIRES `--verbose`**; **never**
   pass `--command` with `opencode run --format json`.
8. **Linked worktrees have a `.git` FILE, not a directory** — use
   `git -C <dir> rev-parse --is-inside-work-tree`; verify `lefthook` + stop-gate
   inside worktrees in Spike B.
9. **Fleet-managed files are read-only to agents** — overrides only in
   `lefthook-local.yml` / `.claude/settings.local.json` (exit `2` otherwise).
10. **Never commit `.rea-context/`** — worktree-local exclude + gate assertion (M5/M6).
11. **Always `BEGIN IMMEDIATE`** for SQLite writes; deferred txns throw
    `SQLITE_BUSY` when parallel sessions finish together.
12. **External/thunk functions never block callers** — exclude from internal
    edges before SCC/wave computation (metadata) and unlock checks.
13. **Verifier-only source (D16):** bundles, prompts, exports, and STUB fixtures
    for agents must contain zero target-source content. The harness compares;
    agents guess from binary evidence.
14. **Magpie binaries are ~109 MB** — `.scratch/` only, SHA-256 manifest in
    `docs/NOTES.md`, never tracked, never in CI (network + size).

---

## 9. Definition of Done

- [ ] M0–M10 committed cleanly on `feat/initial-mvp` (explicit staging, sign-off, one commit per milestone).
- [ ] `docs/NOTES.md` records all M0 spike outputs verbatim (A–F), pinned image digest, **pre-pass bake-off verdict** (tool + version + SHA-256), magpie SHA-256 manifest, and any Spike-D/F decisions.
- [ ] REA runs only via pinned GHCR image + `docker exec … rea mcp` as the sole decompiler; no host Ghidra, no `:latest`; pclntab pre-pass is metadata-only beside it (D3/D22).
- [ ] Determinism stack live (D23): anchor-checked reports, computed confidence, signature unification, failure-class rule table, obligation-ledger approval gating, oracle verdicts (`PROVEN/TESTED_ONLY/MISMATCH/INCONCLUSIVE`), golden prompt regression suite.
- [ ] Fleet `bun-biome` governance wired and passing; REA-Kanban typecheck/lint/tests/build all exit `0`, 0 skipped.
- [ ] Board + call-graph UI live via WebSocket push; atomic approve merges/promotes/exports/unlocks/cleans up.
- [ ] StubRunner E2E covers cross-binary merge, SCC unit-unlock, conflict, stale cascade, infra-retry→parked, code-failure no-retry.
- [ ] Live magpie smoke recorded (manual gate) with verifier-scored Stage-1 result — or honest failure analysis.
- [ ] No machine-local paths, no committed binaries/source zips, no shell-string interpolation, no committed `.rea-context/`, no `NOSONAR`/skipped tests.
- [ ] PR opened with full verification evidence.

---

## Appendix A: Decision Trace vs. Gemini Draft

| Topic | Gemini draft | This spec (owner-confirmed 2026-12-09) | Round |
| --- | --- | --- | --- |
| Stages | Toggleable 2-stage (D2) | **Both stages in v1, always** (D2) | 1 |
| Stage-1 output | Name+sig+summary+confidence | **Full RE report + per-function `report_depth` knob** (D2, T2) | 3, 7 |
| Stage-2 language | C-centric exports | **Per-project choice; Go for magpie** | 2, 6 |
| Ghidra path | Own `ExportReaKanban.py` headless dumper | **REA-in-container (GHCR pinned)** as sole decompiler; no dumper (D3 + Round-8 clarification) | 1, 2, 4, 5, 8 |
| Go symbol recovery | Ghidra dump names assumed | **Deterministic pclntab pre-pass; stdlib auto-resolved, no cards** (D22) | 8 |
| Determinism | LLM-confidence + human-read gates | **Anchors + computed confidence + obligation ledger + oracle verdicts** (D23) | 8 |
| AST/LSP analysis | (absent) | **Spike-F-gated web-tree-sitter + gopls verifier services** (D24) | 8 |
| Fixture | Tiny self-compiled ELF | **magpie v0.1.6047 ×2 binaries + source (verifier-only)** (D4/D16) | 1, 5, 6 |
| Binaries/projects | One binary per project | **One project, two binaries, shared logicals** (D5/D6) | 2, 6 |
| Scheduling | Strict wave barrier + stale | **Per-card unlock; waves = metadata; SCC unit-unlock** (D8/D9) | 1, 3 |
| UI placement | All UI at M9 | **Backend-first: loop proven M5–M7, board M8, drawer M9; + call-graph** (D19/D21, T1) | 1, 2, 6, 7 |
| UI/UX design | 'Minimal clean CSS' (assumed) | **Dark comfortable; Tailwind v4 + shadcn/ui + lucide + dnd-kit; wave DAG; tabbed drawer; all 4 review extras** (D21) | 7 |
| Agents | OpenCode + Claude + Stub | Same (D18) — confirmed | 2 |
| Concurrency | Unbounded-ish config | **Max 4** (D10) | 2 |
| Failures | Manual retry (attempt_count) | **Infra-only auto-retry ×5 → parked; code failures never auto-retry** (D10, T3) | 3, 5, 7 |
| Approval | Human UI approve (M9) | Human, **single atomic action** (D14) | 1, 4 |
| Gates | Two-layer strict | Same (D15) — confirmed | 4 |
| Renames | Stale cascade | Same (D13) — confirmed | 4 |
| Exports | SQLite + 3 files | Same (D12) — confirmed | 3 |
| Target repo | Worktrees in target repo | Same + external data dir (D17) | 4, 5 |
| Context | Deterministic bundle | Same, cross-binary merged + content-addressed bundles/replay (D11/D23) | 4, 6, 8 |
| Tests | Stub E2E at M10 | Stub E2E + golden prompt regression + **manual-gated live magpie smoke** (D20/D23) | 4, 8 |
| Board refresh | WS API | **WS push only** (no watcher/polling) | 5 |
| License/layout | Apache-2.0, flat `src/` | Same (D1) — confirmed | 3, 5 |
| Stack base | Greenfield Bun/TS | Same; vibe patterns only (D1) | 1 |

Kept intact from Gemini (verified bones): SQLite discipline, Tarjan implementation
+ fixture, fleet hook contracts, worktree isolation, argv-array spawning,
deterministic exports, §6.1 root artifacts.

## Appendix B: Rough Sizing (agent-execution estimates, excl. owner review)

| Milestone | Estimate |
| --- | --- |
| M0 (incl. ~8 GB pull + magpie REA import) | 3–6 h wall-clock |
| M1–M2 | 0.5 day |
| M3 (REA client + pre-pass + importer) | 1.5 day |
| M4 | 0.5 day |
| M5 (worktree+bundle+symbols+ledger model) | 1 day |
| M6 (agents+gates+replay) | 1 day |
| M7 (dispatch+retry) | 0.5 day |
| M8 (server + board shell UI, D21) | 1 day |
| M9 (drawer + comments + approval UI) | 1 day |
| M10 (excl. live smoke run; incl. oracle + golden suite) | 1 day |
| **Total to PR-ready** | **~6–7 working days** |

## Appendix C: Research Shortlist (2026-12-09, 4 read-only lanes)

**ADOPT:** REA + `rea-agent-docker` GHCR image (already D3) · GoReSym *or*
unstrip, checksum-pinned, one winner from Spike-D bake-off (D22) · `diec`
(MIT) import fingerprint · adapted REA `reverse-engineer-anything` skill +
EncidXVII playbooks as vendored bundle contracts (Apache-2.0/MIT) · pinned
`staticcheck` (MIT) in Go gates (D24) · `web-tree-sitter` WASM + gopls LSP
(D24, Spike-F gated).

**BORROW PATTERN:** kong bundle/eval scoring (M5/M10) · decomp-agents
SQLite-claim/merge-escalation edge cases (M4/M7 tests, no license — pattern
only) · reagent plan-manifest/dry-run + parity tiers (M3/M9) · caprock
done-criteria feedback loop (M6/M7) · bethington/ghidra-mcp normalized-hash
cross-binary matching as Spike-D failed-symbol fallback · REA obligation-
ledger/Evidence model (D23).

**WATCH:** t3code ACP adapter / orca fan-out (if D18 grows) · FLOSS (only if
REA strings miss Go strings on magpie) · capa (M10 smoke trial) · Rizin as
Spike-D contingency provider (needs owner decision, contradicts D3) ·
Binary Ninja/IDA (license-blocked; only with explicit budget approval).

**IGNORE:** redress/GoRE (AGPL-3.0) · diaphora code (AGPL-3.0 + IDA) ·
DIRTY ML naming (66% ceiling, wrong domain) · GumTree (L effort, JVM, LGPL)
· golangci-lint (GPL-3.0, pending review) · native `node-tree-sitter` under
Bun · Snowman/RetDec (stale/dead) · IDA Free (non-commercial, cloud
decompiler) · vibe-kanban Rust forks (0–1★) · offensive-scoped skills
(wrong threat model vs D16) · angr in v1 (Go-runtime mismatch) · executing
the original binary on the host (ever — D16/D23 safety boundary).
