/**
 * Typed API client for the M8/M9 board server (REST + WS push).
 * Mirrors `src/server/routes.ts` response shapes exactly.
 */

export const CARD_STATUSES = [
  "blocked",
  "ready",
  "in_progress",
  "gate_failed",
  "in_review",
  "approved",
  "stale",
  "parked",
] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

export const STATUS_LABELS: Record<CardStatus, string> = {
  blocked: "Blocked",
  ready: "Ready",
  in_progress: "In Progress",
  gate_failed: "Gate Failed",
  in_review: "In Review",
  approved: "Approved",
  stale: "Stale",
  parked: "Parked",
};

export interface ProjectSummary {
  id: string;
  name: string;
  target_language: string;
  counts: {
    cards: Record<string, number>;
    logicals: number;
    symbols: number;
  };
}

export interface BoardInstance {
  platform: string;
  address: string;
  goSymbol: string | null;
}

export interface BoardCard {
  id: string;
  logicalFunctionId: string;
  canonicalKey: string;
  displayName: string;
  stage: number;
  status: CardStatus;
  reportDepth: string;
  wave: number;
  sccId: number;
  isCycle: boolean;
  attemptCount: number;
  infraRetryCount: number;
  confidence: number | null;
  instances: BoardInstance[];
}

export interface BoardPayload {
  projectId: string;
  columns: Record<string, BoardCard[]>;
  inProgress: number;
  maxConcurrency: number;
}

export interface GraphNode {
  id: string;
  logicalId: string;
  label: string;
  canonicalKey: string;
  origin: string;
  sccId: number;
  wave: number;
  isCycle: boolean;
  s1Status: string | null;
  s2Status: string | null;
}

export interface GraphPayload {
  projectId: string;
  nodes: GraphNode[];
  edges: Array<{ from: string; to: string }>;
  sccGroups: Array<{ sccId: number; members: string[]; isCycle: boolean }>;
  truncated: boolean;
  totalLogicals: number;
}

export interface CardDiff {
  cardId: string;
  diff: string;
  proposals: Array<Record<string, unknown>>;
  gate: unknown;
  attempts: Array<Record<string, unknown>>;
  obligations: Array<Record<string, unknown>>;
}

export interface InstanceDetail {
  platform: string;
  address: string;
  ghidraName: string;
  goSymbol: string | null;
  decompiledC: string;
  disassembly: string;
  strings: string[];
}

export interface CardDiffComment {
  id: string;
  filePath: string;
  lineNo: number;
  body: string;
  createdAt: string;
  /** ISO timestamp once the assembler consumed it into a bundle; null while pending. */
  consumedAt: string | null;
}

export interface CardDetail {
  card: BoardCard;
  instances: InstanceDetail[];
  diff: string;
  /** Branch-vs-merge-base committed content (PR1 #11). */
  committedDiff?: string;
  /** Worktree-vs-HEAD uncommitted edits (PR1 #11). */
  uncommittedDiff?: string;
  proposals: Array<Record<string, unknown>>;
  gate: unknown;
  attempts: Array<Record<string, unknown>>;
  obligations: Array<Record<string, unknown>>;
  /** Inline diff comments for this card (M9 drawer; appended to detail by routes). */
  comments: CardDiffComment[];
}

export type BoardEvent =
  | {
      type: "card_transition";
      cardId: string;
      projectId: string;
      from: string;
      to: string;
      at: string;
    }
  | { type: "run_started"; cardId: string; projectId: string; agent: string; at: string }
  | {
      type: "run_finished";
      cardId: string;
      projectId: string;
      outcome: string;
      status: string;
      at: string;
    }
  | {
      type: "run_event";
      cardId: string;
      projectId: string;
      attemptNo: number;
      event: unknown;
    }
  | {
      type: "board_invalidate";
      projectId: string;
      reason: string;
      cardId?: string;
      at: string;
    }
  | { type: "ws_gap"; topic: string; at: string }
  | { type: "subscribed"; topic: string; at: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function asJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: unknown = null;
  let parseFailed = false;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parseFailed = true;
  }
  if (!res.ok) {
    const msg =
      !parseFailed && isRecord(parsed) && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}: ${text.slice(0, 300)}`;
    throw new Error(msg);
  }
  // (#36) A 200 with a non-JSON (e.g. HTML SPA) body is a protocol
  // error, never a silent `null` typed as T.
  if (parseFailed) {
    throw new Error(`invalid JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return parsed as T;
}

/** Shape-validate array read responses (projects/board/graph/detail). */
function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what}: expected JSON array`);
  return value;
}

function expectRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what}: expected JSON object`);
  return value;
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  const value: unknown = await asJson<unknown>(await fetch("/api/projects"));
  return expectArray(value, "fetchProjects") as ProjectSummary[];
}

export async function fetchBoard(projectId: string): Promise<BoardPayload> {
  const value: unknown = await asJson<unknown>(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/board`),
  );
  const record = expectRecord(value, "fetchBoard");
  if (!isRecord(record.columns)) throw new Error("fetchBoard: columns must be an object");
  return record as unknown as BoardPayload;
}

export async function fetchGraph(projectId: string, limit = 2000): Promise<GraphPayload> {
  const value: unknown = await asJson<unknown>(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/graph?limit=${limit}`),
  );
  const record = expectRecord(value, "fetchGraph");
  if (!Array.isArray(record.nodes) || !Array.isArray(record.edges)) {
    throw new Error("fetchGraph: nodes/edges must be arrays");
  }
  return record as unknown as GraphPayload;
}

export async function fetchCardDetail(cardId: string): Promise<CardDetail> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}`);
  const value: unknown = await asJson<unknown>(res);
  const record = expectRecord(value, "fetchCardDetail");
  if (!isRecord(record.card) || !Array.isArray(record.instances)) {
    throw new Error("fetchCardDetail: card/instances shape invalid");
  }
  return record as unknown as CardDetail;
}

export async function postRun(cardId: string, agent?: string): Promise<void> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(agent !== undefined ? { agent } : {}),
  });
  if (res.status === 202 || res.status === 200) return;
  await asJson(res);
}

export async function postApprove(
  cardId: string,
  overrideReason?: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(overrideReason !== undefined ? { overrideReason } : {}),
  });
  return asJson<Record<string, unknown>>(res);
}

export async function postReject(cardId: string, note: string): Promise<void> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/reject`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note }),
  });
  await asJson(res);
}

export async function postComment(
  cardId: string,
  filePath: string,
  lineNo: number,
  body: string,
): Promise<void> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filePath, lineNo, body }),
  });
  await asJson(res);
}

/**
 * Shared reconnecting WS subscription (#37): exponential backoff
 * reconnect, board refresh on resubscribe (the `onResubscribe`
 * callback), a `ws_gap` indicator event for card subs while the
 * socket is down, and cleanup that cancels any pending reconnect.
 */
function subscribeReconnecting(
  buildUrl: () => string,
  topic: string,
  onEvent: (event: BoardEvent) => void,
  onResubscribe?: () => void,
  emitGap = false,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = (): void => {
    if (closed) return;
    ws = new WebSocket(buildUrl());
    ws.onmessage = (msg: MessageEvent<string>) => {
      try {
        onEvent(JSON.parse(msg.data) as BoardEvent);
      } catch {
        // ignore malformed frames
      }
    };
    ws.onopen = () => {
      attempt = 0;
      if (onResubscribe !== undefined) onResubscribe();
    };
    ws.onclose = () => {
      ws = null;
      if (closed) return;
      if (emitGap) {
        onEvent({ type: "ws_gap", topic, at: new Date().toISOString() });
      }
      const delay = Math.min(30_000, 500 * 2 ** attempt);
      attempt++;
      timer = setTimeout(connect, delay);
    };
    ws.onerror = () => {
      // onclose follows; nothing to do here.
    };
  };
  connect();
  return () => {
    closed = true;
    if (timer !== null) clearTimeout(timer);
    ws?.close();
    ws = null;
  };
}

/** Subscribe to board push events (D19: WS only, no polling). Reconnecting (#37). */
export function subscribeBoard(
  projectId: string,
  onEvent: (event: BoardEvent) => void,
  onResubscribe?: () => void,
): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return subscribeReconnecting(
    () => `${proto}//${window.location.host}/ws/board/${encodeURIComponent(projectId)}`,
    `board:${projectId}`,
    onEvent,
    onResubscribe,
    false,
  );
}

/** Subscribe to one card's run log tap. Reconnecting (#37). */
export function subscribeCard(
  cardId: string,
  onEvent: (event: BoardEvent) => void,
  onResubscribe?: () => void,
): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return subscribeReconnecting(
    () => `${proto}//${window.location.host}/ws/cards/${encodeURIComponent(cardId)}`,
    `card:${cardId}`,
    onEvent,
    onResubscribe,
    true,
  );
}
