import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import type { Hex } from "viem";
import { CHAINS, UnsupportedChainError } from "./chains.js";
import { explain, NotZeroExTradeError, TxNotFoundError, type Explanation } from "./explain.js";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

/**
 * Explanations of mined transactions never change, so they are cached. Concurrent requests for
 * the same transaction share one computation instead of each hitting the RPC (a support page
 * often gets the same hash pasted by several people at once).
 */
const CACHE_MAX = 2_000;
const cache = new Map<string, Explanation>();
const inflight = new Map<string, Promise<Explanation>>();

async function cachedExplain(chainId: number, hash: Hex): Promise<{ e: Explanation; cached: boolean }> {
  const key = `${chainId}:${hash.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit); // refresh LRU position
    return { e: hit, cached: true };
  }
  let p = inflight.get(key);
  if (!p) {
    p = explain(chainId, hash).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  const e = await p;
  cache.set(key, e);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return { e, cached: false };
}

/** Per-IP token bucket: the default RPCs are shared public endpoints, so keep usage polite. */
const RATE = { capacity: 20, refillPerSec: 0.5 };
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string): boolean {
  const now = Date.now() / 1000;
  const b = buckets.get(ip) ?? { tokens: RATE.capacity, at: now };
  b.tokens = Math.min(RATE.capacity, b.tokens + (now - b.at) * RATE.refillPerSec);
  b.at = now;
  buckets.set(ip, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

export const app = new Hono();

app.get("/healthz", (c) => c.json({ ok: true }));

app.get("/v1/chains", (c) =>
  c.json(Object.entries(CHAINS).map(([id, cfg]) => ({ chainId: Number(id), name: cfg.chain.name, explorer: cfg.explorer }))),
);

app.get("/v1/explain/:chainId/:hash", async (c) => {
  const chainId = Number(c.req.param("chainId"));
  const hash = c.req.param("hash");
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return c.json({ error: "invalid_hash", message: "expected a 0x-prefixed 32-byte transaction hash" }, 400);
  if (!CHAINS[chainId]) return c.json({ error: "unsupported_chain", message: new UnsupportedChainError(chainId).message }, 400);

  const ip = c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
  const key = `${chainId}:${hash.toLowerCase()}`;
  if (!cache.has(key) && !allow(ip)) return c.json({ error: "rate_limited", message: "too many requests; try again in a few seconds" }, 429);

  try {
    const { e, cached } = await cachedExplain(chainId, hash as Hex);
    return c.body(json(e), 200, {
      "content-type": "application/json",
      "x-cache": cached ? "hit" : "miss",
      "cache-control": "public, max-age=86400, immutable",
    });
  } catch (err: any) {
    if (err instanceof TxNotFoundError) return c.json({ error: "not_found", message: err.message }, 404);
    if (err instanceof NotZeroExTradeError) return c.json({ error: "not_a_0x_trade", message: err.message }, 422);
    console.error(`explain ${chainId}:${hash} failed:`, err?.shortMessage ?? err?.message);
    return c.json({ error: "upstream_error", message: "could not read chain data from the RPC; try again" }, 502);
  }
});

app.get("/openapi.json", (c) => c.body(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"), 200, { "content-type": "application/json" }));
app.use("/*", serveStatic({ root: "./public" }));

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8787);
  serve({ fetch: app.fetch, port }, () => console.log(`fillwatch listening on http://localhost:${port}`));
}
