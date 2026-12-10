<!--
  REA-Kanban vendored bundle contract — attribution & pins.
  Adapted (not copied wholesale) from the REA `reverse-engineer-anything`
  skill (morluto/rea, MIT) §"Plan broader investigations" +
  §"Work summary-first" and `references/evidence-workflows.md`, plus the
  EncidXVII playbook shape (multi-pass deep reconstruction: control flow,
  types, calling convention, algorithm skeleton) mapped onto
  REA-Kanban `report_depth='deep'` (playbook form). Pin: upstream REA
  skill v63 metadata (see review/rea/.agents/skills/reverse-engineer-anything/SKILL.md;
  M0 catalog tests/fixtures/rea-tools-list.json, 274 tools, pinned image
  @sha256:085fb81c… — docs/NOTES.md §Spike C).
  This file is inlined verbatim into `.rea-context/PROMPT.md` for
  `report_depth='deep'` Stage-1 cards by src/context/assembler.ts.
-->

# Reverse-engineering playbook (deep)

This is a high-centrality or cyclic function: the report must reconstruct
its algorithm and types, not just name it. Work the passes in order; do
not sign off a pass you did not actually perform.

## Pass 1 — Evidence inventory (REA §Work summary-first, adapted)

- List what the bundle gives you per binary instance: disassembly,
  decompiled C, strings. Note agreements and disagreements between the
  two binaries — a call present in one but not the other is a finding,
  not noise.
- Summary-first: form the one-sentence purpose hypothesis from the
  decompiled body, then verify it line-by-line against the disassembly.
  The disassembly is the observation; decompiled C is an inference.
- Every conclusion separates **observations**, **inferences**, and
  **unknowns**. Preserve limitations and incomplete coverage verbatim —
  truncated decompiler output and missing instances stay visible in the
  report, never smoothed over.

## Pass 2 — Control flow & algorithm skeleton (EncidXVII playbook shape)

- Reconstruct the basic-block skeleton: entry, branches, loops, exits,
  error returns. Name each block by what it does (validate / iterate /
  transform / emit), not by address.
- Write `algorithm_notes` as that skeleton in prose + a numbered step
  list. Mutual-recursion peers (SCC stubs in this bundle) are named
  roles in the skeleton; their internals are out of scope.
- State the function's invariants and its failure modes explicitly:
  which inputs produce panics/errors, which produce partial results.

## Pass 3 — Types & calling convention (EncidXVII playbook shape)

- Recover the full type picture in `types_json`: parameters, returns, and
  every struct/interface field the body touches, with widths and
  offsets where the evidence shows them.
- Check argument registers/stack slots at every call site in the
  disassembly against your signature — width mismatches are the #1
  signature error. The registry does NOT mechanically check widths
  today (it compares your signature tokens against your own prior
  signature tokens — see Pass 3 callee-cross-check note), so verify
  widths from evidence yourself and report contradictions.
- Cross-check callees against the approved callee table in this bundle
  YOURSELF (evidence-first): the registry currently compares your
  signature's parameter TYPES against your OWN previously recorded
  signature tokens (normalized token equality; pointer stars /
  whitespace ignored, parameter names ignored) — that check blocks
  approval, but it does NOT mechanically verify callee types. A callee
  whose recorded type contradicts your usage must be REPORTED in your
  summary/notes and resolved from evidence; never silently accept it.

## Pass 4 — Confidence & unknowns ledger (REA §Plan broader investigations, adapted)

- Keep a finding ledger: each conclusion linked to its anchors
  `{binary_sha256, address, disasm_offset|string_xref|rtype_va}`,
  its evidence type, and its remaining unknowns.
- Confidence is computed by the registry (anchor coverage × source
  factor: exact-anchor 1.0, reflection 0.9, pattern/FID-like = score,
  guess = capped low); your number is advisory. Partial anchor coverage
  lowers it proportionally — never claim anchors you did not check.
- Every anchor cited MUST resolve against the stored dump, or the whole
  proposal fails as `failure_class='code'`. An unknown you cannot
  resolve is recorded as an unknown, never papered over with a guess
  presented as fact.

## Report contract (deep form)

Submit the report by calling the board MCP tool `rea_propose_symbol`
(reachable via the `mcp-serve` registration in this worktree) with the
JSON report fields: cardId, kind="function", proposedName, cSignature,
summary, algorithmNotes, typesJson (a stringified
`{params, returns, structs}` object), and evidence (object with
`anchors`). After the call, ALSO emit the same JSON report as your
final text block (a ```json fenced block): if the MCP call did not
land (no pending proposal on the card), dispatch parses that final
JSON and submits it through the registry as a fallback. At `deep`
depth, `algorithm_notes` and `types_json` are REQUIRED and
non-trivial: empty or placeholder values fail the report contract.
