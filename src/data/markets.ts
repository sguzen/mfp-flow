import snapshot from "./markets.snapshot.json";
import type { SessionSpec } from "../analytics/session";
import { UPSTREAM_MARKETS_URL, normaliseBase, relayMarketsUrl } from "./endpoints";

export interface Market {
  market_id: string;
  provider: string;
  /** display label */
  symbol: string;
  /** stream symbol */
  coin: string;
  size_decimals: number;
  max_leverage?: number;
}

export interface MarketList {
  markets: Market[];
  source: "live" | "snapshot";
  note?: string;
}

function parse(data: any): Market[] {
  const arr = Array.isArray(data) ? data : data?.data;
  if (!Array.isArray(arr)) throw new Error("unexpected /v1/markets shape");
  return arr
    .filter((m: any) => m && typeof m.coin === "string" && typeof m.provider === "string")
    .map((m: any) => ({
      market_id: String(m.market_id ?? `${m.provider}|${m.coin}`),
      provider: m.provider,
      symbol: String(m.symbol ?? m.coin),
      coin: m.coin,
      size_decimals: Number(m.size_decimals ?? 3),
      max_leverage: m.max_leverage,
    }));
}

export interface LoadMarketsOptions {
  /**
   * A relay base URL. Required in a browser: `GET /v1/markets` needs no key,
   * but its only `Access-Control-Allow-Origin` is MFP's docs origin, so a page
   * anywhere else cannot read the answer. With no relay the browser does not
   * even try — a request known to fail is noise in the console, not a check.
   *
   * Node has no same-origin policy, so leaving this empty there reads MFP
   * directly, which is what the recorder and the MCP server do.
   */
  relay?: string;
  timeoutMs?: number;
}

/**
 * The market list, live where it can be read and from the bundled snapshot
 * otherwise (`npm run markets` refreshes it). A stale market list is a far
 * smaller problem than no app, so a failure here is never fatal — it comes
 * back as a `note` for the panel to show.
 */
export async function loadMarkets(opts: LoadMarketsOptions = {}): Promise<MarketList> {
  const relay = normaliseBase(opts.relay ?? "");
  const inBrowser = typeof window !== "undefined";
  const url = relay ? relayMarketsUrl(relay) : inBrowser ? "" : UPSTREAM_MARKETS_URL;
  const fallback = (note: string): MarketList => ({ markets: sortMarkets(parse(snapshot)), source: "snapshot", note });

  if (!url)
    return fallback(
      "No relay configured, and MFP only offers the market list to its own docs origin — using the bundled snapshot. Set a relay URL in Display to read the live list.",
    );

  try {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => ctl?.abort(), opts.timeoutMs ?? 6000);
    const res = await fetch(url, { signal: ctl?.signal, credentials: "omit" });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = parse(await res.json());
    if (list.length) return { markets: sortMarkets(list), source: "live" };
    throw new Error("empty market list");
  } catch (e) {
    const why = (e as Error).name === "AbortError" ? "timed out" : (e as Error).message || "blocked";
    return fallback(
      relay
        ? `Live market list unavailable from the relay (${why}); using the bundled snapshot.`
        : `Live market list unavailable (${why}); using the bundled snapshot.`,
    );
  }
}

export const FEATURED = ["binance|BTCUSDT", "binance|ETHUSDT", "hyperliquid|xyz:XYZ100", "hyperliquid|xyz:GOLD", "hyperliquid|xyz:SP500", "binance|SOLUSDT"];

function sortMarkets(ms: Market[]): Market[] {
  const rank = (m: Market) => {
    const i = FEATURED.indexOf(m.market_id);
    return i >= 0 ? i : 100;
  };
  return [...ms].sort((a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol));
}

/** Friendly names for HL "xyz" TradFi perps. */
export const ALIASES: Record<string, string> = {
  "xyz:XYZ100": "NAS100",
  "xyz:SP500": "S&P 500",
  "xyz:GOLD": "Gold",
  "xyz:SILVER": "Silver",
  "xyz:BRENTOIL": "Brent",
  "xyz:JP225": "Nikkei 225",
};

export function marketLabel(m: Market): string {
  const alias = ALIASES[m.coin];
  return alias && alias.toUpperCase() !== m.symbol.toUpperCase() ? `${m.symbol} (${alias})` : m.symbol;
}

/** TradFi-style markets (HL "xyz:" perps on indices, metals, energy, stocks, FX). */
export function isTradFi(m: Market): boolean {
  return m.coin.startsWith("xyz:");
}

export function defaultSession(m: Market): SessionSpec {
  return isTradFi(m) ? { mode: "ny18" } : { mode: "utc" };
}

export const DEFAULT_MARKET_ID = "binance|BTCUSDT";
