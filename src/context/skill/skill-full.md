<!--
  REA-Kanban vendored bundle contract — attribution & pins.
  Adapted (not copied wholesale) from the REA `reverse-engineer-anything`
  skill (morluto/rea, MIT) §"Work summary-first" + "Finish the task" and
  `references/evidence-workflows.md`, plus the EncidXVII playbook shape
  (FID-style signature confidence ladder) mapped onto REA-Kanban
  `report_depth='full'` (checklist form). Pin: upstream REA skill v63
  metadata (see review/rea/.agents/skills/reverse-engineer-anything/SKILL.md;
  M0 catalog tests/fixtures/rea-tools-list.json, 274 tools, pinned image
  @sha256:085fb81c… — docs/NOTES.md §Spike C).
  This file is inlined verbatim into `.rea-context/PROMPT.md` for
  `report_depth='full'` Stage-1 cards by src/context/assembler.ts.
-->

# Reverse-engineering discipline (full)

You are naming and typing ONE function from binary evidence only. No source
is available and none will be shown; every claim you make must be checkable
against the evidence in this bundle.

## Evidence comes first (REA §Work summary-first, adapted)

- Work from the per-instance evidence in this bundle, summary-first: the
  decompiled body and the disassembly both describe the same function —
  cross-check them before signing anything. Where they disagree, the
  disassembly wins (it is the observation; decompiled C is an inference).
- Every conclusion must distinguish **observations**, **inferences**, and
  **unknowns**. Cite evidence in your report (the anchor contract below);
  never present an inference as if it were observed, and never imply that
  static analysis observed execution.
- Supported names (per-instance ghidra_name / go_symbol) are hints, not
  authority: Ghidra's `FUN_…` names carry no information, and pre-pass Go
  symbols are strong but not proof.
- Preserve limitations and incomplete coverage. A bounded negative search
  stays bounded — do not describe a partial investigation as complete.

## Answer discipline (REA §Finish the task, adapted)

- Close out by stating what the evidence proves, what it suggests, and
  what remains unknown, in that order.
- Do not repeat an identical analysis to restate the same result; make a
  focused follow-up only when the returned evidence leaves a specific
  question unanswered.

## FID-style confidence ladder (agent advisory only)

Confidence is computed by the registry from anchor coverage × source
factor — the number you supply is advisory. Reason about it honestly:

- **exact-anchor (1.0):** every claim resolves to a stored disassembly
  offset / string xref / rtype VA in this bundle.
- **reflection (0.9):** the claim is corroborated by Go runtime type
  (`rtype`) evidence that resolves in the stored dump.
- **pattern/FID-like:** a recognizable library-call pattern with partial
  anchors. Partial anchor coverage lowers the computed confidence
  proportionally — never claim anchors you did not check.
- **guess:** low ceiling; the registry caps it regardless of what you
  write.

## Claim discipline (READ before writing the report)

- Every evidence anchor you cite MUST resolve: `{binary_sha256, address}`
  plus one of `disasm_offset` (must fall inside the stored disassembly),
  `string_xref` (the string must be present in the instance's strings),
  or `rtype_va` (must resolve in the stored dump). An unresolvable
  anchor FAILS THE WHOLE PROPOSAL as `failure_class='code'` — it does
  not fall back to a lower confidence.
- Signature calls must agree with approved callee signatures in this
  bundle. The registry currently compares your signature's parameter
  TYPES against your OWN previously recorded signature tokens (normalized
  token equality; pointer stars / whitespace ignored, parameter names
  ignored) — a contradiction with your own prior tokens fails the
  signature obligation and blocks approval. Cross-check callee usage
  yourself from the bundle evidence and REPORT contradictions in your
  summary; the registry does not yet mechanically verify callee types.
- Propose a valid C identifier (`^[A-Za-z_][A-Za-z0-9_]*$`). A name
  already approved for a different function is a conflict — propose a
  distinct name.

## Report contract (short form)

Submit the report by calling the board MCP tool `rea_propose_symbol`
(reachable via the `mcp-serve` registration in this worktree) with the
JSON report fields: cardId, kind="function", proposedName, cSignature,
summary, evidence (object with `anchors`), and — at deep depth —
algorithmNotes and typesJson. After the call, ALSO emit the same JSON
report as your final text block (a ```json fenced block): if the MCP
call did not land (no pending proposal on the card), dispatch parses
that final JSON and submits it through the registry as a fallback.
Name, signature, summary, and evidence anchors are always required;
`algorithm_notes` and `types_json` are optional at `full` depth.
