import { useMemo, useState } from "react";
import type { BoardCard, GraphPayload } from "@/api";

interface GraphPaneProps {
  graph: GraphPayload;
  cardsByLogical: Map<string, BoardCard[]>;
  onOpenCard: (card: BoardCard) => void;
}

const NODE_W = 150;
const NODE_H = 34;
const GAP_X = 6;
const GAP_Y = 10;

export function GraphPane({
  graph,
  cardsByLogical,
  onOpenCard,
}: GraphPaneProps): React.JSX.Element {
  const [scope, setScope] = useState("");
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const layout = useMemo(() => {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const visible = graph.nodes.filter(
      (n) => scope.length === 0 || n.label.toLowerCase().includes(scope.toLowerCase()),
    );
    const visibleIds = new Set(visible.map((n) => n.id));
    const edges = graph.edges.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to));

    const byWave = new Map<number, typeof visible>();
    let maxWave = 0;
    for (const n of visible) {
      const list = byWave.get(n.wave) ?? [];
      list.push(n);
      byWave.set(n.wave, list);
      maxWave = Math.max(maxWave, n.wave);
    }
    const waves = [...byWave.keys()].sort((a, b) => a - b);
    const height = (maxWave + 1) * (NODE_H + GAP_Y) + 8;
    const pos = new Map<string, { x: number; y: number }>();
    for (const w of waves) {
      // Callees bottom (D21): wave 0 = leaves at the bottom.
      const y = height - 8 - (w + 1) * NODE_H - w * GAP_Y;
      const row = [...(byWave.get(w) ?? [])].sort((a, b) => a.label.localeCompare(b.label));
      row.forEach((n, i) => {
        pos.set(n.id, { x: 8 + i * (NODE_W + GAP_X), y });
      });
    }
    const maxRow = Math.max(1, ...waves.map((w) => byWave.get(w)?.length ?? 0));
    const width = 16 + maxRow * (NODE_W + GAP_X);
    void nodeById;
    return { visible, edges, pos, width, height };
  }, [graph, scope]);

  function openLogical(logicalId: string): void {
    const cards = cardsByLogical.get(logicalId) ?? [];
    const s1 = cards.find((c) => c.stage === 1) ?? cards[0];
    if (s1 !== undefined) onOpenCard(s1);
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 px-3 py-2">
        <input
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          placeholder="Scope filter…"
          className="h-8 w-56 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm text-zinc-100 outline-none focus:border-zinc-600"
        />
        <button
          type="button"
          className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
          onClick={() => setScale((s) => Math.max(0.2, s - 0.1))}
        >
          −
        </button>
        <span className="text-xs text-zinc-400">{Math.round(scale * 100)}%</span>
        <button
          type="button"
          className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
          onClick={() => setScale((s) => Math.min(3, s + 0.1))}
        >
          +
        </button>
        <button
          type="button"
          className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
          onClick={() => {
            setScale(1);
            setOffset({ x: 0, y: 0 });
          }}
        >
          Reset view
        </button>
        <span className="text-xs text-zinc-500">
          {layout.visible.length} nodes · {layout.edges.length} edges
          {graph.truncated ? ` · truncated at ${graph.nodes.length}/${graph.totalLogicals}` : ""}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <svg
          width={layout.width * scale}
          height={layout.height * scale}
          role="img"
          aria-label="Call graph"
          onWheel={(e) => {
            if (e.ctrlKey) {
              e.preventDefault();
              setScale((s) => Math.min(3, Math.max(0.2, s + (e.deltaY < 0 ? 0.1 : -0.1))));
            }
          }}
          onMouseDown={(e) => {
            const startX = e.clientX - offset.x;
            const startY = e.clientY - offset.y;
            const move = (ev: MouseEvent): void => {
              setOffset({ x: ev.clientX - startX, y: ev.clientY - startY });
            };
            const up = (): void => {
              window.removeEventListener("mousemove", move);
              window.removeEventListener("mouseup", up);
            };
            window.addEventListener("mousemove", move);
            window.addEventListener("mouseup", up);
          }}
        >
          <g transform={`translate(${offset.x} ${offset.y}) scale(${scale})`}>
            {layout.edges.map((e) => {
              const a = layout.pos.get(e.from);
              const b = layout.pos.get(e.to);
              if (a === undefined || b === undefined) return null;
              return (
                <line
                  key={`${e.from}-${e.to}`}
                  x1={a.x + NODE_W / 2}
                  y1={a.y + NODE_H}
                  x2={b.x + NODE_W / 2}
                  y2={b.y}
                  stroke="#3f3f46"
                  strokeWidth={1}
                />
              );
            })}
            {layout.visible.map((n) => {
              const p = layout.pos.get(n.id);
              if (p === undefined) return null;
              return (
                // biome-ignore lint/a11y/useSemanticElements: SVG <g> node — role=button + tabIndex + Enter/Space is the keyboard-operable pattern (#38); no HTML element preserves the positioned SVG layout.
                <g
                  key={n.id}
                  transform={`translate(${p.x} ${p.y})`}
                  className="cursor-pointer"
                  role="button"
                  tabIndex={0}
                  aria-label={`Open card for ${n.label} (${n.canonicalKey})`}
                  onClick={() => openLogical(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openLogical(n.id);
                    }
                  }}
                >
                  <rect
                    width={NODE_W}
                    height={NODE_H}
                    rx={6}
                    fill={n.isCycle ? "#3b0764" : "#18181b"}
                    stroke={n.isCycle ? "#a855f7" : "#27272a"}
                  />
                  <text
                    x={NODE_W / 2}
                    y={NODE_H / 2 + 4}
                    textAnchor="middle"
                    fill="#e4e4e7"
                    fontSize={11}
                    className="font-mono"
                  >
                    {n.label.length > 24 ? `${n.label.slice(0, 23)}…` : n.label}
                  </text>
                  {n.isCycle ? (
                    <text x={NODE_W - 5} y={12} textAnchor="end" fill="#d8b4fe" fontSize={9}>
                      SCC
                    </text>
                  ) : null}
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <p className="px-3 py-1 text-[11px] text-zinc-500">
        Wave-layered DAG: callees at the bottom, SCC members highlighted. Drag to pan, Ctrl-scroll
        to zoom, click a node to open its card.
      </p>
    </div>
  );
}
