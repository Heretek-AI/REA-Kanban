import { useDraggable } from "@dnd-kit/core";
import { memo } from "react";
import type { BoardCard } from "@/api";
import { cn } from "@/lib/utils";

interface CardProps {
  card: BoardCard;
  selected: boolean;
  onSelect: (card: BoardCard) => void;
}

export const BoardCardEl = memo(function BoardCardEl({
  card,
  selected,
  onSelect,
}: CardProps): React.JSX.Element {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.id,
    data: card,
  });
  const style = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : undefined;

  return (
    <button
      type="button"
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={() => onSelect(card)}
      style={style}
      className={cn(
        "block w-full cursor-grab rounded-lg border border-zinc-800 bg-zinc-900 p-2.5 text-left shadow-sm transition hover:border-zinc-700 active:cursor-grabbing",
        selected && "ring-2 ring-zinc-100",
        isDragging && "opacity-60",
      )}
      aria-label={`${card.displayName} stage ${card.stage} (${card.status})`}
    >
      <div className="flex items-start justify-between gap-2">
        <span
          className="min-w-0 flex-1 truncate font-medium text-zinc-100"
          title={card.canonicalKey}
        >
          {card.displayName}
        </span>
        <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-200">
          S{card.stage}
        </span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">wave {card.wave}</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 font-semibold",
            card.reportDepth === "deep"
              ? "bg-amber-900 text-amber-200"
              : "bg-zinc-800 text-zinc-300",
          )}
        >
          {card.reportDepth}
        </span>
        {card.confidence !== null ? (
          <span className="rounded bg-emerald-900 px-1.5 py-0.5 text-emerald-200">
            {card.confidence.toFixed(2)}
          </span>
        ) : null}
        {card.isCycle ? (
          <span className="rounded bg-purple-900 px-1.5 py-0.5 text-purple-200">SCC</span>
        ) : null}
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <span
          className="flex items-center gap-0.5"
          role="img"
          aria-label={`${card.attemptCount} attempts`}
        >
          {Array.from({ length: Math.min(card.attemptCount, 6) }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: attempt dots are positional decoration (no identity)
            <span key={`dot-${i}`} className="size-1.5 rounded-full bg-zinc-400" />
          ))}
          {card.attemptCount === 0 ? <span className="text-zinc-500">no attempts</span> : null}
        </span>
        <span className="truncate font-mono text-[10px] text-zinc-500">
          {card.instances.map((i) => i.address).join(" · ")}
        </span>
      </div>
    </button>
  );
});
