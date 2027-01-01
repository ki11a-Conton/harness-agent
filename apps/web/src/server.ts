import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, lstat } from "node:fs/promises";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { AgentEvent, ApprovalStore, EventStore, Message, SessionId, SessionStore } from "@ar/contracts";
import type { ChannelMessage } from "@ar/gateway";
import type { SessionBindings } from "./bindings.js";
import type { SseSink, WebChannelAdapter } from "./adapter.js";
import { DeepseekTransport, type DeepseekService } from "./deepseek/transport.js";
import { WebSocketServer, type WebSocket } from "ws";
import { attachDeepseekSocket } from "./deepseek/socket.js";
import { LegacySendReceipts, legacyRequestTime } from "./legacy-send-receipts.js";

/** Browser identity format: [A-Za-z0-9-]{8,64} (uuid v4 fits). */
export const FROM_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Command shapes mirror the gateway's private constants (gateway.ts
 * APPROVE_COMMAND / CANCEL_COMMAND — not exported, so redeclared here with a
 * comment). The gateway owns the actual parsing/execution; this server only
 * rejects non-command text so a typo never becomes a turn prompt.
 */
const APPROVE_COMMAND_RE = /^approve:([^:]+):(allow|deny)$/;
const CANCEL_COMMAND = "cancel";

/** SSE keepalive comment interval (30s, optional comment frames). */
const KEEPALIVE_MS = 30_000;

/** POST body cap (local tool; guards a runaway client). */
const MAX_BODY_BYTES = 1_000_000;

const STATIC_FILES = {
  "index.html": { contentType: "text/html; charset=utf-8" },
  "app.js": { contentType: "text/javascript; charset=utf-8" },
  "style.css": { contentType: "text/css; charset=utf-8" },
  "coding-workflow.js": { contentType: "text/javascript; charset=utf-8" },
  "vendor/deepseek/base.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/corner-shape.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/design-platform.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/focus.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/scrollbar.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/gradient-shadow-text.css": { contentType: "text/css; charset=utf-8" },
  "vendor/deepseek/LICENSE": { contentType: "text/plain; charset=utf-8" },
  "vendor/deepseek/source-manifest.json": { contentType: "application/json; charset=utf-8" },
} as const;

type StaticFile = keyof typeof STATIC_FILES;

interface SseConnection {
  from: string;
  res: ServerResponse;
  /** Event-store sequence cursor of the last pushed event. */
  seq: number;
  /** Assistant messages already pushed to this stream (cursor init on open). */
  assistantCount: number;
  polling: boolean;
  closed: boolean;
  sink?: SseSink;
  pollTimer?: ReturnType<typeof setInterval>;
  keepaliveTimer?: ReturnType<typeof setInterval>;
}

interface BootGraph { rev: string; entries: Array<{ id: string; rev: string; url: string; [key: string]: unknown }>; [key: string]: unknown }

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface WebServerDeps {
  deepseekServices?: readonly DeepseekService[];
  deepseekHttp?: (request: Request) => Promise<Response | undefined>;
  /** Exact authorities/origins explicitly trusted for a reverse proxy. */
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  adapter: WebChannelAdapter;
  bindings: SessionBindings;
  events: EventStore;
  store: SessionStore;
  approvalStore: ApprovalStore;
  /** Defaults: 127.0.0.1:8787 — loopback only, overridable via env. */
  host?: string;
  port?: number;
  /** Raw-event poll interval (tests use small values). */
  pollDelayMs?: number;
  /** Directory holding index.html / app.js / style.css. */
  staticDir?: string;
  /** Persist legacy send receipts under the single-owner data directory. */
  legacyReceiptPath?: string;
}

/**
 * Zero-dependency HTTP server for the local web console: static assets,
 * /api/bootstrap, /api/events (SSE), /api/messages, /api/commands,
 * /api/history, /api/sessions. All inbound chat text is handed to the
 * gateway through the WebChannelAdapter; the server never touches Core
 * directly. Event streaming is a read-only view over the EventStore (same
 * polling pattern as Gateway.poll), enriched like the gateway does for
 * approval pushes.
 */
export class WebServer {
  private readonly adapter: WebChannelAdapter;
  private readonly bindings: SessionBindings;
  private readonly events: EventStore;
  private readonly store: SessionStore;
  private readonly approvalStore: ApprovalStore;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly pollDelayMs: number;
  private readonly staticDir: string;
  private readonly allowedHosts: readonly string[];
  private readonly allowedOrigins: readonly string[];
  private readonly deepseek?: DeepseekTransport;
  private readonly deepseekServices?: readonly DeepseekService[];
  private readonly socketServer?: WebSocketServer;
  private readonly socketBindings = new Map<WebSocket, { close(): Promise<void> }>();
  private readonly deepseekHttp?: (request: Request) => Promise<Response | undefined>;

  /** Static assets are read once and cached in memory (dev no-cache headers). */
  private readonly staticCache = new Map<string, { contentType: string; body: Buffer }>();

  private readonly connections = new Set<SseConnection>();
  private readonly pluginConnections = new Map<ServerResponse, ReturnType<typeof setInterval>>();
  private bootGraph?: Promise<BootGraph>;
  private readonly pendingDeliveries: Array<Promise<void>> = [];
  private server?: ReturnType<typeof createServer>;
  private stopResult?: Promise<void>;
  private boundPort?: number;
  private messageSeq = 0;
  private readonly legacyReceipts: LegacySendReceipts;

  constructor(deps: WebServerDeps) {
    if (deps.deepseekServices !== undefined) {
      this.deepseek = new DeepseekTransport(deps.deepseekServices);
      this.deepseekServices = deps.deepseekServices;
      this.socketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES, perMessageDeflate: false });
    }
    this.deepseekHttp = deps.deepseekHttp;
    this.adapter = deps.adapter;
    this.legacyReceipts = new LegacySendReceipts(deps.legacyReceiptPath);
    this.bindings = deps.bindings;
    this.events = deps.events;
    this.store = deps.store;
    this.approvalStore = deps.approvalStore;
    this.host = deps.host ?? process.env.HARNESS_WEB_HOST ?? "127.0.0.1";
    const configuredPort = Number(process.env.HARNESS_WEB_PORT ?? "8787");
    this.requestedPort = deps.port ?? (Number.isInteger(configuredPort) ? configuredPort : 8787);
    this.pollDelayMs = deps.pollDelayMs ?? 150;
    this.staticDir = deps.staticDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "public");
    this.allowedHosts = deps.allowedHosts ?? (process.env.HARNESS_WEB_ALLOWED_HOSTS ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
    this.allowedOrigins = deps.allowedOrigins ?? (process.env.HARNESS_WEB_ALLOWED_ORIGINS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  }

  /** Actual bound port (useful with port 0 in tests). */
  get port(): number | undefined {
    return this.boundPort;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server !== undefined) throw new Error("web server already started");
    this.stopResult = undefined;
    const server = createServer((req, res) => {
      void (async () => {
        try {
          await this.handleRequest(req, res);
        } catch (err) {
          try {
            if (err instanceof HttpError) {
              this.json(res, err.status, { ok: false, error: err.message });
              return;
            }
            this.json(res, 500, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          } catch (err) {
            // P14-6: response already started (e.g. SSE stream) — nothing left
            // to do, but the secondary failure is reported, never silent.
            process.stderr.write(`[degraded] web.error-response: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
      })();
    });
    server.on("upgrade", (req, socket, head) => {
      try {
        this.verifyRequestOrigin(req);
        if (req.method !== "GET" || req.url !== "/api/deepseek/socket" || this.socketServer === undefined || this.deepseekServices === undefined) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return;
        }
        this.socketServer.handleUpgrade(req, socket, head, peer => {
          const binding = attachDeepseekSocket(peer, this.deepseekServices!);
          this.socketBindings.set(peer, binding);
          peer.once("close", () => { this.socketBindings.delete(peer); void binding.close(); });
        });
      } catch {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    const boundPort =
      address !== null && typeof address === "object" ? address.port ?? this.requestedPort : this.requestedPort;
    this.boundPort = boundPort;
    process.stdout.write(`[web] listening on http://${this.host}:${boundPort}\n`);
    return { host: this.host, port: boundPort };
  }

  stop(): Promise<void> {
    return this.stopResult ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    // Stop admission first. Waiting for HTTP close here would deadlock with
    // the open streams and sockets that we still have to drain below.
    const server = this.server;
    const closed = server && new Promise<void>(resolve => server.close(() => resolve()));
    try {
      const sockets = await Promise.allSettled([...this.socketBindings.values()].map(binding => binding.close()));
      this.socketBindings.clear();
      if (this.socketServer !== undefined) await new Promise<void>(resolve => this.socketServer!.close(() => resolve()));
      await this.deepseek?.stop();
      const failed = sockets.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      for (const [res, timer] of this.pluginConnections) { clearInterval(timer); res.end(); }
      this.pluginConnections.clear();
      for (const conn of [...this.connections]) this.closeConnection(conn);
      // close() swept idle sockets while SSE responses were still active.
      // Sweep again after ending the streams, without cutting off busy requests.
      server?.closeIdleConnections();
      await closed;
      if (this.server === server) this.server = undefined;
    }
  }

  // --- routing -------------------------------------------------------------

  private verifyRequestOrigin(req: IncomingMessage): void {
    const authority = req.headers.host?.toLowerCase();
    const localHosts = ["127.0.0.1", "localhost", "[::1]"];
    if (this.host !== "0.0.0.0" && this.host !== "::") localHosts.push(this.host.includes(":") ? `[${this.host}]` : this.host.toLowerCase());
    const hosts = new Set([...localHosts.map((host) => `${host}:${this.boundPort}`), ...this.allowedHosts]);
    if (authority === undefined || !hosts.has(authority)) throw new HttpError(403, "untrusted Host");
    const origin = req.headers.origin;
    if ((origin !== undefined && origin !== `http://${authority}` && !this.allowedOrigins.includes(origin)) || req.headers["sec-fetch-site"] === "cross-site") {
      throw new HttpError(403, "untrusted request origin");
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.verifyRequestOrigin(req);
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (this.deepseek !== undefined && (path === "/plugins/events" || path === "/open-in-app/apps")) {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET"); this.json(res, 405, { ok: false, error: "method not allowed" }); return;
      }
      if (path === "/open-in-app/apps") {
        // This local/headless host has no verified native application launchers.
        this.json(res, 200, { apps: [] }); return;
      }
      return this.handlePluginEvents(res);
    }

    if (this.deepseekHttp !== undefined && /^\/api\/(?:changes\.|present\.|session\.export(?:$|\/)|session\/uploadFileBinary$)/.test(path)) {
      if (await this.handleDeepseekHttp(req, res)) return;
    }

    if (req.method === "GET") {
      if (path.startsWith("/deepseek/plugins/") && await this.serveModuleAlias(req, res, url)) return;
      if (path === "/legacy/") return this.serveVendor(res, "legacy/index.html");
      const asset = path === "/" ? "index.html" : path.slice(1);
      if (Object.hasOwn(STATIC_FILES, asset)) return this.serveStatic(res, asset as StaticFile);
      if (/^(?:deepseek|legacy)\/[A-Za-z0-9@._/-]+$/.test(asset) && !asset.split("/").some(part => !part || part === "." || part === ".." || part.startsWith("."))) return this.serveVendor(res, asset);
      if (path === "/api/bootstrap") return this.handleBootstrap(res, url);
      if (path === "/api/events") return this.handleEvents(res, url);
      if (path === "/api/message-receipt") return this.handleMessageReceipt(res, url);
      if (path === "/api/history") return this.handleHistory(res, url);
      if (path === "/api/sessions") return this.handleSessions(res);
    }
    if (req.method === "POST") {
      if (path.startsWith("/api/deepseek/") && this.deepseek !== undefined) return this.deepseek.handle(path.slice("/api/deepseek/".length), await this.readJson(req), req, res);
      if (path === "/api/messages") return this.handleMessages(req, res);
      if (path === "/api/commands") return this.handleCommands(req, res);
    }
    this.json(res, 404, { ok: false, error: "not found" });
  }

  // --- api handlers ---------------------------------------------------------

  private readBootGraph(): Promise<BootGraph> {
    return this.bootGraph ??= this.loadBootGraph();
  }

  private async loadBootGraph(): Promise<BootGraph> {
    let current = this.staticDir;
    for (const part of ["deepseek", "boot-manifest.json"]) {
      current = join(current, part);
      if ((await lstat(current)).isSymbolicLink()) throw new HttpError(404, "boot manifest unavailable");
    }
    const info = await lstat(current);
    if (!info.isFile() || info.size > MAX_BODY_BYTES) throw new HttpError(500, "invalid boot manifest");
    const graph: unknown = JSON.parse(await readFile(current, "utf8"));
    if (graph === null || typeof graph !== "object" || !Array.isArray((graph as { entries?: unknown }).entries)
      || typeof (graph as { rev?: unknown }).rev !== "string") throw new HttpError(500, "invalid boot graph");
    return graph as BootGraph;
  }

  private async serveModuleAlias(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    // Official importChunk derives a scoped lazy URL from the combo entry URL.
    // Only a reviewed module/revision and a single local client JS file map to
    // its reviewed package/brand derivative; this is not a general combo file server.
    const combo = /^\/deepseek\/plugins\/\?\?(@deepseek-ai\/dsh-[a-z0-9-]+)\/(client(?:[.][A-Za-z0-9_-]+)?[.]js)&rev=([a-f0-9]{12})$/.exec(req.url ?? "");
    const scoped = /^\/deepseek\/plugins\/(@deepseek-ai\/dsh-[a-z0-9-]+)\/(client(?:[.][A-Za-z0-9_-]+)?[.]js)$/.exec(url.pathname);
    if (combo === null && scoped === null) return false;
    const module = (combo ?? scoped)!;
    const rev = combo?.[3] ?? url.searchParams.get("rev");
    if (combo === null && (url.searchParams.size !== 1 || url.searchParams.getAll("rev").length !== 1)) {
      this.json(res, 404, { ok: false, error: "not found" }); return true;
    }
    const graph = await this.readBootGraph();
    const entry = graph.entries.find(entry => entry.id === module[1] && entry.rev === rev);
    if (entry === undefined) {
      this.json(res, 404, { ok: false, error: "not found" }); return true;
    }
    // Only the entry file has a branding derivative; lazy chunks keep the
    // original package path and still require the graph's current revision.
    const assetRoot = entry.brandOverride === true && module[2] === "client.js" ? "harness-brand/plugins" : "plugins";
    await this.serveVendor(res, `deepseek/${assetRoot}/${module[1]!.slice("@deepseek-ai/".length)}/${module[2]}`);
    return true;
  }

  private async handlePluginEvents(res: ServerResponse): Promise<void> {
    // The official client consumes the same immutable boot graph it loaded.
    // No synthetic rebuild event or dynamic-plugin claim is emitted.
    const graph = await this.readBootGraph();
    const frame = `data: ${JSON.stringify({ type: "graph", graph })}\n\n`;
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "X-Content-Type-Options": "nosniff" });
    res.write(`: connected\n\n${frame}`);
    const timer = setInterval(() => { if (!res.destroyed) res.write(": keepalive\n\n"); }, KEEPALIVE_MS);
    timer.unref(); this.pluginConnections.set(res, timer);
    res.once("close", () => { clearInterval(timer); this.pluginConnections.delete(res); });
  }

  private async handleDeepseekHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const controller = new AbortController();
    const aborted = () => controller.abort();
    req.once("aborted", aborted); res.once("close", aborted);
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      const method = req.method ?? "GET";
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method, headers, signal: controller.signal,
        ...(method === "GET" || method === "HEAD" ? {} : { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" }),
      } as RequestInit);
      const response = await this.deepseekHttp!(request);
      if (response === undefined) return false;
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      if (method !== "HEAD" && response.body !== null) {
        for await (const chunk of Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>)) {
          if (controller.signal.aborted) break;
          if (!res.write(chunk)) await new Promise<void>(resolve => {
            const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
            res.once("drain", done); res.once("close", done);
          });
        }
      }
      if (!res.destroyed) res.end(); return true;
    } finally { req.off("aborted", aborted); res.off("close", aborted); }
  }

  private async serveVendor(res: ServerResponse, asset: string): Promise<void> {
    const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".png": "image/png", ".jpg": "image/jpeg", ".map": "application/json", ".md": "text/plain; charset=utf-8" };
    let current = this.staticDir;
    try {
      for (const part of asset.split("/")) { current = join(current, part); if ((await lstat(current)).isSymbolicLink()) throw new Error("Static symlink rejected"); }
      if (!(await lstat(current)).isFile()) throw new Error("Static asset is not a file");
      const body = await readFile(current);
      res.writeHead(200, { "Content-Type": types[extname(asset)] ?? "application/octet-stream", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
      res.end(body);
    } catch { this.json(res, 404, { ok: false, error: "not found" }); }
  }

  /** Persist the browser's `from` (validated) or mint a fresh one. */
  private async handleBootstrap(res: ServerResponse, url: URL): Promise<void> {
    const candidate = url.searchParams.get("from");
    const from = candidate !== null && FROM_RE.test(candidate) ? candidate : randomUUID();
    this.json(res, 200, { from });
  }

  /** SSE stream for one `from`: hello frame, raw session events, assistant
   *  text blocks, and the gateway's channel pushes. */
  private async handleEvents(res: ServerResponse, url: URL): Promise<void> {
    const from = url.searchParams.get("from");
    if (from === null || !FROM_RE.test(from)) {
      this.json(res, 400, { ok: false, error: "invalid from" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();

    const conn: SseConnection = {
      from,
      res,
      seq: -1, // afterSequence is exclusive and the first durable event is zero.
      assistantCount: 0,
      polling: false,
      closed: false,
    };
    // Track the response and its close listener before any asynchronous store
    // read. A tab can close, or shutdown can begin, while the cursor is seeded.
    this.connections.add(conn);
    res.on("close", () => this.closeConnection(conn));
    conn.assistantCount = await this.initialAssistantCount(from);
    if (conn.closed) return;
    conn.sink = {
      writeFrame: (frame) => this.writeFrame(conn, frame),
      close: () => this.closeConnection(conn),
    };
    this.adapter.register(from, conn.sink);
    this.writeFrame(conn, { type: "hello" });
    conn.pollTimer = setInterval(() => {
      void this.poll(conn);
    }, this.pollDelayMs);
    conn.keepaliveTimer = setInterval(() => {
      if (conn.closed) return;
      try {
        conn.res.write(": keepalive\n\n");
      } catch {
        this.closeConnection(conn);
      }
    }, KEEPALIVE_MS);
  }

  /** User text → gateway (find-or-create session, run turn). */
  private async handleMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { text, from, requestId } = await this.readJson(req);
    if (typeof from !== "string" || !FROM_RE.test(from)) {
      this.json(res, 400, { ok: false, error: "invalid from" });
      return;
    }
    if (typeof text !== "string" || text.trim() === "") {
      this.json(res, 400, { ok: false, error: "text is required" });
      return;
    }
    if (requestId !== undefined) {
      if (typeof requestId !== "string" || legacyRequestTime(requestId) === undefined) {
        this.json(res, 400, { ok: false, error: "invalid requestId" }); return;
      }
      const reservation = await this.legacyReceipts.reserve(from, requestId, text);
      if (reservation === "conflict") {
        this.json(res, 409, { ok: false, error: "requestId names a different message" }); return;
      }
      if (reservation === "expired" || reservation === "full") {
        this.json(res, reservation === "expired" ? 422 : 503, { ok: false, error: "send receipt unavailable" }); return;
      }
      if (reservation === "unknown") {
        this.json(res, 202, { status: "unknown" }); return;
      }
      if (reservation === "reserved") {
        try {
          await this.deliver({ channelId: "web", from, text, messageId: "web:" + requestId, ts: Date.now(), requirePromptAdmission: true });
          await this.legacyReceipts.accept(from, requestId);
        } catch {
          // A delivery can have crossed admission before an error. Never
          // report rejection or open up this request ID for redispatch.
          this.json(res, 202, { status: "unknown" }); return;
        }
      }
      this.json(res, 200, { ok: true, status: "accepted" }); return;
    }
    try {
      await this.deliver({ channelId: "web", from, text, messageId: `web_${++this.messageSeq}`, ts: Date.now() });
      this.json(res, 200, { ok: true });
    } catch (err) {
      this.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handleMessageReceipt(res: ServerResponse, url: URL): Promise<void> {
    const from = url.searchParams.get("from"), requestId = url.searchParams.get("requestId");
    if (from === null || !FROM_RE.test(from) || requestId === null || legacyRequestTime(requestId) === undefined) {
      this.json(res, 400, { ok: false, error: "invalid receipt identity" }); return;
    }
    res.setHeader("Cache-Control", "no-store");
    this.json(res, 200, { status: await this.legacyReceipts.status(from, requestId) });
  }

  /** Approval / cancel commands → gateway (mirrors its command grammar). */
  private async handleCommands(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { text, from } = await this.readJson(req);
    if (typeof from !== "string" || !FROM_RE.test(from)) {
      this.json(res, 400, { ok: false, error: "invalid from" });
      return;
    }
    if (typeof text !== "string" || (!APPROVE_COMMAND_RE.test(text) && text !== CANCEL_COMMAND)) {
      this.json(res, 400, { ok: false, error: "unknown command (expected approve:<id>:allow|deny or cancel)" });
      return;
    }
    try {
      await this.deliver({ channelId: "web", from, text, messageId: `web_${++this.messageSeq}`, ts: Date.now() });
      this.json(res, 200, { ok: true });
    } catch (err) {
      this.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Past messages of the sender's session (rendered when switching tabs). */
  private async handleHistory(res: ServerResponse, url: URL): Promise<void> {
    const from = url.searchParams.get("from");
    if (from === null || !FROM_RE.test(from)) {
      this.json(res, 400, { ok: false, error: "invalid from" });
      return;
    }
    const sessionId = this.bindings.get(from);
    if (sessionId === undefined) {
      this.json(res, 200, { sessionId: null, messages: [] });
      return;
    }
    const messages = await this.store.listMessages(sessionId);
    this.json(res, 200, { sessionId, messages });
  }

  /** Known conversations (from → session) with a first-message label. */
  private async handleSessions(res: ServerResponse): Promise<void> {
    const sessions: Array<{ from: string; sessionId: SessionId; createdAt?: number; firstText?: string }> = [];
    for (const { from, sessionId } of this.bindings.all()) {
      let createdAt: number | undefined;
      let firstText: string | undefined;
      try {
        const session = await this.store.getSession(sessionId);
        createdAt = session?.createdAt;
        const messages = await this.store.listMessages(sessionId);
        firstText = messages.find((m) => m.role === "user")?.content;
      } catch (err) {
        // P14-6: stale binding (store read failure) — the id is still listed,
        // but the failure is reported, never silent.
        process.stderr.write(`[degraded] web.session-listing: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      sessions.push({ from, sessionId, ...(createdAt !== undefined ? { createdAt } : {}), ...(firstText !== undefined ? { firstText } : {}) });
    }
    this.json(res, 200, { sessions });
  }

  // --- event streaming ------------------------------------------------------

  private async poll(conn: SseConnection): Promise<void> {
    if (conn.closed || conn.polling) return;
    const sessionId = this.bindings.get(conn.from);
    if (sessionId === undefined) return; // no session bound for this sender yet
    conn.polling = true;
    try {
      const events = await this.events.list(sessionId, { afterSequence: conn.seq });
      for (const ev of events) {
        if (conn.closed) return;
        this.writeFrame(conn, { type: "event", event: this.enrich(ev) });
        conn.seq = ev.sequence;
      }
      await this.pushAssistantText(conn, sessionId);
    } catch (err) {
      // P14-6: transient store errors must not kill the stream (the next tick
      // retries) — but they are reported, never silent.
      process.stderr.write(`[degraded] web.poll-store: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      conn.polling = false;
    }
  }

  /**
   * Approval pushes carry the full §162 fields (action/agentId/policyRule) by
   * joining the pending request — the same enrichment the gateway performs in
   * eventToMessage; the raw event payload only has approvalId/target/reason.
   */
  private enrich(ev: AgentEvent): AgentEvent {
    if (ev.type !== "approval.created") return ev;
    const rawId = ev.payload.approvalId;
    const request =
      typeof rawId === "string" ? this.approvalStore.listPending().find((r) => r.id === rawId) : undefined;
    if (request === undefined) return { ...ev, payload: { ...ev.payload, pending: false } };
    return {
      ...ev,
      payload: {
        ...ev.payload,
        pending: true,
        sessionId: request.sessionId,
        expiresAt: request.expiresAt,
        action: request.action,
        agentId: request.agentId,
        ...(request.policyRule !== undefined ? { policyRule: request.policyRule } : {}),
      },
    };
  }

  /**
   * The runtime stores only completed assistant messages (it consumes the
   * model's text_delta stream internally — no per-token events on the trail),
   * so assistant text arrives as a whole block. The cursor is seeded when the
   * stream connects: history is served by /api/history, this channel only
   * forwards NEW messages.
   */
  private async initialAssistantCount(from: string): Promise<number> {
    const sessionId = this.bindings.get(from);
    if (sessionId === undefined) return 0;
    try {
      const messages = await this.store.listMessages(sessionId);
      return messages.filter((m) => m.role === "assistant").length;
    } catch {
      return 0;
    }
  }

  private async pushAssistantText(conn: SseConnection, sessionId: SessionId): Promise<void> {
    const messages = await this.store.listMessages(sessionId);
    const assistants = messages.filter((m): m is Message & { role: "assistant" } => m.role === "assistant");
    while (conn.assistantCount < assistants.length) {
      const message = assistants[conn.assistantCount];
      if (message === undefined) break;
      conn.assistantCount += 1;
      if (conn.closed) return;
      this.writeFrame(conn, {
        type: "assistant_text",
        messageId: message.id,
        turnId: message.turnId,
        text: message.content,
      });
    }
  }

  // --- plumbing ---------------------------------------------------------------

  /**
   * Messages are delivered strictly one at a time so the pendingFrom
   * correlation in SessionBindings is exact: the session created while this
   * message is being processed belongs to this sender.
   */
  private deliver(msg: ChannelMessage): Promise<void> {
    const previous = this.pendingDeliveries.at(-1);
    const run = previous === undefined ? this.deliverOne(msg) : previous.then(() => this.deliverOne(msg));
    // Keep only the tail, swallowing rejections: one failed delivery must
    // never block the next (the caller still sees the rejection via `run`).
    // P14-6: the swallowed tail rejection is reported, never silent.
    this.pendingDeliveries.length = 0;
    this.pendingDeliveries.push(
      run.catch((err) => {
        process.stderr.write(`[degraded] web.deliver: ${err instanceof Error ? err.message : String(err)}\n`);
        return undefined;
      }),
    );
    return run;
  }

  private async deliverOne(msg: ChannelMessage): Promise<void> {
    this.bindings.pendingFrom = msg.from;
    try {
      await this.adapter.deliver(msg);
    } finally {
      this.bindings.pendingFrom = undefined;
    }
  }

  private writeFrame(conn: SseConnection, frame: unknown): void {
    if (conn.closed) return;
    try {
      conn.res.write(`data: ${JSON.stringify(frame)}\n\n`);
    } catch {
      this.closeConnection(conn);
    }
  }

  private closeConnection(conn: SseConnection): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.pollTimer !== undefined) clearInterval(conn.pollTimer);
    if (conn.keepaliveTimer !== undefined) clearInterval(conn.keepaliveTimer);
    this.connections.delete(conn);
    if (conn.sink !== undefined) this.adapter.unregister(conn.from, conn.sink);
    try {
      conn.res.end();
    } catch (err) {
      // P14-6: already closed by the client — reported, never silent.
      process.stderr.write(`[degraded] web.conn-end: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  /** Static assets are cached in memory after the first read. */
  private async serveStatic(res: ServerResponse, name: StaticFile): Promise<void> {
    const cached = this.staticCache.get(name);
    if (cached !== undefined) {
      res.writeHead(200, {
        "Content-Type": cached.contentType,
        "Cache-Control": "no-cache", // development convenience: always fresh
      });
      res.end(cached.body);
      return;
    }
    let body: Buffer;
    try {
      let current = this.staticDir;
      for (const part of name.split("/")) { current = join(current, part); if ((await lstat(current)).isSymbolicLink()) throw new Error("Static symlink rejected"); }
      body = await readFile(join(this.staticDir, name));
    } catch {
      this.json(res, 404, { ok: false, error: "not found" });
      return;
    }
    const entry = { contentType: STATIC_FILES[name]!.contentType, body };
    this.staticCache.set(name, entry);
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Cache-Control": "no-cache", // development convenience: always fresh
    });
    res.end(entry.body);
  }

  private async readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") throw new HttpError(415, "expected application/json");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
      chunks.push(buf);
    }
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HttpError(400, "expected a JSON object");
      return parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "invalid JSON body");
    }
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": res.getHeader("Cache-Control") ?? "no-cache" });
    res.end(payload);
  }
}
