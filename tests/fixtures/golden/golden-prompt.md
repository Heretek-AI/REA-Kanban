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
  bundle: a contradiction with a recorded callee type at the same
  position fails the signature obligation and blocks approval.
- Propose a valid C identifier (`^[A-Za-z_][A-Za-z0-9_]*$`). A name
  already approved for a different function is a conflict — propose a
  distinct name.

## Report contract (short form)

Emit the JSON report described under "Output contract" below. Name,
signature, summary, and evidence anchors are always required;
`algorithm_notes` and `types` are optional at `full` depth.


## Evidence for this function

Logical: example.com/golden/hash.HashString (1 instance(s), report_depth=full)

### Instance linux-amd64 @ 0x401000
`binary_sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` ghidra_name=main.HashString go_symbol=example.com/golden/hash.HashString size_bytes=0

Decompiled C:
```c
uint32_t HashString(char *s) { return 0; }
```

Disassembly:
```asm
00401000: push rbp
00401001: ret

```

Strings (1):
- "golden-string"

## Output contract — Stage 1 RE report (D2). Emit ONE JSON object:
Output contract — Stage 1 RE report (D2). Emit ONE JSON object:

{
  "proposed_name": "<C identifier>",
  "c_signature": "<C-style signature>",
  "summary": "<one-paragraph purpose>",
  "evidence_json": {
    "anchors": [
      {"binary_sha256": "<64-hex>", "address": "0x…", "disasm_offset": 0},
      {"binary_sha256": "<64-hex>", "address": "0x…", "string_xref": "<exact string>"},
      {"binary_sha256": "<64-hex>", "address": "0x…", "rtype_va": 0}
    ]
  },
  "confidence_advisory": 0.0
}

Evidence-anchor requirement (D23): every claim in evidence_json must
resolve against the stored dump — {binary_sha256, address,
disasm_offset|string_xref|rtype_va}. Unresolvable anchors fail the
proposal as failure_class='code'. Confidence is COMPUTED by the
registry (anchor coverage × source factor); your number is advisory.

FULL depth (short form): algorithm_notes/types_json are optional;
name, c_signature, summary and evidence anchors are always required.
