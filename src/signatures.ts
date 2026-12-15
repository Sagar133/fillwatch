import type { Hex } from "viem";

/**
 * Fallback names for error selectors we don't ship an ABI for (pool and token contracts).
 * Results come from public signature databases, so they are treated as hints: a selector
 * can collide, and we prefer entries the database says match verified contract source.
 */
const ENDPOINTS = [
  "https://api.4byte.sourcify.dev/signature-database/v1/lookup",
  "https://api.openchain.xyz/signature-database/v1/lookup",
];

const cache = new Map<string, string | null>();

export async function lookupSelectors(selectors: Hex[]): Promise<Map<string, string>> {
  const want = [...new Set(selectors.map((s) => s.toLowerCase()))].filter((s) => /^0x[0-9a-f]{8}$/.test(s) && !cache.has(s));
  if (want.length) {
    for (const base of ENDPOINTS) {
      try {
        const res = await fetch(`${base}?function=${want.join(",")}&filter=true`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const body = (await res.json()) as any;
        for (const sel of want) {
          const hits: { name: string; hasVerifiedContract?: boolean }[] = body?.result?.function?.[sel] ?? [];
          const best = hits.find((h) => h.hasVerifiedContract) ?? hits[0];
          // Only accept something that looks like a signature: name(types)
          cache.set(sel, best && /^[A-Za-z_$][\w$]*\([\w,\[\]() ]*\)$/.test(best.name) ? best.name : null);
        }
        break;
      } catch {
        /* try the next database */
      }
    }
  }
  const out = new Map<string, string>();
  for (const s of selectors) {
    const v = cache.get(s.toLowerCase());
    if (v) out.set(s.toLowerCase(), v);
  }
  return out;
}
