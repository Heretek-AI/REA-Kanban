import { AlertTriangle, MessageSquare, Play, ShieldCheck, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type CardDetail,
  type CardDiffComment,
  postApprove,
  postComment,
  postReject,
  postRun,
  subscribeCard,
} from "@/api";
import { Button } from "@/components/ui/button";
import { CodePane } from "./CodePane";

/**
 * M9 card drawer (spec §7 M9, D21): right slide-over replacing the M8
 * static `CardDetailPane` (the pane is folded into this drawer's
 * Evidence tab — one surface, no duplicated detail rendering).
 *
 * Tabs: Evidence | Report/Proposals | Diff | Log | Gates.
 * Footer (pinned): Run / Approve & Merge / Reject. Approve is
 * disabled unless every obligation is satisfied OR an override
 * reason is entered (D23); a server-side obligations 409 surfaces
 * here and prompts for the override reason. Reject needs a note
 * (textarea) → card returns to `ready`.
 *
 * Diff rendering is a hand-rolled unified-diff view (no new dep,
 * documented simplification): line numbers are computed from hunk
 * headers exactly, and clicking a diff line opens an inline comment
 * box that POSTs via `postComment`.
 */

const TABS = ["Evidence", "Report/Proposals", "Diff", "Log", "Gates"] as const;
type DrawerTab = (typeof TABS)[number];

interface CardDrawerProps {
  detail: CardDetail;
  busy: boolean;
  onClose: () => void;
  /** Refresh the board + detail after any successful action. */
  onChanged: (notice: string) => void;
  /** Surface an error in the App-level banner. */
  onError: (message: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Trim long gate output for display (full text stays server-side). */
function trimmed(text: string, max = 600): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more chars)` : text;
}

/** Parse an obligation's `detail_json` for display (never throws). */
function obligationDetail(row: Record<string, unknown>): Record<string, unknown> {
  const raw = row.detail_json;
  if (typeof raw !== "string" || raw.length === 0) return {};
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return { raw };
  }
}

const OBLIGATION_BLOCKING = new Set(["pending", "failed", "unknown", "unsupported", "skipped"]);

function obligationColor(status: string): string {
  if (status === "satisfied") return "bg-emerald-900 text-emerald-200";
  if (status === "failed") return "bg-red-900 text-red-200";
  return "bg-amber-900 text-amber-200";
}

// ---------------------------------------------------------------------------
// Diff parsing (hand-rolled unified diff; documented simplification)
// ---------------------------------------------------------------------------

interface DiffLine {
  kind: "context" | "add" | "del" | "hunk" | "file" | "other";
  text: string;
  /** New-file line number (the comment anchor); null for hunk/meta lines. */
  newLineNo: number | null;
  oldLineNo: number | null;
  filePath: string | null;
}

/**
 * Parse a unified diff into renderable lines with accurate new-side
 * line numbers derived from hunk headers (`@@ -a,b +c,d @@`). The
 * current file is tracked from `+++ b/<path>` lines; comments anchor
 * to the new-side number (for deletions: the old-side line number).
 */
export function parseUnifiedDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let filePath: string | null = null;
  let oldNo = 0;
  let newNo = 0;
  // (#39) Header recognition only OUTSIDE hunks: a `+++`/`---` line
  // inside a hunk is content (`+++ counter;`), not a file header.
  // Deletions (`+++ /dev/null`) take the path from the preceding
  // `--- a/<path>` header instead of null.
  let inHunk = false;
  let pendingOldPath: string | null = null;
  const stripPrefix = (header: string, prefix: string): string =>
    header.startsWith(prefix) ? header.slice(prefix.length) : header;
  for (const rawLine of diff.split("\n")) {
    if (!inHunk && rawLine.startsWith("+++ ")) {
      const header = rawLine.slice(4).trim();
      filePath = header === "/dev/null" ? pendingOldPath : stripPrefix(header, "b/");
      out.push({ kind: "file", text: rawLine, newLineNo: null, oldLineNo: null, filePath });
      continue;
    }
    if (!inHunk && rawLine.startsWith("--- ")) {
      const header = rawLine.slice(4).trim();
      pendingOldPath = header === "/dev/null" ? null : stripPrefix(header, "a/");
      out.push({ kind: "file", text: rawLine, newLineNo: null, oldLineNo: null, filePath });
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk?.[1] !== undefined && hunk[2] !== undefined) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      out.push({ kind: "hunk", text: rawLine, newLineNo: null, oldLineNo: null, filePath });
      continue;
    }
    // A new file header block ends the previous hunk.
    if (!inHunk && rawLine.startsWith("diff --git ")) {
      out.push({ kind: "file", text: rawLine, newLineNo: null, oldLineNo: null, filePath: null });
      filePath = null;
      pendingOldPath = null;
      continue;
    }
    if (rawLine.startsWith("+")) {
      out.push({ kind: "add", text: rawLine, newLineNo: newNo, oldLineNo: null, filePath });
      newNo++;
      continue;
    }
    if (rawLine.startsWith("-")) {
      out.push({ kind: "del", text: rawLine, newLineNo: null, oldLineNo: oldNo, filePath });
      oldNo++;
      continue;
    }
    if (rawLine.startsWith("\\")) {
      out.push({ kind: "other", text: rawLine, newLineNo: null, oldLineNo: null, filePath });
      continue;
    }
    // Context line (or the trailing empty split artifact).
    out.push({
      kind: "context",
      text: rawLine,
      newLineNo: newNo,
      oldLineNo: oldNo,
      filePath,
    });
    oldNo++;
    newNo++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tab bodies
// ---------------------------------------------------------------------------

function EvidenceTab({ detail }: { detail: CardDetail }): React.JSX.Element {
  const [activeInstance, setActiveInstance] = useState(0);
  const instance = detail.instances[activeInstance];
  if (detail.instances.length === 0) {
    return <p className="text-sm text-zinc-500">No instances for this logical yet.</p>;
  }
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-1.5" role="tablist" aria-label="Binary instances">
        {detail.instances.map((inst, i) => (
          <button
            key={`${inst.platform}-${inst.address}`}
            type="button"
            role="tab"
            aria-selected={i === activeInstance}
            onClick={() => setActiveInstance(i)}
            className={
              i === activeInstance
                ? "rounded-md bg-zinc-100 px-2 py-1 font-mono text-[11px] font-semibold text-zinc-900"
                : "rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-300 hover:bg-zinc-800"
            }
          >
            {inst.platform} {inst.address}
          </button>
        ))}
      </div>
      {instance !== undefined ? (
        <div className="space-y-4">
          <section>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Decompiled C — {instance.platform} {instance.address}
            </h4>
            <CodePane
              value={instance.decompiledC || "// (no decompiled C stored)"}
              language="cpp"
            />
          </section>
          <section>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Disassembly
            </h4>
            <CodePane
              value={instance.disassembly || "// (no disassembly stored)"}
              language="plain"
            />
          </section>
          <section>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Strings
            </h4>
            {instance.strings.length > 0 ? (
              <ul className="rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
                {instance.strings.map((s) => (
                  <li key={s} className="truncate">
                    {s}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-zinc-500">no strings stored</p>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}

function ReportTab({ detail }: { detail: CardDetail }): React.JSX.Element {
  const pending = detail.proposals.filter((p) => str(p.status) === "pending");
  const conflicts = detail.proposals.filter(
    (p) =>
      str(p.status) === "conflict" ||
      (p.conflict_reason != null && str(p.conflict_reason).length > 0),
  );
  const others = detail.proposals.filter(
    (p) => str(p.status) !== "pending" && str(p.status) !== "conflict",
  );

  function renderRow(p: Record<string, unknown>, highlight: boolean): React.JSX.Element {
    const name = str(p.proposed_name ?? p.proposedName, "?");
    const confidence = num(p.confidence);
    const computed = detail.card.confidence;
    return (
      <li
        key={str(p.id, name)}
        className={
          highlight
            ? "rounded border border-red-800 bg-red-950/50 px-2 py-1.5"
            : "rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5"
        }
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-zinc-100">{name}</span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
            {str(p.kind, "?")}
          </span>
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
              highlight ? "bg-red-900 text-red-200" : "bg-zinc-800 text-zinc-300"
            }`}
          >
            {str(p.status, "?")}
          </span>
          {confidence !== null ? (
            <span className="text-[11px] text-zinc-400">conf {confidence.toFixed(2)}</span>
          ) : null}
          {highlight ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-300">
              <AlertTriangle className="size-3.5" /> conflict
            </span>
          ) : null}
        </div>
        {str(p.c_signature ?? p.cSignature).length > 0 ? (
          <p className="mt-1 font-mono text-[11px] text-zinc-400">
            {str(p.c_signature ?? p.cSignature)}
          </p>
        ) : null}
        {str(p.summary).length > 0 ? (
          <p className="mt-1 text-[11px] text-zinc-400">{str(p.summary)}</p>
        ) : null}
        {/* (#29) Report fields the drawer previously dropped:
            algorithm notes, types, and evidence anchors. */}
        {str(p.algorithm_notes ?? p.algorithmNotes).length > 0 ? (
          <div className="mt-1">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">
              Algorithm notes
            </p>
            <p className="whitespace-pre-wrap text-[11px] text-zinc-400">
              {str(p.algorithm_notes ?? p.algorithmNotes)}
            </p>
          </div>
        ) : null}
        {str(p.types_json ?? p.typesJson).length > 0 &&
        str(p.types_json ?? p.typesJson) !== "{}" ? (
          <div className="mt-1">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">Types</p>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950 p-1.5 font-mono text-[10px] text-zinc-400">
              {str(p.types_json ?? p.typesJson)}
            </pre>
          </div>
        ) : null}
        {(() => {
          const ev = p.evidence_json ?? p.evidence;
          let anchors: Array<Record<string, unknown>> = [];
          if (typeof ev === "string" && ev.length > 0) {
            try {
              const parsed = asRecord(JSON.parse(ev) as unknown);
              const list = Array.isArray(parsed.anchors) ? parsed.anchors : [];
              anchors = list.filter(
                (a): a is Record<string, unknown> => typeof a === "object" && a !== null,
              );
            } catch {
              anchors = [];
            }
          } else if (typeof ev === "object" && ev !== null && !Array.isArray(ev)) {
            const list = (ev as Record<string, unknown>).anchors;
            if (Array.isArray(list)) {
              anchors = list.filter(
                (a): a is Record<string, unknown> => typeof a === "object" && a !== null,
              );
            }
          }
          if (anchors.length === 0) return null;
          return (
            <div className="mt-1">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500">
                Evidence anchors ({anchors.length})
              </p>
              <ul className="font-mono text-[10px] text-zinc-400">
                {anchors.map((a) => (
                  <li
                    key={`${str(a.binary_sha256)}@${str(a.address)}:${str(a.string_xref)}:${str(a.rtype_va)}`}
                    className="truncate"
                  >
                    {str(a.binary_sha256).slice(0, 12)}… @ {str(a.address)} · off{" "}
                    {typeof a.disasm_offset === "number" ? a.disasm_offset : "—"}
                    {str(a.string_xref).length > 0 ? ` · xref ${str(a.string_xref)}` : ""}
                    {str(a.rtype_va).length > 0 ? ` · rtype ${str(a.rtype_va)}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}
        {str(p.conflict_reason).length > 0 ? (
          <p className="mt-1 text-[11px] text-red-300">{str(p.conflict_reason)}</p>
        ) : null}
        {computed !== null ? (
          <p className="mt-1 text-[11px] text-zinc-500">
            canonical confidence {computed.toFixed(2)} (registry-computed, D23)
          </p>
        ) : null}
      </li>
    );
  }

  return (
    <div className="space-y-4">
      <section>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Pending proposals ({pending.length})
        </h4>
        {pending.length > 0 ? (
          <ul className="space-y-1.5 text-xs text-zinc-300">
            {pending.map((p) => renderRow(p, false))}
          </ul>
        ) : (
          <p className="text-xs text-zinc-500">
            no pending proposals — run the card to generate one.
          </p>
        )}
      </section>
      {conflicts.length > 0 ? (
        <section>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-red-300">
            Conflicts ({conflicts.length})
          </h4>
          <ul className="space-y-1.5 text-xs text-zinc-300">
            {conflicts.map((p) => renderRow(p, true))}
          </ul>
        </section>
      ) : null}
      {others.length > 0 ? (
        <section>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-400">
            Decided ({others.length})
          </h4>
          <ul className="space-y-1.5 text-xs text-zinc-300">
            {others.map((p) => renderRow(p, false))}
          </ul>
        </section>
      ) : null}
      <section>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Obligation ledger (D23)
        </h4>
        <ObligationLedger obligations={detail.obligations} />
      </section>
    </div>
  );
}

export function ObligationLedger({
  obligations,
}: {
  obligations: Array<Record<string, unknown>>;
}): React.JSX.Element {
  if (obligations.length === 0) {
    return (
      <p className="text-xs text-zinc-500">
        no obligations recorded yet — seeded on first proposal (name / signature /
        evidence_anchors).
      </p>
    );
  }
  return (
    <ul className="space-y-1 text-xs text-zinc-300">
      {obligations.map((o) => {
        const status = str(o.status, "?");
        const detailObj = obligationDetail(o);
        const owner = str(o.owner_sha256);
        const overrideReason = str(detailObj.reason);
        return (
          <li
            key={str(o.id, str(o.kind))}
            className="flex flex-wrap items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5"
          >
            <span className="font-mono text-zinc-100">{str(o.kind, "?")}</span>
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${obligationColor(status)}`}
            >
              {status}
            </span>
            {owner.length > 0 ? (
              <span className="font-mono text-[10px] text-zinc-500" title={owner}>
                owner …{owner.slice(-8)}
              </span>
            ) : null}
            {detailObj.override === true && overrideReason.length > 0 ? (
              <span className="text-[11px] text-amber-300">override: {overrideReason}</span>
            ) : null}
            {typeof detailObj.detail === "string" && detailObj.detail.length > 0 ? (
              <span className="text-[11px] text-zinc-500">{detailObj.detail}</span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function DiffTab({
  detail,
  onChanged,
  onError,
}: {
  detail: CardDetail;
  onChanged: (notice: string) => void;
  onError: (message: string) => void;
}): React.JSX.Element {
  const [comments, setComments] = useState<CardDiffComment[]>(detail.comments);
  const [active, setActive] = useState<{ filePath: string; lineNo: number } | null>(null);
  const [draft, setDraft] = useState("");
  // (#11) Committed branch content (vs merge-base) is the primary
  // diff; uncommitted worktree edits render as a separate section.
  // Legacy `diff` field = committed for compat.
  const committedSource = detail.committedDiff ?? detail.diff;
  const lines = useMemo(() => parseUnifiedDiff(committedSource), [committedSource]);
  const uncommittedLines = useMemo(
    () => parseUnifiedDiff(detail.uncommittedDiff ?? ""),
    [detail.uncommittedDiff],
  );

  // Keep the local comment list in sync when the parent refetches detail.
  useEffect(() => {
    setComments(detail.comments);
  }, [detail.comments]);

  const commentsByLine = useMemo(() => {
    const map = new Map<string, CardDiffComment[]>();
    for (const c of comments) {
      const key = `${c.filePath}#${c.lineNo}`;
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [comments]);

  async function submitComment(filePath: string, lineNo: number): Promise<void> {
    const body = draft.trim();
    if (body.length === 0) return;
    try {
      await postComment(detail.card.id, filePath, lineNo, body);
      setComments((prev) => [
        ...prev,
        {
          id: `local-${Date.now().toString(36)}`,
          filePath,
          lineNo,
          body,
          createdAt: new Date().toISOString(),
          consumedAt: null,
        },
      ]);
      setActive(null);
      setDraft("");
      onChanged(`comment added at ${filePath}:${lineNo}`);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  if (committedSource.length === 0 && (detail.uncommittedDiff ?? "").length === 0) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-zinc-500">
          no worktree diff — the worktree is clean or gone (approved cards remove it, D14).
        </p>
        {comments.length > 0 ? <CommentList comments={comments} /> : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-[11px] text-zinc-500">
        click a line to comment — comments feed the next agent bundle (D21) and are marked consumed
        once assembled.
      </p>
      <div className="overflow-x-auto rounded border border-zinc-800 bg-zinc-950 font-mono text-[11px]">
        {lines.map((line, idx) => {
          const anchorLine = line.newLineNo ?? line.oldLineNo;
          const fileComments =
            line.filePath !== null && anchorLine !== null
              ? (commentsByLine.get(`${line.filePath}#${anchorLine}`) ?? [])
              : [];
          const clickable =
            line.kind !== "hunk" &&
            line.kind !== "file" &&
            line.filePath !== null &&
            anchorLine !== null;
          const bg =
            line.kind === "add"
              ? "bg-emerald-950/40 text-emerald-200"
              : line.kind === "del"
                ? "bg-red-950/40 text-red-200"
                : line.kind === "hunk"
                  ? "bg-zinc-900 text-zinc-400"
                  : line.kind === "file"
                    ? "bg-zinc-900 text-zinc-300 font-semibold"
                    : "text-zinc-300";
          const isActive =
            active !== null &&
            line.filePath === active.filePath &&
            anchorLine === active.lineNo &&
            line.filePath !== null;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no stable identity beyond position (hunk-derived parse output).
            <div key={`${idx}-${line.text.slice(0, 40)}`}>
              <button
                type="button"
                disabled={!clickable}
                onClick={() => {
                  if (line.filePath !== null && anchorLine !== null) {
                    setActive({ filePath: line.filePath, lineNo: anchorLine });
                    setDraft("");
                  }
                }}
                className={`flex w-full items-baseline gap-2 px-2 py-0.5 text-left ${
                  clickable ? "cursor-pointer hover:bg-zinc-900" : "cursor-default"
                } ${bg} ${isActive ? "outline outline-1 outline-zinc-500" : ""}`}
              >
                <span className="w-10 shrink-0 text-right text-zinc-600">
                  {line.newLineNo ?? line.oldLineNo ?? ""}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{line.text}</span>
                {fileComments.length > 0 ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-200"
                    title={fileComments.map((c) => c.body).join("\n")}
                  >
                    <MessageSquare className="size-3" /> {fileComments.length}
                  </span>
                ) : null}
              </button>
              {fileComments.map((c) => (
                <div
                  key={c.id}
                  className="mx-2 my-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300"
                >
                  <span className="font-mono text-zinc-500">
                    {c.filePath}:{c.lineNo}
                  </span>{" "}
                  {c.body}{" "}
                  <span className={c.consumedAt !== null ? "text-zinc-500" : "text-amber-300"}>
                    {c.consumedAt !== null ? `consumed ${c.consumedAt}` : "pending"}
                  </span>
                </div>
              ))}
              {isActive && active !== null ? (
                <div className="mx-2 my-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-2">
                  <p className="mb-1 font-mono text-[11px] text-zinc-400">
                    {active.filePath}:{active.lineNo}
                  </p>
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    rows={2}
                    placeholder="comment for the next agent run…"
                    className="w-full rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none focus:border-zinc-600"
                    aria-label="Inline diff comment"
                  />
                  <div className="mt-1.5 flex gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={draft.trim().length === 0}
                      onClick={() => void submitComment(active.filePath, active.lineNo)}
                    >
                      Add comment
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setActive(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {uncommittedLines.length > 0 &&
      uncommittedLines.some((l) => l.kind === "add" || l.kind === "del") ? (
        <section>
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-amber-300">
            Uncommitted changes (not on the branch yet)
          </h4>
          <div className="overflow-x-auto rounded border border-amber-900 bg-zinc-950 font-mono text-[11px]">
            {uncommittedLines.map((line) => (
              <div
                key={`${line.kind}-${line.filePath ?? ""}-${line.newLineNo ?? line.oldLineNo ?? ""}-${line.text.slice(0, 24)}`}
                className={`px-2 py-0.5 whitespace-pre-wrap break-all ${
                  line.kind === "add"
                    ? "bg-emerald-950/40 text-emerald-200"
                    : line.kind === "del"
                      ? "bg-red-950/40 text-red-200"
                      : line.kind === "hunk" || line.kind === "file"
                        ? "bg-zinc-900 text-zinc-400"
                        : "text-zinc-300"
                }`}
              >
                {line.text}
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {comments.length > 0 ? <CommentList comments={comments} /> : null}
    </div>
  );
}

function CommentList({ comments }: { comments: CardDiffComment[] }): React.JSX.Element {
  return (
    <section>
      <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
        Comments ({comments.length})
      </h4>
      <ul className="space-y-1 text-xs text-zinc-300">
        {comments.map((c) => (
          <li key={c.id} className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5">
            <span className="font-mono text-zinc-500">
              {c.filePath}:{c.lineNo}
            </span>{" "}
            {c.body}{" "}
            <span
              className={c.consumedAt !== null ? "text-zinc-500" : "font-medium text-amber-300"}
            >
              {c.consumedAt !== null ? `consumed ${c.consumedAt}` : "unconsumed"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function formatLogEvent(event: unknown): string {
  if (typeof event === "string") return event;
  if (typeof event !== "object" || event === null) return String(event);
  const e = event as Record<string, unknown>;
  if (typeof e.text === "string") return e.text;
  if (typeof e.message === "string") {
    const fc = typeof e.failureClass === "string" ? ` [${e.failureClass}]` : "";
    return `${e.message}${fc}`;
  }
  try {
    return JSON.stringify(event);
  } catch {
    return String(event);
  }
}

function LogTab({ detail }: { detail: CardDetail }): React.JSX.Element {
  const [stream, setStream] = useState<Array<{ key: string; text: string }>>([]);
  const counter = useRef(0);

  // Live log tap (WS /ws/cards/:id) — subscribe on open, unsubscribe on close.
  useEffect(() => {
    const unsubscribe = subscribeCard(detail.card.id, (event) => {
      if (event.type === "run_event") {
        counter.current += 1;
        const key = `ws-${counter.current}`;
        const text = formatLogEvent(event.event);
        setStream((prev) => [...prev.slice(-199), { key, text }]);
      } else if (event.type === "subscribed") {
        counter.current += 1;
        setStream((prev) => [
          ...prev,
          { key: `ws-${counter.current}`, text: `subscribed to ${event.topic}` },
        ]);
      } else if (event.type === "run_started") {
        counter.current += 1;
        setStream((prev) => [
          ...prev.slice(-199),
          { key: `ws-${counter.current}`, text: `run started (${event.agent})` },
        ]);
      } else if (event.type === "run_finished") {
        counter.current += 1;
        setStream((prev) => [
          ...prev.slice(-199),
          {
            key: `ws-${counter.current}`,
            text: `run finished: ${event.outcome} → ${event.status}`,
          },
        ]);
      } else if (event.type === "ws_gap") {
        // (#37) Reconnect gap indicator: events may have been missed
        // while the card tap was down.
        counter.current += 1;
        setStream((prev) => [
          ...prev.slice(-199),
          {
            key: `ws-${counter.current}`,
            text: `⚠ log stream disconnected — events may have been missed (reconnecting to ${event.topic})`,
          },
        ]);
      }
    });
    return unsubscribe;
  }, [detail.card.id]);

  return (
    <div className="space-y-4">
      <section>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Live log — attempt history streamed over WS /ws/cards/{detail.card.id}
        </h4>
        <div className="max-h-64 overflow-y-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
          {stream.length > 0 ? (
            stream.map((line) => (
              <p key={line.key} className="whitespace-pre-wrap break-all">
                {line.text}
              </p>
            ))
          ) : (
            <p className="text-zinc-500">no live events yet — start a run to stream.</p>
          )}
        </div>
      </section>
      <section>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Attempts ({detail.attempts.length})
        </h4>
        {detail.attempts.length > 0 ? (
          <ul className="space-y-1 text-xs text-zinc-300">
            {detail.attempts.map((a) => {
              const failureClass = str(a.failure_class ?? a.failureClass);
              return (
                <li
                  key={str(a.id, `attempt-${String(a.attempt_no ?? a.attemptNo ?? "?")}`)}
                  className="flex flex-wrap items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5"
                >
                  <span className="font-mono text-zinc-100">
                    #{String(a.attempt_no ?? a.attemptNo ?? "?")}
                  </span>
                  <span className="text-zinc-300">{str(a.agent, "?")}</span>
                  {failureClass.length > 0 ? (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        failureClass === "code"
                          ? "bg-red-900 text-red-200"
                          : "bg-amber-900 text-amber-200"
                      }`}
                    >
                      {failureClass}
                    </span>
                  ) : (
                    <span className="rounded bg-emerald-900 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200">
                      pass
                    </span>
                  )}
                  <span className="font-mono text-[10px] text-zinc-500">
                    {str(a.started_at ?? a.startedAt)} → {str(a.finished_at ?? a.finishedAt, "…")}
                  </span>
                  {typeof a.exit_code === "number" ? (
                    <span className="text-[10px] text-zinc-500">exit {String(a.exit_code)}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-zinc-500">no attempts recorded yet.</p>
        )}
      </section>
    </div>
  );
}

interface GateCheck {
  name: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  failureClass?: string;
  note?: string;
}

function GatesTab({ detail }: { detail: CardDetail }): React.JSX.Element {
  const gate = asRecord(detail.gate);
  const checks = (Array.isArray(gate.checks) ? gate.checks : []) as Array<Record<string, unknown>>;
  const passed = gate.passed === true;
  const failureClass = typeof gate.failureClass === "string" ? gate.failureClass : null;

  if (detail.gate === null || Object.keys(gate).length === 0) {
    return <p className="text-sm text-zinc-500">no gate run recorded yet — run the card first.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span
          className={`rounded px-1.5 py-0.5 font-semibold ${
            passed ? "bg-emerald-900 text-emerald-200" : "bg-red-900 text-red-200"
          }`}
        >
          {passed ? "passed" : "failed"}
        </span>
        {failureClass !== null ? (
          <span
            className={`rounded px-1.5 py-0.5 font-semibold ${
              failureClass === "code" ? "bg-red-900 text-red-200" : "bg-amber-900 text-amber-200"
            }`}
          >
            {failureClass}
          </span>
        ) : null}
        <span className="text-zinc-500">{checks.length} check(s)</span>
      </div>
      <ul className="space-y-1.5">
        {checks.map((raw) => {
          const c: GateCheck = {
            name: str(raw.name, "?"),
            ok: raw.ok === true,
            exitCode: num(raw.exitCode),
            stdout: str(raw.stdout),
            stderr: str(raw.stderr),
            failureClass: typeof raw.failureClass === "string" ? raw.failureClass : undefined,
            note: typeof raw.note === "string" ? raw.note : undefined,
          };
          const output = [c.stdout, c.stderr].filter((s) => s.length > 0).join("\n");
          return (
            <li
              key={c.name}
              className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-300"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                    c.ok ? "bg-emerald-900 text-emerald-200" : "bg-red-900 text-red-200"
                  }`}
                >
                  {c.ok ? "ok" : "fail"}
                </span>
                <span className="font-mono text-zinc-100">{c.name}</span>
                {c.exitCode !== null ? (
                  <span className="font-mono text-[10px] text-zinc-500">exit {c.exitCode}</span>
                ) : null}
                {c.failureClass !== undefined ? (
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      c.failureClass === "code"
                        ? "bg-red-900 text-red-200"
                        : "bg-amber-900 text-amber-200"
                    }`}
                  >
                    {c.failureClass}
                  </span>
                ) : null}
                {c.note !== undefined ? <span className="text-zinc-500">{c.note}</span> : null}
              </div>
              {output.length > 0 ? (
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950 p-2 font-mono text-[10px] text-zinc-400">
                  {trimmed(output)}
                </pre>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Drawer
// ---------------------------------------------------------------------------

export function CardDrawer({
  detail,
  busy,
  onClose,
  onChanged,
  onError,
}: CardDrawerProps): React.JSX.Element {
  const [tab, setTab] = useState<DrawerTab>("Evidence");
  const [overrideReason, setOverrideReason] = useState("");
  const [rejectNote, setRejectNote] = useState("");
  const [approveError, setApproveError] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const card = detail.card;

  const blockingObligations = detail.obligations.filter((o) =>
    OBLIGATION_BLOCKING.has(str(o.status, "pending")),
  );
  const obligationsSatisfied = blockingObligations.length === 0;
  const approveDisabled =
    busy ||
    localBusy ||
    card.status !== "in_review" ||
    (!obligationsSatisfied && overrideReason.trim().length === 0);

  async function handleRun(): Promise<void> {
    setLocalBusy(true);
    setApproveError("");
    try {
      await postRun(card.id);
      onChanged(`Run started for ${card.id} — watch the Log tab`);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleApprove(): Promise<void> {
    setLocalBusy(true);
    setApproveError("");
    try {
      const reason = overrideReason.trim();
      await postApprove(card.id, reason.length > 0 ? reason : undefined);
      onChanged(`Approved ${card.id} — promoted, exported, worktree removed`);
      onClose();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // The obligations 409 must surface visibly and prompt for the
      // override reason (D23) — keep the drawer open with the reason
      // input focused (aria-describedby wiring below).
      setApproveError(message);
      if (/obligations not satisfied/i.test(message)) {
        document.getElementById(`card-drawer-override-${card.id}`)?.focus();
      }
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleReject(): Promise<void> {
    const note = rejectNote.trim();
    if (note.length === 0) return;
    setLocalBusy(true);
    setApproveError("");
    try {
      await postReject(card.id, note);
      onChanged(`Rejected ${card.id} → ready`);
      onClose();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLocalBusy(false);
    }
  }

  return (
    <div
      className="flex h-full flex-col overflow-hidden"
      role="dialog"
      aria-label={`Card ${card.displayName}`}
    >
      <div className="flex items-start justify-between gap-2 border-b border-zinc-800 px-4 py-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-zinc-100" title={card.canonicalKey}>
            {card.displayName}
          </h3>
          <p className="truncate font-mono text-[11px] text-zinc-500">{card.canonicalKey}</p>
          <div className="mt-1 flex flex-wrap gap-1.5 text-[10px]">
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
              stage {card.stage}
            </span>
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">{card.status}</span>
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
              {card.reportDepth}
            </span>
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
              wave {card.wave}
            </span>
            {card.confidence !== null ? (
              <span className="rounded bg-emerald-900 px-1.5 py-0.5 text-emerald-200">
                confidence {card.confidence.toFixed(2)}
              </span>
            ) : null}
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
              attempts {card.attemptCount} · infra {card.infraRetryCount}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md border border-zinc-800 bg-zinc-900 p-1.5 text-zinc-300 hover:bg-zinc-800"
          aria-label="Close drawer"
        >
          <X className="size-4" />
        </button>
      </div>

      <div
        className="flex gap-1 border-b border-zinc-800 px-3 py-1.5"
        role="tablist"
        aria-label="Card drawer tabs"
      >
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={
              tab === t
                ? "rounded-md bg-zinc-100 px-2 py-1 text-[11px] font-semibold text-zinc-900"
                : "rounded-md px-2 py-1 text-[11px] font-medium text-zinc-300 hover:bg-zinc-900"
            }
          >
            {t}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {tab === "Evidence" ? <EvidenceTab detail={detail} /> : null}
        {tab === "Report/Proposals" ? <ReportTab detail={detail} /> : null}
        {tab === "Diff" ? (
          <DiffTab detail={detail} onChanged={onChanged} onError={onError} />
        ) : null}
        {tab === "Log" ? <LogTab detail={detail} /> : null}
        {tab === "Gates" ? <GatesTab detail={detail} /> : null}
      </div>

      <div className="border-t border-zinc-800 px-4 py-3">
        <section className="mb-2.5">
          <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            Obligation ledger
          </h4>
          <ObligationLedger obligations={detail.obligations} />
          {!obligationsSatisfied ? (
            <div className="mt-1.5">
              <label
                htmlFor={`card-drawer-override-${card.id}`}
                className="text-[11px] text-amber-300"
              >
                Override reason required to approve (D23 — recorded on each blocking obligation)
              </label>
              <input
                id={`card-drawer-override-${card.id}`}
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                disabled={busy || localBusy}
                placeholder="why is it safe to override?"
                className="mt-1 h-8 w-full rounded-md border border-amber-900 bg-zinc-900 px-2 text-sm text-zinc-100 outline-none focus:border-amber-600"
                aria-describedby={
                  approveError.length > 0 ? `card-drawer-approve-error-${card.id}` : undefined
                }
              />
            </div>
          ) : null}
        </section>

        {approveError.length > 0 ? (
          <div
            id={`card-drawer-approve-error-${card.id}`}
            className="mb-2 rounded border border-red-800 bg-red-950/60 px-2 py-1.5 text-xs text-red-200"
            role="alert"
          >
            {approveError}
            {/obligations not satisfied/i.test(approveError) ? (
              <span className="block text-red-300">
                Enter an override reason above and approve again — the reason is recorded (D23).
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || localBusy}
            onClick={() => void handleRun()}
          >
            <Play /> Run
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={approveDisabled}
            onClick={() => void handleApprove()}
            title={
              card.status !== "in_review"
                ? "only in_review cards can be approved"
                : !obligationsSatisfied && overrideReason.trim().length === 0
                  ? "obligations not satisfied — enter an override reason (D23)"
                  : undefined
            }
          >
            <ShieldCheck /> Approve &amp; Merge
          </Button>
          <span className="text-[10px] text-zinc-500">a approve · x reject · r run</span>
        </div>

        <div className="mt-2">
          <label htmlFor={`card-drawer-reject-${card.id}`} className="text-[11px] text-zinc-400">
            Reject note (required — returns the card to ready)
          </label>
          <div className="mt-1 flex items-center gap-2">
            <textarea
              id={`card-drawer-reject-${card.id}`}
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
              rows={2}
              placeholder="what must change on the next run?"
              className="flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-zinc-600"
            />
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={
                busy || localBusy || rejectNote.trim().length === 0 || card.status !== "in_review"
              }
              onClick={() => void handleReject()}
            >
              Reject
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
