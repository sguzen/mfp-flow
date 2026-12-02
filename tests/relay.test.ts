/**
 * The relay against a stand-in for MFP.
 *
 * The point of these tests is the contract the browser depends on: the page
 * connects with no credentials at all, the key only ever appears on the
 * upstream leg, and MFP's own refusals arrive as themselves rather than as a
 * generic network fault. A fake upstream is used rather than MFP, so the suite
 * stays offline and deterministic.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket as WsClient, WebSocketServer } from "ws";
import { createRelay, type Relay } from "../relay/relay";

const MARKETS = { data: [{ coin: "BTCUSDT", provider: "binance", market_id: "binance|BTCUSDT", symbol: "BTC", size_decimals: 3 }] };

interface Upstream {
  streamUrl: string;
  marketsUrl: string;
  /** what the upstream saw on the last upgrade */
  seen: { authorization?: string; extensions?: string } | null;
  marketHits: number;
  /** sockets the fake MFP is holding */
  sockets: WsClient[];
  close(): Promise<void>;
}

/** A stand-in for MFP: Bearer-gated feed, CORS-locked market list. */
async function fakeUpstream(opts: { key?: string; marketsStatus?: number } = {}): Promise<Upstream> {
  const key = opts.key ?? "test-key";
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const state: Upstream = { streamUrl: "", marketsUrl: "", seen: null, marketHits: 0, sockets: [], close: async () => {} };

  const server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/markets")) {
      state.marketHits++;
      const status = opts.marketsStatus ?? 200;
      res.writeHead(status, {
        "content-type": "application/json",
        // the restriction the browser cannot get past, and the relay replaces
        "access-control-allow-origin": "https://docs.myfundedperpetuals.com",
      });
      return res.end(status === 200 ? JSON.stringify(MARKETS) : JSON.stringify({ error: { code: "boom" } }));
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket, head) => {
    state.seen = {
      authorization: req.headers.authorization,
      extensions: req.headers["sec-websocket-extensions"] as string | undefined,
    };
    if (req.headers.authorization !== `Bearer ${key}`) {
      const body = JSON.stringify({ error: { code: "api_key_required", message: "Send an API key as a Bearer token." } });
      socket.write(`HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.sockets.push(ws as unknown as WsClient);
      ws.on("message", (d) => ws.send(`echo:${d.toString()}`));
      ws.send(JSON.stringify({ op: "events", events: ["hello"] }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  state.streamUrl = `ws://127.0.0.1:${port}/v1/market-data`;
  state.marketsUrl = `http://127.0.0.1:${port}/v1/markets`;
  state.close = () =>
    new Promise((r) => {
      wss.close();
      server.close(() => r());
    });
  return state;
}

async function relayOn(relay: Relay): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    if (relay.handle(req, res)) return;
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (relay.upgrade(req, socket, head)) return;
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `127.0.0.1:${port}`,
    close: () =>
      new Promise((r) => {
        relay.close();
        server.close(() => r());
      }),
  };
}

const shut: Array<() => Promise<void>> = [];
const track = <T extends { close(): Promise<void> }>(x: T): T => {
  shut.push(() => x.close());
  return x;
};

afterEach(async () => {
  for (const f of shut.splice(0).reverse()) await f();
});

/** Resolves on open, rejects with the HTTP status when the handshake is refused. */
function connect(url: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(url);
    ws.on("open", () => resolve(ws));
    ws.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode, body: Buffer.concat(chunks).toString() })));
    });
    ws.on("error", (e) => reject(e));
  });
}

const nextMessage = (ws: WsClient): Promise<string> => new Promise((r) => ws.once("message", (d) => r(d.toString())));

describe("the feed leg", () => {
  it("lets an unauthenticated browser read the feed, and carries its frames upstream", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    // no Authorization, no cookie: exactly what a page can offer
    const ws = await connect(`ws://${relay.base}/v1/market-data`);
    expect(JSON.parse(await nextMessage(ws))).toEqual({ op: "events", events: ["hello"] });

    ws.send("subscribe");
    expect(await nextMessage(ws)).toBe("echo:subscribe");
    ws.close();
  });

  it("sends the key, and the compression MFP insists on, upstream only", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const ws = await connect(`ws://${relay.base}/v1/market-data`);
    await nextMessage(ws);
    expect(up.seen?.authorization).toBe("Bearer test-key");
    expect(up.seen?.extensions).toMatch(/permessage-deflate/);
    ws.close();
  });

  it("passes a refusal from MFP through as itself", async () => {
    const up = track(await fakeUpstream({ key: "the-real-key" }));
    const relay = track(await relayOn(createRelay({ apiKey: "a-stale-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const e = await connect(`ws://${relay.base}/v1/market-data`).then(
      () => null,
      (x) => x as Error & { status?: number; body?: string },
    );
    expect(e?.status).toBe(401);
    expect(e?.body).toContain("api_key_required");
  });

  it("says so when it has no key of its own, instead of failing obscurely", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const e = await connect(`ws://${relay.base}/v1/market-data`).then(
      () => null,
      (x) => x as Error & { status?: number; body?: string },
    );
    expect(e?.status).toBe(503);
    expect(e?.body).toContain("relay_no_api_key");
  });

  it("refuses past maxClients rather than fanning out forever", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", maxClients: 1, upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const first = await connect(`ws://${relay.base}/v1/market-data`);
    await nextMessage(first);
    const e = await connect(`ws://${relay.base}/v1/market-data`).then(
      () => null,
      (x) => x as Error & { status?: number; body?: string },
    );
    expect(e?.status).toBe(503);
    expect(e?.body).toContain("relay_busy");
    first.close();
  });

  it("passes an upstream close code through, so backoff still means something", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const ws = await connect(`ws://${relay.base}/v1/market-data`);
    await nextMessage(ws);
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    up.sockets[0].close(4000, "draining");
    expect(await closed).toBe(4000);
  });

  it("leaves any other upgrade path alone", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    await expect(connect(`ws://${relay.base}/something-else`)).rejects.toThrow();
  });
});

describe("the market-list leg", () => {
  it("serves MFP's list with CORS a page can actually use", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const res = await fetch(`http://${relay.base}/v1/markets`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual(MARKETS);
  });

  it("honours a narrower allowed origin", async () => {
    const up = track(await fakeUpstream());
    const relay = track(
      await relayOn(createRelay({ apiKey: "test-key", allowOrigin: "https://sguzen.github.io", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })),
    );

    const res = await fetch(`http://${relay.base}/v1/markets`);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://sguzen.github.io");
    expect(res.headers.get("vary")).toBe("origin");
  });

  it("caches, so a shared relay does not re-ask MFP per page load", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    await fetch(`http://${relay.base}/v1/markets`);
    await fetch(`http://${relay.base}/v1/markets`);
    await fetch(`http://${relay.base}/v1/markets`);
    expect(up.marketHits).toBe(1);
  });

  it("re-asks once the cache has expired", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", marketsCacheMs: 0, upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    await fetch(`http://${relay.base}/v1/markets`);
    await fetch(`http://${relay.base}/v1/markets`);
    expect(up.marketHits).toBe(2);
  });

  it("serves the last good list when MFP goes away, and marks it stale", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", marketsCacheMs: 0, upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    expect((await fetch(`http://${relay.base}/v1/markets`)).status).toBe(200);
    await up.close();
    shut.length = 0; // already closed; the relay teardown below is the only one left
    shut.push(() => relay.close());

    const res = await fetch(`http://${relay.base}/v1/markets`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-mfp-relay-stale")).toBe("1");
    expect(await res.json()).toEqual(MARKETS);
  });

  it("passes an upstream error status through when it has nothing cached", async () => {
    const up = track(await fakeUpstream({ marketsStatus: 500 }));
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const res = await fetch(`http://${relay.base}/v1/markets`);
    expect(res.status).toBe(500);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("is read-only", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const res = await fetch(`http://${relay.base}/v1/markets`, { method: "POST" });
    expect(res.status).toBe(405);
  });

  it("answers a preflight", async () => {
    const up = track(await fakeUpstream());
    const relay = track(await relayOn(createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl })));

    const res = await fetch(`http://${relay.base}/v1/markets`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("stats", () => {
  it("reports whether a key is configured and who is connected", async () => {
    const up = track(await fakeUpstream());
    const r = createRelay({ apiKey: "test-key", upstreamStreamUrl: up.streamUrl, upstreamMarketsUrl: up.marketsUrl });
    const relay = track(await relayOn(r));
    expect(r.stats()).toEqual({ keyed: true, clients: 0, maxClients: 32 });

    const ws = await connect(`ws://${relay.base}/v1/market-data`);
    await nextMessage(ws);
    expect(r.stats().clients).toBe(1);
    ws.close();
  });

  it("is honest about a relay with no key", async () => {
    const r = createRelay({ apiKey: "  " });
    expect(r.stats().keyed).toBe(false);
    r.close();
  });
});
