import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BoardCard,
  type BoardPayload,
  CARD_STATUSES,
  type CardDetail,
  type CardStatus,
  fetchBoard,
  fetchCardDetail,
  fetchGraph,
  fetchProjects,
  type GraphPayload,
  type ProjectSummary,
  postApprove,
  postReject,
  postRun,
  STATUS_LABELS,
  subscribeBoard,
} from "./api";
import { BoardCardEl } from "./components/BoardCardEl";
import { Column } from "./components/BoardColumn";
import { CardDrawer } from "./components/CardDrawer";
import { GraphPane } from "./components/GraphPane";
import { cn } from "./lib/utils";

interface Filters {
  query: string;
  stage: string;
  platform: string;
  wave: string;
  minConfidence: string;
  sccOnly: boolean;
}

const EMPTY_FILTERS: Filters = {
  query: "",
  stage: "",
  platform: "",
  wave: "",
  minConfidence: "",
  sccOnly: false,
};

function cardMatches(card: BoardCard, f: Filters): boolean {
  if (f.query.length > 0) {
    const q = f.query.toLowerCase();
    if (
      !card.displayName.toLowerCase().includes(q) &&
      !card.canonicalKey.toLowerCase().includes(q) &&
      !card.id.toLowerCase().includes(q)
    ) {
      return false;
    }
  }
  if (f.stage.length > 0 && String(card.stage) !== f.stage) return false;
  if (f.platform.length > 0 && !card.instances.some((i) => i.platform === f.platform)) return false;
  if (f.wave.length > 0 && String(card.wave) !== f.wave) return false;
  if (f.minConfidence.length > 0) {
    const min = Number(f.minConfidence);
    if (!Number.isNaN(min) && (card.confidence === null || card.confidence < min)) return false;
  }
  if (f.sccOnly && !card.isCycle) return false;
  return true;
}

export function App(): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState<string>("");
  const [board, setBoard] = useState<BoardPayload | null>(null);
  const [graph, setGraph] = useState<GraphPayload | null>(null);
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [view, setView] = useState<"board" | "graph">("board");
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [activeCard, setActiveCard] = useState<BoardCard | null>(null);
  const [flatIndex, setFlatIndex] = useState(0);
  // (#25) Stable selected-card identity: keyboard shortcuts act on
  // this id — never on a flat index that filters/board churn can
  // silently re-point at a different card.
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  // (#26/#31/#42) Monotonic request tokens: a stale async result
  // (slow earlier project load / detail fetch / StrictMode double
  // init) is ignored instead of overwriting newer state.
  const boardLoadToken = useRef(0);
  const detailToken = useRef(0);
  const initToken = useRef(0);
  const loadingProjectId = useRef<string>("");
  const filterRef = useRef<HTMLInputElement>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const loadBoard = useCallback(
    async (pid: string) => {
      if (pid.length === 0) return;
      const token = ++boardLoadToken.current;
      try {
        const payload = await fetchBoard(pid);
        if (token !== boardLoadToken.current) return; // stale load
        setBoard(payload);
        // (#25) Clear the selection when the selected card has left
        // the project board entirely.
        if (selectedCardId !== null) {
          const exists = CARD_STATUSES.some((s) =>
            (payload.columns[s] ?? []).some((c) => c.id === selectedCardId),
          );
          if (!exists) {
            setSelectedCardId(null);
            setDetail(null);
            setActiveCard(null);
          }
        }
      } catch (cause) {
        if (token !== boardLoadToken.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [selectedCardId],
  );

  const loadGraph = useCallback(async (pid: string) => {
    if (pid.length === 0) return;
    const token = ++boardLoadToken.current;
    try {
      const payload = await fetchGraph(pid, 2000);
      if (token !== boardLoadToken.current) return; // stale load
      setGraph(payload);
    } catch (cause) {
      if (token !== boardLoadToken.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    const token = ++initToken.current;
    void (async () => {
      try {
        const list = await fetchProjects();
        if (token !== initToken.current) return; // StrictMode stale init (#42)
        setProjects(list);
        if (list.length > 0 && list[0] !== undefined) {
          setProjectId(list[0].id);
          loadingProjectId.current = list[0].id;
          await loadBoard(list[0].id);
          await loadGraph(list[0].id);
        }
      } catch (cause) {
        if (token !== initToken.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
  }, [loadBoard, loadGraph]);

  // WS push in place (D19): card_transition / run events update state
  // without refetch; run_finished triggers a board reload.
  // (#33) The subscription is keyed on the PROJECT only — the drawer
  // match happens inside the handler against live state, so closing
  // the drawer never tears down (and gaps) the board subscription.
  useEffect(() => {
    if (projectId.length === 0) return undefined;
    return subscribeBoard(
      projectId,
      (event) => {
        if (event.type === "card_transition") {
          setBoard((prev) => {
            if (prev === null) return prev;
            let moved: BoardCard | undefined;
            const columns: Record<string, BoardCard[]> = {};
            for (const status of CARD_STATUSES) {
              const list = (prev.columns[status] ?? []).filter((c) => {
                if (c.id === event.cardId) {
                  moved = { ...c, status: event.to as CardStatus };
                  return false;
                }
                return true;
              });
              columns[status] = list;
            }
            if (moved !== undefined) {
              const target = columns[event.to] ?? [];
              columns[event.to] = [moved, ...target];
            }
            const inProgress = (columns.in_progress ?? []).length;
            return { ...prev, columns, inProgress };
          });
          setDetail((d) =>
            d === null || d.card.id !== event.cardId
              ? d
              : { ...d, card: { ...d.card, status: event.to as CardStatus } },
          );
        }
        if (event.type === "board_invalidate") {
          // (#27) Approval unlocked/staled dependents the registry
          // only counted — refetch the whole board (simple + correct).
          void loadBoard(projectId);
        }
        if (event.type === "run_finished") {
          void loadBoard(projectId);
          // (#40) Refresh the open drawer detail when ITS card
          // finished a run (token-guarded against close/switch).
          setDetail((d) => {
            if (d !== null && d.card.id === event.cardId) {
              const token = ++detailToken.current;
              void fetchCardDetail(event.cardId)
                .then((fresh) => {
                  if (token === detailToken.current) setDetail(fresh);
                })
                .catch(() => undefined);
            }
            return d;
          });
        }
      },
      () => {
        // (#37) Resubscribe after a WS reconnect: refresh the board
        // to close any gap accumulated while the socket was down.
        void loadBoard(projectId);
      },
    );
  }, [projectId, loadBoard]);

  const filteredColumns = useMemo(() => {
    if (board === null) return null;
    const out: Record<string, BoardCard[]> = {};
    for (const status of CARD_STATUSES) {
      out[status] = (board.columns[status] ?? []).filter((c) => cardMatches(c, filters));
    }
    return out;
  }, [board, filters]);

  const flatCards = useMemo(() => {
    if (filteredColumns === null) return [];
    return CARD_STATUSES.flatMap((s) => filteredColumns[s] ?? []);
  }, [filteredColumns]);

  const platforms = useMemo(() => {
    if (board === null) return [];
    const set = new Set<string>();
    for (const status of CARD_STATUSES) {
      for (const c of board.columns[status] ?? []) {
        for (const i of c.instances) set.add(i.platform);
      }
    }
    return [...set].sort();
  }, [board]);

  const cardsByLogical = useMemo(() => {
    const map = new Map<string, BoardCard[]>();
    if (board === null) return map;
    for (const status of CARD_STATUSES) {
      for (const c of board.columns[status] ?? []) {
        const list = map.get(c.logicalFunctionId) ?? [];
        list.push(c);
        map.set(c.logicalFunctionId, list);
      }
    }
    return map;
  }, [board]);

  // (#26/#31/#34) Detail fetch lives in the event handler with a
  // selection token — never inside a setState updater (StrictMode
  // double-invokes updaters and would double-fetch). A fetch that
  // resolves after close/switch is dropped.
  const openCard = useCallback(async (card: BoardCard) => {
    setActiveCard(card);
    setSelectedCardId(card.id);
    const token = ++detailToken.current;
    try {
      const fresh = await fetchCardDetail(card.id);
      if (token !== detailToken.current) return;
      setDetail(fresh);
    } catch (cause) {
      if (token !== detailToken.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  const closeDetail = useCallback(() => {
    detailToken.current++;
    setDetail(null);
    setActiveCard(null);
    setSelectedCardId(null);
  }, []);

  const doRun = useCallback(
    async (cardId: string) => {
      setBusy(true);
      setError("");
      try {
        await postRun(cardId);
        setNotice(`Run started for ${cardId} — watch the log tap /ws/cards/${cardId}`);
        void loadBoard(projectId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [loadBoard, projectId],
  );

  const doApprove = useCallback(
    async (cardId: string) => {
      setBusy(true);
      setError("");
      try {
        await postApprove(cardId);
        setNotice(`Approved ${cardId}`);
        setDetail(null);
        setActiveCard(null);
        void loadBoard(projectId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [loadBoard, projectId],
  );

  const doReject = useCallback(
    async (cardId: string, note: string) => {
      setBusy(true);
      setError("");
      try {
        await postReject(cardId, note);
        setNotice(`Rejected ${cardId} → ready`);
        void loadBoard(projectId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [loadBoard, projectId],
  );

  function onDragStart(event: DragStartEvent): void {
    const card = event.active.data.current as BoardCard | undefined;
    setActiveCard(card ?? null);
  }

  function onDragEnd(event: DragEndEvent): void {
    const cardId = String(event.active.id);
    const over = event.over;
    setActiveCard(null);
    if (over === null) return;
    const target = String(over.id) as CardStatus;
    const sourceCard =
      board === null
        ? undefined
        : CARD_STATUSES.flatMap((s) => board.columns[s] ?? []).find((c) => c.id === cardId);
    if (sourceCard === undefined) return;
    // Real actions only (D19): drag maps to the legal API transition.
    if (sourceCard.status === "ready" && target === "in_progress") {
      void doRun(cardId);
    } else if (sourceCard.status === "in_review" && target === "approved") {
      void doApprove(cardId);
    } else if (sourceCard.status === "in_review" && target === "ready") {
      // (#32) Trim parity with the keyboard path: a whitespace-only
      // note cancels (never posts an empty-ish reject).
      const note = prompt("Reject note (required):");
      if (note !== null && note.trim().length > 0) void doReject(cardId, note.trim());
      else setNotice("Reject cancelled — a non-empty note is required.");
    } else {
      setNotice(
        `Drag ${sourceCard.status} → ${target} is not a legal card transition; use Run/Approve/Reject (illegal moves are rejected by the state machine).`,
      );
    }
  }

  // Keyboard shortcuts (D21): j/k nav, r run, a approve, x reject, / filter.
  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      const target = e.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing) return;
      if (e.key === "/") {
        e.preventDefault();
        filterRef.current?.focus();
        return;
      }
      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        // (#25/#34) Compute the next card OUTSIDE the updater; the
        // fetch happens in the handler (openCard), not inside
        // setState (StrictMode-safe), and selection is by stable id.
        const currentIdx =
          selectedCardId === null ? -1 : flatCards.findIndex((c) => c.id === selectedCardId);
        const next =
          e.key === "j"
            ? Math.min(flatCards.length - 1, currentIdx + 1)
            : Math.max(0, currentIdx - 1);
        const card = flatCards[next];
        if (card !== undefined) {
          setFlatIndex(next);
          void openCard(card);
        }
        return;
      }
      // (#25) Shortcuts act on the stable selected id — resolve the
      // live card from the current board, never a flat index.
      const current =
        selectedCardId === null
          ? (flatCards[flatIndex] ?? detail?.card)
          : (flatCards.find((c) => c.id === selectedCardId) ?? detail?.card);
      if (current === undefined) return;
      if (e.key === "r") {
        e.preventDefault();
        void doRun(current.id);
      } else if (e.key === "a") {
        e.preventDefault();
        void doApprove(current.id);
      } else if (e.key === "x") {
        e.preventDefault();
        const note = prompt("Reject note (required):");
        if (note !== null && note.trim().length > 0) void doReject(current.id, note.trim());
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flatCards, flatIndex, selectedCardId, detail?.card, openCard, doRun, doApprove, doReject]);

  return (
    <div className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-4 py-2.5">
        <h1 className="text-sm font-semibold tracking-tight">REA-Kanban</h1>
        <select
          value={projectId}
          onChange={(e) => {
            // (#26) Hide actions for the old project while the new
            // one loads: clear the board/selection first.
            loadingProjectId.current = e.target.value;
            setProjectId(e.target.value);
            setBoard(null);
            setGraph(null);
            closeDetail();
            void loadBoard(e.target.value);
            void loadGraph(e.target.value);
          }}
          className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm"
          aria-label="Project"
        >
          {projects.length === 0 ? (
            <option value="">no projects — import one via CLI or POST /api/projects/import</option>
          ) : null}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.target_language})
            </option>
          ))}
        </select>
        <div className="flex rounded-md border border-zinc-800" role="tablist" aria-label="View">
          {(["board", "graph"] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={cn(
                "px-3 py-1.5 text-xs font-medium capitalize",
                view === v ? "bg-zinc-100 text-zinc-900" : "text-zinc-300 hover:bg-zinc-900",
              )}
            >
              {v}
            </button>
          ))}
        </div>
        {board !== null ? (
          <span className="rounded bg-zinc-800 px-2 py-1 text-xs text-zinc-200">
            concurrency {board.inProgress}/{board.maxConcurrency} in progress
          </span>
        ) : null}
        <span className="ml-auto hidden text-[11px] text-zinc-500 lg:block">
          j/k navigate · r run · a approve · x reject · / filter
        </span>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-4 py-2">
        <input
          ref={filterRef}
          value={filters.query}
          onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
          placeholder="Filter by name / key…"
          className="h-8 w-64 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm outline-none focus:border-zinc-600"
          aria-label="Text filter"
        />
        <select
          value={filters.stage}
          onChange={(e) => setFilters((f) => ({ ...f, stage: e.target.value }))}
          className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm"
          aria-label="Stage filter"
        >
          <option value="">all stages</option>
          <option value="1">stage 1</option>
          <option value="2">stage 2</option>
        </select>
        <select
          value={filters.platform}
          onChange={(e) => setFilters((f) => ({ ...f, platform: e.target.value }))}
          className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm"
          aria-label="Platform filter"
        >
          <option value="">all platforms</option>
          {platforms.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <input
          value={filters.wave}
          onChange={(e) => setFilters((f) => ({ ...f, wave: e.target.value }))}
          placeholder="wave"
          className="h-8 w-20 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm outline-none focus:border-zinc-600"
          aria-label="Wave filter"
        />
        <input
          value={filters.minConfidence}
          onChange={(e) => setFilters((f) => ({ ...f, minConfidence: e.target.value }))}
          placeholder="min conf"
          className="h-8 w-24 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-sm outline-none focus:border-zinc-600"
          aria-label="Minimum confidence filter"
        />
        <label className="flex items-center gap-1.5 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={filters.sccOnly}
            onChange={(e) => setFilters((f) => ({ ...f, sccOnly: e.target.checked }))}
            className="size-3.5 accent-zinc-100"
          />
          SCC only
        </label>
        <button
          type="button"
          onClick={() => setFilters(EMPTY_FILTERS)}
          className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
        >
          Clear filters
        </button>
      </div>

      {error.length > 0 ? (
        <div
          className="border-b border-red-900 bg-red-950/60 px-4 py-2 text-sm text-red-200"
          role="alert"
        >
          {error}
          <button type="button" className="ml-3 underline" onClick={() => setError("")}>
            dismiss
          </button>
        </div>
      ) : null}
      {notice.length > 0 ? (
        <div
          className="border-b border-zinc-800 bg-zinc-900 px-4 py-1.5 text-xs text-zinc-300"
          role="status"
        >
          {notice}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1">
          {view === "board" ? (
            <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd}>
              <div className="flex h-full gap-3 overflow-x-auto p-3">
                {CARD_STATUSES.map((status) => (
                  <Column
                    key={status}
                    status={status}
                    label={STATUS_LABELS[status]}
                    cards={filteredColumns?.[status] ?? []}
                    selectedId={activeCard?.id ?? detail?.card.id ?? null}
                    onSelect={(c) => void openCard(c)}
                  />
                ))}
              </div>
              <DragOverlay>
                {activeCard !== null ? (
                  <div className="w-64">
                    <BoardCardEl card={activeCard} selected={false} onSelect={() => undefined} />
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          ) : graph !== null ? (
            <GraphPane
              graph={graph}
              cardsByLogical={cardsByLogical}
              onOpenCard={(c) => void openCard(c)}
            />
          ) : (
            <p className="p-4 text-sm text-zinc-500">Loading call graph…</p>
          )}
        </main>

        {detail !== null ? (
          <aside className="w-[480px] shrink-0 border-l border-zinc-800 bg-zinc-950">
            <CardDrawer
              // (#28) Keyed by card id: card-scoped drawer state
              // (override reason, reject note, active tab) resets
              // when a different card is opened.
              key={detail.card.id}
              detail={detail}
              busy={busy}
              onClose={closeDetail}
              onChanged={(message) => {
                setNotice(message);
                void loadBoard(projectId);
                const token = ++detailToken.current;
                void (async () => {
                  try {
                    const fresh = await fetchCardDetail(detail.card.id);
                    if (token !== detailToken.current) return;
                    setDetail(fresh);
                  } catch {
                    // card may have been approved/removed — keep stale detail harmless
                  }
                })();
              }}
              onError={(message) => setError(message)}
            />
          </aside>
        ) : null}
      </div>
    </div>
  );
}
