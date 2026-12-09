import { Play, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import type { CardDetail } from "@/api";
import { Button } from "@/components/ui/button";
import { CodePane } from "./CodePane";

interface CardDetailPaneProps {
  detail: CardDetail;
  busy: boolean;
  onClose: () => void;
  onRun: (cardId: string) => void;
  onApprove: (cardId: string) => void;
  onReject: (cardId: string, note: string) => void;
}

/**
 * M8 static card detail (click): per-instance disassembly /
 * decompiled C / strings + REAL Run/Approve/Reject actions.
 * The full M9 drawer (tabs, inline diff comments, obligation
 * ledger) builds on this surface.
 */
export function CardDetailPane({
  detail,
  busy,
  onClose,
  onRun,
  onApprove,
  onReject,
}: CardDetailPaneProps): React.JSX.Element {
  const [activeInstance, setActiveInstance] = useState(0);
  const [rejectNote, setRejectNote] = useState("");
  const card = detail.card;
  const instance = detail.instances[activeInstance];

  return (
    <div className="flex h-full flex-col overflow-hidden">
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
          aria-label="Close detail"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {detail.instances.length > 0 ? (
          <>
            <div
              className="mb-3 flex flex-wrap gap-1.5"
              role="tablist"
              aria-label="Binary instances"
            >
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
          </>
        ) : (
          <p className="text-sm text-zinc-500">No instances for this logical yet.</p>
        )}

        {detail.diff.length > 0 ? (
          <section className="mt-4">
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Worktree diff
            </h4>
            <CodePane value={detail.diff} language="plain" height={180} />
          </section>
        ) : null}

        {detail.proposals.length > 0 ? (
          <section className="mt-4">
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">
              Proposals
            </h4>
            <ul className="space-y-1 text-xs text-zinc-300">
              {detail.proposals.map((p) => (
                <li
                  key={String(p.id ?? p.proposed_name ?? p.proposedName ?? "proposal")}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1.5"
                >
                  <span className="font-mono">
                    {String(p.proposed_name ?? p.proposedName ?? "?")}
                  </span>
                  {" · "}
                  {String(p.status ?? "?")}
                  {typeof p.confidence === "number" ? ` · conf ${p.confidence.toFixed(2)}` : ""}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <div className="border-t border-zinc-800 px-4 py-3">
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => onRun(card.id)}>
            <Play /> Run
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => onApprove(card.id)}>
            <ShieldCheck /> Approve
          </Button>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <input
            value={rejectNote}
            onChange={(e) => setRejectNote(e.target.value)}
            placeholder="Reject note (required)…"
            className="h-8 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm text-zinc-100 outline-none focus:border-zinc-600"
          />
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy || rejectNote.trim().length === 0}
            onClick={() => onReject(card.id, rejectNote.trim())}
          >
            Reject
          </Button>
        </div>
      </div>
    </div>
  );
}
