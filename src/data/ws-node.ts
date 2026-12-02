/**
 * Node-only: open MFP's market-data socket the way MFP now requires.
 *
 * Two things a browser cannot do, which is the whole reason the relay exists:
 *
 *   - send the API key as `Authorization: Bearer …` — a `WebSocket` in a page
 *     has no way to set a request header (a read-only key is enough here);
 *   - negotiate permessage-deflate — browsers do offer it, but Node's own
 *     global `WebSocket` does not, and the feed answers `400
 *     compression_required` to a handshake without it. Hence `ws` rather than
 *     the built-in.
 *
 * Never import this from browser code: it pulls in `ws`, and a key belongs on a
 * server. The relay, the recorder, the MCP server and the smoke script are the
 * only callers.
 */
import WebSocket from "ws";
import type { Socket } from "./stream";

export class MissingApiKey extends Error {
  constructor() {
    super(
      "MFP_API_KEY is not set. MyFundedPerps' market-data feed now needs an API key; " +
        "a read-only key is enough. Create one in API Key Settings and export MFP_API_KEY.",
    );
    this.name = "MissingApiKey";
  }
}

/**
 * The key from the environment. `required` is the usual case: a process that
 * cannot connect should say why at startup rather than retry a 401 forever.
 */
export function apiKeyFromEnv(required = true): string {
  const key = (process.env.MFP_API_KEY ?? "").trim();
  if (!key && required) throw new MissingApiKey();
  return key;
}

export function openUpstream(url: string, apiKey: string): WebSocket {
  return new WebSocket(url, {
    headers: { authorization: `Bearer ${apiKey}` },
    perMessageDeflate: true,
    handshakeTimeout: 15_000,
  });
}

/**
 * A `StreamOptions.openSocket` that authenticates, for a `MarketStream` running
 * in Node against MFP directly.
 *
 * `ws` implements the browser event API (`onopen`/`onmessage`/`onclose`) and
 * hands text frames to `onmessage` as strings, which is exactly what
 * `MarketStream` reads — so the cast is honest, not a shim.
 */
export function authedSocket(apiKey: string): (url: string) => Socket {
  return (url) => openUpstream(url, apiKey) as unknown as Socket;
}
