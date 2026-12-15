/**
 * End-to-end against real mainnet transactions. Needs network access and an archive RPC with
 * tracing (the default public dRPC endpoint works, within its rate limits).
 *
 *   FILLWATCH_LIVE=1 npx vitest run test/live.test.ts
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { explain, NotZeroExTradeError } from "../src/explain.js";

const fixtures: { hash: `0x${string}`; chainId: number; expected: string | null }[] = JSON.parse(
  readFileSync(new URL("./fixtures/mainnet-failures.json", import.meta.url), "utf8"),
);

describe.runIf(process.env.FILLWATCH_LIVE)("real failed 0x trades", () => {
  for (const f of fixtures) {
    it(`${f.hash.slice(0, 10)} → ${f.expected ?? "not a 0x trade"}`, { timeout: 90_000 }, async () => {
      if (f.expected === null) {
        await expect(explain(f.chainId, f.hash)).rejects.toBeInstanceOf(NotZeroExTradeError);
        return;
      }
      const e = await explain(f.chainId, f.hash);
      expect(e.sources.trace, "trace unavailable (rate limited?)").toBe(true);
      expect(e.diagnosis?.code).toBe(f.expected);
    });
  }
});
