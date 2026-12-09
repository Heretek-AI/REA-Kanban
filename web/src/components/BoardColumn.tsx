import { useDroppable } from "@dnd-kit/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";
import type { BoardCard, CardStatus } from "@/api";
import { cn } from "@/lib/utils";
import { BoardCardEl } from "./BoardCardEl";

interface ColumnProps {
  status: CardStatus;
  label: string;
  cards: BoardCard[];
  selectedId: string | null;
  onSelect: (card: BoardCard) => void;
}

const ESTIMATED_HEIGHT = 92;

export function Column({
  status,
  label,
  cards,
  selectedId,
  onSelect,
}: ColumnProps): React.JSX.Element {
  const { setNodeRef, isOver } = useDroppable({ id: status, data: { status } });
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: cards.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_HEIGHT,
    overscan: 8,
  });

  return (
    <section
      ref={setNodeRef}
      className={cn(
        "flex min-w-64 flex-1 flex-col rounded-xl border border-zinc-800 bg-zinc-950/60",
        isOver && "border-zinc-500 bg-zinc-900",
      )}
      aria-label={label}
    >
      <header className="flex items-center justify-between px-3 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-300">{label}</h2>
        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
          {cards.length}
        </span>
      </header>
      <div ref={scrollRef} className="h-[calc(100vh-240px)] min-h-64 overflow-y-auto px-2 pb-2">
        {cards.length === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-zinc-600">empty</p>
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const card = cards[vi.index];
              if (card === undefined) return null;
              return (
                <div
                  key={card.id}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                  className="pb-2"
                >
                  <BoardCardEl card={card} selected={card.id === selectedId} onSelect={onSelect} />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
