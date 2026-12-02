/**
 * npm run markets — refresh the bundled market list from MFP's REST API.
 *
 * `/v1/markets` needs no API key, but it only sends CORS headers for MFP's own
 * docs origin, so a browser anywhere else cannot read it. Node has no such
 * restriction, which is why this script can keep a snapshot the app falls back
 * to when it has no relay (see src/data/endpoints.ts).
 */
import { writeFile } from "node:fs/promises";
import { UPSTREAM_MARKETS_URL } from "../src/data/endpoints";

const res = await fetch(UPSTREAM_MARKETS_URL);
if (!res.ok) throw new Error(`GET ${UPSTREAM_MARKETS_URL} -> HTTP ${res.status}`);
const body = (await res.json()) as { data: unknown[] };
if (!Array.isArray(body.data) || body.data.length === 0) throw new Error("empty market list");
await writeFile(new URL("../src/data/markets.snapshot.json", import.meta.url), JSON.stringify(body, null, 1) + "\n");
console.log(`saved ${body.data.length} markets`);
