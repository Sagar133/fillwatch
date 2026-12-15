#!/usr/bin/env node
/**
 *   npx tsx src/cli/explain.ts <txHash> [--chain 1] [--json]
 */
import { explain, renderText } from "../explain.js";

const args = process.argv.slice(2);
const hash = args.find((a) => /^0x[0-9a-fA-F]{64}$/.test(a));
const chainIdx = args.indexOf("--chain");
const chainId = chainIdx >= 0 ? Number(args[chainIdx + 1]) : 1;
if (!hash) {
  console.error("usage: fillwatch <txHash> [--chain <id>] [--json]");
  process.exit(2);
}
try {
  const e = await explain(chainId, hash as `0x${string}`);
  console.log(args.includes("--json") ? JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) : renderText(e));
} catch (err: any) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}
