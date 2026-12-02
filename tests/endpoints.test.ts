import { describe, expect, it } from "vitest";
import { RELAY_MARKETS_PATH, RELAY_STREAM_PATH, builtInRelay, normaliseBase, relayMarketsUrl, relayStreamUrl } from "../src/data/endpoints";

describe("normaliseBase", () => {
  it("trims and drops trailing slashes", () => {
    expect(normaliseBase("  http://localhost:8787/// ")).toBe("http://localhost:8787");
    expect(normaliseBase("https://relay.example.com/")).toBe("https://relay.example.com");
    expect(normaliseBase("   ")).toBe("");
  });

  it("leaves a path on the base alone", () => {
    expect(normaliseBase("https://example.com/mfp/")).toBe("https://example.com/mfp");
  });
});

describe("relayStreamUrl", () => {
  it("upgrades the scheme and appends the feed path", () => {
    expect(relayStreamUrl("http://localhost:8787")).toBe(`ws://localhost:8787${RELAY_STREAM_PATH}`);
    expect(relayStreamUrl("https://relay.example.com")).toBe(`wss://relay.example.com${RELAY_STREAM_PATH}`);
  });

  it("keeps a ws:// base as written", () => {
    expect(relayStreamUrl("wss://relay.example.com/")).toBe(`wss://relay.example.com${RELAY_STREAM_PATH}`);
  });

  it("does not rewrite a scheme inside the host or path", () => {
    expect(relayStreamUrl("https://example.com/http:/x")).toBe(`wss://example.com/http:/x${RELAY_STREAM_PATH}`);
  });

  it("has nothing to build without a base", () => {
    expect(relayStreamUrl("")).toBe("");
    expect(relayStreamUrl("   ")).toBe("");
  });
});

describe("relayMarketsUrl", () => {
  it("appends the market-list path", () => {
    expect(relayMarketsUrl("http://localhost:8787/")).toBe(`http://localhost:8787${RELAY_MARKETS_PATH}`);
    expect(relayMarketsUrl("")).toBe("");
  });
});

describe("builtInRelay", () => {
  it("is empty outside a Vite build rather than throwing", () => {
    expect(builtInRelay()).toBe("");
  });
});
