/**
 * Where the market data comes from.
 *
 * MFP's feed stopped being open. As of December 2026:
 *
 *   - `wss://api-stream…/v1/market-data` answers `401 api_key_required` unless
 *     the handshake carries `Authorization: Bearer <api key>` (a read-only key
 *     is enough), and `400 compression_required` unless the handshake also
 *     negotiates permessage-deflate.
 *   - `GET /v1/markets` is still keyless, but it only sends
 *     `Access-Control-Allow-Origin: https://docs.myfundedperpetuals.com`.
 *
 * A browser can do neither: a `WebSocket` cannot set request headers, and a
 * page cannot read a cross-origin response that was not offered to its origin.
 * So the browser talks to a relay instead (see `relay/`), which holds the key
 * server-side and re-broadcasts the feed with no auth and CORS of its own.
 *
 * Node-side callers — the relay, the recorder, the MCP server, the smoke
 * script — can set headers themselves and go straight upstream with
 * `MFP_API_KEY`.
 *
 * Nothing in this file, and nothing in the browser bundle, reads a key. The
 * page is public: anything shipped to it is readable by anyone.
 */

export const UPSTREAM_STREAM_URL = "wss://api-stream.myfundedperpetuals.com/v1/market-data";
export const UPSTREAM_MARKETS_URL = "https://developers.myfundedperpetuals.com/v1/markets";

/** Paths a relay serves, kept here so both ends agree on them. */
export const RELAY_STREAM_PATH = "/v1/market-data";
export const RELAY_MARKETS_PATH = "/v1/markets";

/** Trim and drop trailing slashes, so `http://host:8787/` and `…:8787` agree. */
export function normaliseBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** `http:` -> `ws:`, `https:` -> `wss:`; anything else is left as written. */
export function relayStreamUrl(base: string): string {
  const b = normaliseBase(base);
  if (!b) return "";
  return `${b.replace(/^http(s?):/i, "ws$1:")}${RELAY_STREAM_PATH}`;
}

export function relayMarketsUrl(base: string): string {
  const b = normaliseBase(base);
  return b ? `${b}${RELAY_MARKETS_PATH}` : "";
}

/**
 * A relay baked in at build time (`VITE_MFP_RELAY=https://… npm run build`), so
 * a deployed page works with nothing typed in. A relay URL is not a secret —
 * the relay needs no auth from the browser. The *key* must never come this way.
 */
export function builtInRelay(): string {
  try {
    return normaliseBase(String(import.meta.env?.VITE_MFP_RELAY ?? ""));
  } catch {
    // not a Vite build (Node, or a test): there is no baked-in relay
    return "";
  }
}
