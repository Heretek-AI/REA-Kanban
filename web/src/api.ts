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
  | { type: "subscribed"; topic: string; at: string };

async function asJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const msg =
      parsed !== null && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}: ${text.slice(0, 300)}`;
    throw new Error(msg);
  }
  return parsed as T;
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  return asJson<ProjectSummary[]>(await fetch("/api/projects"));
}

export async function fetchBoard(projectId: string): Promise<BoardPayload> {
  return asJson<BoardPayload>(await fetch(`/api/projects/${encodeURIComponent(projectId)}/board`));
}

export async function fetchGraph(projectId: string, limit = 2000): Promise<GraphPayload> {
  return asJson<GraphPayload>(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/graph?limit=${limit}`),
  );
}

export async function fetchCardDetail(cardId: string): Promise<CardDetail> {
  const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}`);
  return asJson<CardDetail>(res);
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

/** Subscribe to board push events (D19: WS only, no polling). */
export function subscribeBoard(
  projectId: string,
  onEvent: (event: BoardEvent) => void,
): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${window.location.host}/ws/board/${encodeURIComponent(projectId)}`,
  );
  ws.onmessage = (msg: MessageEvent<string>) => {
    try {
      onEvent(JSON.parse(msg.data) as BoardEvent);
    } catch {
      // ignore malformed frames
    }
  };
  return () => ws.close();
}

/** Subscribe to one card's run log tap. */
export function subscribeCard(cardId: string, onEvent: (event: BoardEvent) => void): () => void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${window.location.host}/ws/cards/${encodeURIComponent(cardId)}`,
  );
  ws.onmessage = (msg: MessageEvent<string>) => {
    try {
      onEvent(JSON.parse(msg.data) as BoardEvent);
    } catch {
      // ignore malformed frames
    }
  };
  return () => ws.close();
}
