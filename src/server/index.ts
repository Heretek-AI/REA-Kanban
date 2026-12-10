import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { loadConfig, type ReaConfig } from "../config";
import { openDatabase, type ReaDb } from "../db/client";
import { createDispatcher, type Dispatcher } from "../dispatch/runner";
import { type BoardEvent, handleApiRequest, type ImportRunner, type RouteContext } from "./routes";

/**
 * Board server (spec §7 M8.1, §4 D19): `Bun.serve` on `127.0.0.1`
 * (configurable `HOST`/`PORT` env) hosting the REST API from
 * `routes.ts`, the built `web/` UI at `/` (SPA fallback), and
 * WebSocket push topics:
 * - `/ws/board/:projectId` — card transition + run lifecycle events
 * - `/ws/cards/:cardId` — per-card run log tap (agent events)
 *
 * D19 says WS push only, no watcher, no polling. Push is wired at the
 * API call sites: the route handlers broadcast after each successful
 * transition (dispatch/approve/reject) and on run start/finish. Direct
 * DB edits outside this server (other processes, scripts) do NOT push
 * — a documented limitation; M8 acceptance needs a transition event
 * through the API path only.
 */

export interface CreateServerOptions {
  host?: string;
  port?: number;
  staticRoot?: string;
  dispatcher?: Dispatcher;
  /**
   * Bearer token required on mutating routes + WS upgrades. Defaults
   * to `REA_KANBAN_AUTH_TOKEN` env when set. Required when the bind
   * host is non-loopback (#23); loopback binds stay unauthenticated.
   */
  authToken?: string;
  /** Import runner override (tests); default is the live M3 importer. */
  importRunner?: ImportRunner;
}

export interface ServerHandle {
  server: {
    port: number | undefined;
    stop(close?: boolean): void;
  };
  host: string;
  port: number;
  url: string;
  staticRoot: string;
  stop: () => void;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function defaultStaticRoot(): string {
  return resolve(join(import.meta.dir, "..", "..", "web", "dist"));
}

interface WsData {
  topic: string;
  kind: "board" | "card";
  key: string;
}

interface WsSocket {
  data: WsData;
  send(message: string): void;
}

export function createServer(
  db: ReaDb,
  config: ReaConfig,
  opts: CreateServerOptions = {},
): ServerHandle {
  const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
  // (#23) A non-loopback bind without an auth token would expose
  // unauthenticated mutations to the network — refuse to start.
  // Loopback (127.0.0.1/::1/localhost) stays unauthenticated by
  // default so local dev/tests are unchanged.
  const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  const authToken = opts.authToken ?? process.env.REA_KANBAN_AUTH_TOKEN ?? "";
  if (!isLoopback && authToken.length === 0) {
    throw new Error(
      `rea-kanban: refusing to bind non-loopback host ${host} without authentication — set REA_KANBAN_AUTH_TOKEN (Bearer) or bind 127.0.0.1`,
    );
  }
  const loopbackOrigins = new Set(["http://127.0.0.1", "http://localhost", "http://[::1]"]);
  const tokenValid = (req: Request): boolean => {
    if (authToken.length === 0) return true;
    const header = req.headers.get("authorization") ?? "";
    if (header === `Bearer ${authToken}`) return true;
    const url = new URL(req.url);
    return url.searchParams.get("token") === authToken;
  };
  const originOk = (req: Request): boolean => {
    if (authToken.length === 0) return true;
    const origin = req.headers.get("origin");
    if (origin === null) return tokenValid(req);
    return (
      origin.startsWith("http://127.0.0.1") ||
      origin.startsWith("http://localhost") ||
      origin.startsWith("http://[::1]") ||
      loopbackOrigins.has(origin)
    );
  };
  const port = opts.port ?? Number(process.env.PORT ?? config.serverPort);
  const staticRoot = resolve(
    opts.staticRoot ?? process.env.REA_KANBAN_WEB_DIST ?? defaultStaticRoot(),
  );
  const dispatcher = opts.dispatcher ?? createDispatcher({ db, config });

  const boardSubs = new Map<string, Set<{ send: (msg: string) => void }>>();
  const cardSubs = new Map<string, Set<{ send: (msg: string) => void }>>();

  const ctx: RouteContext = {
    db,
    config,
    dispatcher,
    ...(opts.importRunner !== undefined ? { importRunner: opts.importRunner } : {}),
    broadcastBoard(projectId, event) {
      const subs = boardSubs.get(projectId);
      if (!subs) return;
      const payload = JSON.stringify(event);
      for (const ws of subs) {
        try {
          ws.send(payload);
        } catch {
          // dead socket; close handler removes it
        }
      }
    },
    broadcastCard(cardId, event) {
      const subs = cardSubs.get(cardId);
      if (!subs) return;
      const payload = JSON.stringify(event);
      for (const ws of subs) {
        try {
          ws.send(payload);
        } catch {
          // dead socket; close handler removes it
        }
      }
    },
  };

  function serveStatic(pathname: string): Response | null {
    if (!existsSync(staticRoot)) return null;
    const rel = resolve(join(staticRoot, `.${pathname}`));
    if (!rel.startsWith(resolve(staticRoot))) return null;
    if (existsSync(rel) && statSync(rel).isFile()) {
      const ext = extname(rel).toLowerCase();
      return new Response(
        new Blob([readFileSync(rel)], { type: MIME_TYPES[ext] ?? "application/octet-stream" }),
      );
    }
    // SPA fallback: index.html for client-side routes.
    const indexPath = join(staticRoot, "index.html");
    if (existsSync(indexPath)) {
      return new Response(new Blob([readFileSync(indexPath)], { type: MIME_TYPES[".html"] }));
    }
    return null;
  }

  const server = (
    Bun.serve as unknown as (opts: {
      hostname: string;
      port: number;
      fetch: (
        req: Request,
        srv: {
          upgrade(req: Request, opts: { data: WsData }): boolean;
        },
      ) => Promise<Response | undefined>;
      websocket: {
        open(ws: WsSocket): void;
        close(ws: WsSocket): void;
        message(ws: WsSocket): void;
      };
    }) => { port: number | undefined; stop(close?: boolean): void }
  )({
    hostname: host,
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path.startsWith("/api/")) {
        // (#23) Mutations require the Bearer token when one is
        // configured; reads stay open (the board UI is read-mostly).
        if (authToken.length > 0 && req.method.toUpperCase() !== "GET" && !tokenValid(req)) {
          return new Response(JSON.stringify({ error: "unauthorized: Bearer token required" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        const res = await handleApiRequest(req, ctx);
        if (res !== null) return res;
      }

      const boardWs = /^\/ws\/board\/([^/]+)$/.exec(path);
      if (boardWs?.[1] !== undefined) {
        let projectId: string;
        try {
          projectId = decodeURIComponent(boardWs[1]);
        } catch {
          return new Response(JSON.stringify({ error: "bad_request: malformed id encoding" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (authToken.length > 0 && !(tokenValid(req) && originOk(req))) {
          return new Response("unauthorized", { status: 401 });
        }
        if (
          srv.upgrade(req, { data: { topic: `board:${projectId}`, kind: "board", key: projectId } })
        ) {
          return undefined;
        }
        return new Response("websocket upgrade required", { status: 426 });
      }
      const cardWs = /^\/ws\/cards\/([^/]+)$/.exec(path);
      if (cardWs?.[1] !== undefined) {
        let cardId: string;
        try {
          cardId = decodeURIComponent(cardWs[1]);
        } catch {
          return new Response(JSON.stringify({ error: "bad_request: malformed id encoding" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (authToken.length > 0 && !(tokenValid(req) && originOk(req))) {
          return new Response("unauthorized", { status: 401 });
        }
        if (srv.upgrade(req, { data: { topic: `card:${cardId}`, kind: "card", key: cardId } })) {
          return undefined;
        }
        return new Response("websocket upgrade required", { status: 426 });
      }

      const file = serveStatic(path);
      if (file !== null) return file;
      return new Response(
        JSON.stringify({ error: `not_found: ${path} (web dist not built at ${staticRoot})` }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        },
      );
    },
    websocket: {
      open(ws) {
        const map = ws.data.kind === "board" ? boardSubs : cardSubs;
        const set = map.get(ws.data.key) ?? new Set();
        set.add(ws);
        map.set(ws.data.key, set);
        ws.send(
          JSON.stringify({
            type: "subscribed",
            topic: ws.data.topic,
            at: new Date().toISOString(),
          } satisfies BoardEvent | { type: string; topic: string; at: string }),
        );
      },
      close(ws) {
        const map = ws.data.kind === "board" ? boardSubs : cardSubs;
        const set = map.get(ws.data.key);
        if (set) {
          set.delete(ws);
          if (set.size === 0) map.delete(ws.data.key);
        }
      },
      message() {
        // push-only topics; client messages ignored.
      },
    },
  });

  return {
    server,
    host,
    port: server.port ?? port,
    url: `http://${host}:${server.port ?? port}`,
    staticRoot,
    stop: () => {
      server.stop(true);
    },
  };
}

/** CLI entry: open the board DB and serve forever. */
export async function start(): Promise<ServerHandle> {
  const config = loadConfig();
  const dbPath = join(config.dataDir, "board.db");
  const db = openDatabase(dbPath);
  const handle = createServer(db, config);
  // biome-ignore lint/suspicious/noConsole: CLI startup line
  console.log(`rea-kanban server listening on ${handle.url} (web dist: ${handle.staticRoot})`);
  if (!existsSync(handle.staticRoot)) {
    // biome-ignore lint/suspicious/noConsole: CLI warning line
    console.warn(`web dist not found at ${handle.staticRoot} — run: bun run build:web`);
  }
  return handle;
}

if (import.meta.main) {
  await start();
}
