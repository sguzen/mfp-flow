/**
 * mfp·flow relay — the server half of the browser's connection to MFP.
 *
 * MFP's market-data feed stopped being open (December 2026):
 *
 *   - the WebSocket wants `Authorization: Bearer <api key>` — a read-only key
 *     is enough — and refuses any handshake that does not negotiate
 *     permessage-deflate;
 *   - `GET /v1/markets` is still keyless, but its only
 *     `Access-Control-Allow-Origin` is MFP's own docs origin.
 *
 * A page can do neither, so a static site cannot reach MFP at all any more.
 * This relay holds the key, opens the upstream socket with the header and the
 * compression, and re-broadcasts to the browser with no auth and CORS of its
 * own. It proxies the market list the same way.
 *
 * The key never leaves this process: it is read from the environment and only
 * ever written into an upstream request header. Nothing reaches the browser
 * that the browser could not already see.
 *
 * **One upstream socket per browser client.** The wire protocol numbers
 * subscriptions and requests per connection, so sharing one upstream socket
 * across clients would mean rewriting ids in both directions and owning the
 * protocol forever. A proxy that stays a proxy is worth more than the saved
 * sockets; `maxClients` is the backstop for a relay anyone can reach.
 *
 * It is a proxy in the strict sense: frames pass through untouched, and so do
 * close codes, so the app's own `draining` handling and backoff still mean what
 * they meant when it talked to MFP directly.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket as WsSocket, type RawData } from "ws";
import { RELAY_MARKETS_PATH, RELAY_STREAM_PATH, UPSTREAM_MARKETS_URL, UPSTREAM_STREAM_URL } from "../src/data/endpoints.js";
import { openUpstream } from "../src/data/ws-node.js";

export interface RelayOptions {
  /** read-only MFP API key; without one the feed leg refuses, politely */
  apiKey: string;
  upstreamStreamUrl?: string;
  upstreamMarketsUrl?: string;
  /**
   * `Access-Control-Allow-Origin` for what this relay serves. `*` is the
   * default and is safe here: every response is public market data, and the
   * relay never accepts or forwards a cookie or an Authorization header from
   * the browser. Narrow it to your own page's origin if you would rather not
   * lend your key's bandwidth to strangers.
   */
  allowOrigin?: string;
  /** refuse further feed clients past this many, rather than fanning out forever */
  maxClients?: number;
  /** how long a market list is reused before asking MFP again */
  marketsCacheMs?: number;
  /** how long to wait for the upstream handshake before giving up */
  handshakeTimeoutMs?: number;
  log?: (...a: unknown[]) => void;
}

export interface RelayStats {
  /** true when a key is configured; false means the feed leg is refusing */
  keyed: boolean;
  clients: number;
  maxClients: number;
}

export interface Relay {
  /** handled the request (the market-list proxy, or its preflight)? */
  handle(req: IncomingMessage, res: ServerResponse): boolean;
  /** took over the upgrade (the feed)? */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  stats(): RelayStats;
  close(): void;
}

/** Close codes a server may actually send. Everything else becomes 1011. */
function sendableClose(code: number): number {
  if (code >= 3000 && code <= 4999) return code;
  if (code === 1000 || code === 1001 || (code >= 1007 && code <= 1011)) return code;
  // 1005/1006 are "no code" / "abnormal" and may not go on the wire; 1002 and
  // 1003 would blame the browser for something upstream did
  return 1011;
}

/**
 * Reason phrases for the statuses that can reach a refused upgrade. MFP's own
 * status is passed through, so 401 and 403 belong here as much as 502 does.
 */
const REASON: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  426: "Upgrade Required",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** A plain HTTP refusal written onto a socket that asked to be upgraded. */
function refuse(socket: Duplex, status: number, body: string, contentType = "application/json") {
  const head = [
    `HTTP/1.1 ${status} ${REASON[status] ?? "Error"}`,
    `content-type: ${contentType}`,
    `content-length: ${Buffer.byteLength(body)}`,
    "cache-control: no-store",
    "connection: close",
  ].join("\r\n");
  try {
    socket.write(`${head}\r\n\r\n${body}`);
  } catch {
    /* the browser hung up first */
  }
  socket.destroy();
}

const err = (code: string, message: string) => JSON.stringify({ error: { code, message } });

export function createRelay(opts: RelayOptions): Relay {
  const apiKey = opts.apiKey.trim();
  const streamUrl = opts.upstreamStreamUrl ?? UPSTREAM_STREAM_URL;
  const marketsUrl = opts.upstreamMarketsUrl ?? UPSTREAM_MARKETS_URL;
  const allowOrigin = opts.allowOrigin ?? "*";
  const maxClients = opts.maxClients ?? 32;
  const marketsCacheMs = opts.marketsCacheMs ?? 60_000;
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 15_000;
  const log = opts.log ?? (() => {});

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const clients = new Set<WsSocket>();
  let cache: { at: number; body: string } | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  const corsHeaders: Record<string, string> = {
    "access-control-allow-origin": allowOrigin,
    "cache-control": "no-store",
    vary: allowOrigin === "*" ? "accept-encoding" : "origin",
  };

  const json = (res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...corsHeaders, ...extra });
    res.end(body);
  };

  /**
   * The market list. MFP serves it without a key, so this adds nothing but a
   * CORS header and a short cache — a relay a few browsers share should not
   * turn every page load into an upstream request. A cached copy is also what
   * gets served when MFP is briefly unreachable, marked stale, because a
   * slightly old market list beats no market list.
   */
  async function refreshMarkets(res: ServerResponse) {
    try {
      const r = await fetch(marketsUrl, { headers: { accept: "application/json" } });
      const body = await r.text();
      if (!r.ok) {
        log(`markets: upstream HTTP ${r.status}`);
        return json(res, r.status, body || err("upstream_error", `MFP answered HTTP ${r.status}`));
      }
      cache = { at: Date.now(), body };
      json(res, 200, body);
    } catch (e) {
      const why = (e as Error).message || "unreachable";
      if (cache) {
        log(`markets: upstream failed (${why}); serving the cached list`);
        return json(res, 200, cache.body, { "x-mfp-relay-stale": "1" });
      }
      json(res, 502, err("upstream_unreachable", `Could not reach MFP's market list: ${why}`));
    }
  }

  function markets(res: ServerResponse) {
    if (cache && Date.now() - cache.at < marketsCacheMs) return json(res, 200, cache.body);
    // one upstream request at a time, however many browsers ask at once
    chain = chain.then(() => refreshMarkets(res)).catch(() => {});
  }

  /** Both sockets are live: pass frames through, and let either end close the pair. */
  function pipe(client: WsSocket, up: WsSocket) {
    clients.add(client);
    log(`client connected (${clients.size}/${maxClients})`);

    const forward = (to: WsSocket) => (data: RawData, isBinary: boolean) => {
      if (to.readyState === WsSocket.OPEN) to.send(data, { binary: isBinary });
    };
    client.on("message", forward(up));
    up.on("message", forward(client));

    let done = false;
    const bye = (other: WsSocket, code: number, reason: Buffer | string) => {
      if (done) return;
      done = true;
      clients.delete(client);
      try {
        other.close(sendableClose(code), String(reason).slice(0, 120));
      } catch {
        /* already gone */
      }
      // a peer that will not finish its closing handshake must not hold the
      // other half open
      const kill = setTimeout(() => {
        for (const s of [client, up])
          try {
            s.terminate();
          } catch {
            /* already gone */
          }
      }, 2_000);
      kill.unref?.();
      log(`client gone (${clients.size}/${maxClients})`);
    };

    client.on("close", (c, r) => bye(up, c, r));
    up.on("close", (c, r) => bye(client, c, r));
    client.on("error", (e) => {
      log("client error:", e.message);
      bye(up, 1011, "client error");
    });
    up.on("error", (e) => {
      log("upstream error:", e.message);
      bye(client, 1011, "upstream error");
    });
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    if (url.pathname !== RELAY_STREAM_PATH) return false;

    if (!apiKey) {
      refuse(socket, 503, err("relay_no_api_key", "This relay has no MFP_API_KEY, so it cannot open the feed. Set one — a read-only key is enough — and restart it."));
      return true;
    }
    if (clients.size >= maxClients) {
      refuse(socket, 503, err("relay_busy", `This relay is already carrying ${maxClients} clients.`));
      return true;
    }

    // the query string is forwarded untouched, so a parameter MFP adds later
    // keeps working without a change here
    const up = openUpstream(`${streamUrl}${url.search}`, apiKey);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      up.terminate();
      refuse(socket, 504, err("upstream_timeout", "MFP did not complete the WebSocket handshake in time."));
    }, handshakeTimeoutMs);

    // MFP refused the handshake: pass its own answer through, so a missing or
    // expired key says exactly that instead of looking like a network fault
    up.on("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const status = res.statusCode ?? 502;
        log(`upstream refused the handshake: HTTP ${status} ${body.slice(0, 200)}`);
        refuse(socket, status, body || err("upstream_error", `MFP answered HTTP ${status}`), String(res.headers["content-type"] ?? "application/json"));
      });
    });

    up.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      log("upstream handshake failed:", e.message);
      refuse(socket, 502, err("upstream_unreachable", `Could not reach MFP's feed: ${e.message}`));
    });

    up.on("open", () => {
      clearTimeout(timer);
      if (settled) {
        // the browser gave up while we were still connecting
        up.close(1000, "client gone");
        return;
      }
      settled = true;
      // the browser's socket opens only once MFP's has, so a refusal reaches
      // the page as a failed handshake rather than an instant silent close
      wss.handleUpgrade(req, socket, head, (client) => pipe(client, up));
    });

    socket.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      up.terminate();
    });

    return true;
  }

  function handle(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    if (url.pathname !== RELAY_MARKETS_PATH) return false;
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...corsHeaders, "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type" });
      res.end();
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      json(res, 405, err("method_not_allowed", "This relay is read-only."));
      return true;
    }
    markets(res);
    return true;
  }

  return {
    handle,
    upgrade,
    stats: () => ({ keyed: !!apiKey, clients: clients.size, maxClients }),
    close() {
      for (const c of clients)
        try {
          c.close(1001, "relay stopping");
        } catch {
          /* already gone */
        }
      clients.clear();
      wss.close();
    },
  };
}
