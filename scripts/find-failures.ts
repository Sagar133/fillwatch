/**
 * Scan recent blocks for reverted transactions that went into 0x AllowanceHolder or a 0x Settler.
 * Used to collect real-world fixtures for the test suite.
 *
 *   npx tsx scripts/find-failures.ts <chainId> <blocks> [limit]
 */
import { toFunctionSelector, type Hash } from "viem";
import { clientFor, ZEROEX } from "../src/chains.js";
import entryAbi from "../src/abi/settlerEntry.json" with { type: "json" };
import ahAbi from "../src/abi/allowanceHolder.json" with { type: "json" };

const chainId = Number(process.argv[2] ?? 8453);
const blocks = Number(process.argv[3] ?? 500);
const limit = Number(process.argv[4] ?? 20);

const selectors = new Set(
  [...entryAbi, ...ahAbi]
    .filter((x: any) => x.type === "function" && ["execute", "executeWithPermit", "executeMetaTxn", "exec"].includes(x.name))
    .map((f: any) => toFunctionSelector(f)),
);

const client = clientFor(chainId);
const head = await client.getBlockNumber();
let scanned = 0, reverted = 0, rpcErrors = 0;
const found: { hash: Hash; to: string; selector: string; block: bigint }[] = [];

const CONCURRENCY = 6;
let next = head;
async function worker() {
  while (next > head - BigInt(blocks) && found.length < limit) {
    const bn = next--;
    let receipts: any[];
    try {
      receipts = await client.request({ method: "eth_getBlockReceipts" as any, params: [`0x${bn.toString(16)}`] as any });
    } catch {
      rpcErrors++;
      continue;
    }
    scanned++;
    for (const r of receipts ?? []) {
      if (r.status !== "0x0" || !r.to) continue;
      reverted++;
      const tx = await client.getTransaction({ hash: r.transactionHash });
      const sel = tx.input.slice(0, 10);
      if (!selectors.has(sel as any)) continue;
      const via = r.to.toLowerCase() === ZEROEX.allowanceHolder.toLowerCase() ? "AllowanceHolder" : r.to;
      found.push({ hash: r.transactionHash, to: via, selector: sel, block: bn });
      console.log(JSON.stringify({ chainId, block: Number(bn), hash: r.transactionHash, to: via, selector: sel }));
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.error(`chain ${chainId}: scanned ${scanned} blocks below ${head}, ${reverted} reverted txs, ${rpcErrors} rpc errors, ${found.length} 0x failures`);
