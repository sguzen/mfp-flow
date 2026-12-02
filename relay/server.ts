/**
 * npm run relay — the relay on its own.
 *
 *   MFP_API_KEY=... npm run relay
 *   # -> http://127.0.0.1:8788  (/v1/market-data, /v1/markets, /health)
 *
 * Then paste that base URL into the app under **Display -> Relay URL**, or bake
 * it in at build time with `VITE_MFP_RELAY`. A relay URL is not a secret; the
 * key is, and it stays here.
 *
 * The recorder already serves the same two endpoints on its own port, so if you
 * run `npm run recorder` you do not need this as well — see `recorder/`.
 *
 * | Env var | Default | |
 * | - | - | - |
 * | `MFP_API_KEY` | — | required; a read-only key is enough |
 * | `MFP_RELAY_PORT` / `MFP_RELAY_HOST` | `8788` / `127.0.0.1` | loopback by default |
 * | `MFP_RELAY_ORIGIN` | `*` | `Access-Control-Allow-Origin` |
 * | `MFP_RELAY_MAX_CLIENTS` | `32` | concurrent feed clients |
 */
import { createServer } from "node:http";
import { MissingApiKey, apiKeyFromEnv } from "../src/data/ws-node.js";
import { createRelay } from "./relay.js";

const PORT = Number(process.env.MFP_RELAY_PORT ?? 8788);
// loopback by default: a relay carries your key's access, so exposing it is a
// decision to make on purpose
const HOST = process.env.MFP_RELAY_HOST ?? "127.0.0.1";

let apiKey: string;
try {
  apiKey = apiKeyFromEnv();
} catch (e) {
  if (!(e instanceof MissingApiKey)) throw e;
  console.error(e.message);
  process.exit(1);
}

const relay = createRelay({
  apiKey,
  allowOrigin: process.env.MFP_RELAY_ORIGIN,
  maxClients: process.env.MFP_RELAY_MAX_CLIENTS ? Number(process.env.MFP_RELAY_MAX_CLIENTS) : undefined,
  log: (...a) => console.log("[relay]", ...a),
});

const server = createServer((req, res) => {
  if (relay.handle(req, res)) return;
  if (req.url?.split("?")[0] === "/health") {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
    return res.end(JSON.stringify({ ok: true, ...relay.stats() }));
  }
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error: { code: "not_found", message: "This relay serves /v1/market-data, /v1/markets and /health." } }));
});

server.on("upgrade", (req, socket, head) => {
  if (relay.upgrade(req, socket, head)) return;
  socket.destroy();
});

server.on("error", (e: NodeJS.ErrnoException) => {
  // a port clash is the ordinary case here, and a stack trace helps nobody
  if (e.code === "EADDRINUSE") console.error(`port ${PORT} is already in use — set MFP_RELAY_PORT to another port.`);
  else console.error("http server error:", e.message);
  process.exit(1);
});

const shutdown = () => {
  console.log("\nstopping…");
  relay.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1_000);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, HOST, () => console.log(`http://${HOST}:${PORT}  (/v1/market-data, /v1/markets, /health)`));
