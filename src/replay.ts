import { encodeFunctionData, maxUint256, type Address, type Hex, type PublicClient } from "viem";
import entryAbi from "./abi/settlerEntry.json" with { type: "json" };
import ahAbi from "./abi/allowanceHolder.json" with { type: "json" };
import type { DecodedTrade } from "./decode.js";
import { decodeRevert, type DecodedRevert } from "./errors.js";

export type ReplayResult =
  | { outcome: "success"; gasUsed?: bigint }
  | { outcome: "revert"; data: Hex; revert: DecodedRevert }
  | { outcome: "rpc-error"; message: string };

type Call = { from: Address; to: Address; input: Hex; value: bigint; gas: bigint };

/** Pull revert bytes out of a viem error chain, telling a revert apart from an RPC failure. */
export function revertDataOf(e: any): { reverted: boolean; data: Hex } {
  const withData = e?.walk?.((x: any) => typeof x?.data === "string" && x.data.startsWith("0x"));
  if (withData) return { reverted: true, data: withData.data as Hex };
  const nested = e?.walk?.((x: any) => typeof x?.data?.data === "string");
  if (nested) return { reverted: true, data: nested.data.data as Hex };
  const msg = String(e?.details ?? e?.shortMessage ?? e?.message ?? "");
  if (/execution reverted|revert/i.test(msg)) return { reverted: true, data: "0x" };
  return { reverted: false, data: "0x" };
}

/**
 * Where to replay: on top of the parent block's state, but with the failed transaction's own
 * block number and timestamp. Without the timestamp override, anything time-dependent (permit
 * and quote deadlines) would be checked 12 seconds early and look valid.
 */
export type ReplayPoint = { parentBlock: bigint; number: bigint; timestamp: bigint };

export async function replay(client: PublicClient, call: Call, at: ReplayPoint, gas = call.gas): Promise<ReplayResult> {
  try {
    await client.call({
      account: call.from,
      to: call.to,
      data: call.input,
      value: call.value,
      gas,
      blockNumber: at.parentBlock,
      blockOverrides: { number: at.number, time: at.timestamp },
    });
    return { outcome: "success" };
  } catch (e: any) {
    const { reverted, data } = revertDataOf(e);
    if (!reverted) return { outcome: "rpc-error", message: String(e?.shortMessage ?? e?.message).split("\n")[0] };
    return { outcome: "revert", data, revert: decodeRevert(data) };
  }
}

/**
 * Re-encode the same trade with a different `minAmountOut`. Setting it to 2^256-1 makes Settler's
 * final check fail with TooMuchSlippage(token, expected, actual), which reports exactly how much
 * the route would have delivered. That turns a replay into a quote of the same route.
 * Not possible for meta-transactions: the taker's signature covers the slippage struct.
 */
export function withMinAmountOut(trade: DecodedTrade, call: Call, minAmountOut: bigint): Call | null {
  if (trade.entry === "Settler.executeMetaTxn" || trade.entry === "Settler.executeWithPermit") return null;
  const slippage = { ...trade.slippage, minAmountOut };
  const inner = encodeFunctionData({
    abi: entryAbi as any,
    functionName: "execute",
    args: [slippage, trade.actions.map((a) => a.raw), trade.zid],
  });
  if (trade.entry === "Settler.execute") return { ...call, input: inner };
  const ah = trade.allowanceHolder!;
  const input = encodeFunctionData({
    abi: ahAbi as any,
    functionName: "exec",
    args: [ah.operator, ah.token, ah.amount, trade.settler, inner],
  });
  return { ...call, input };
}

/** What would this exact route have delivered at the start of the block? */
export async function achievableOutput(client: PublicClient, trade: DecodedTrade, call: Call, at: ReplayPoint) {
  const probe = withMinAmountOut(trade, call, maxUint256);
  if (!probe) return null;
  const r = await replay(client, probe, at, call.gas * 2n);
  if (r.outcome === "revert" && r.revert.kind === "custom" && r.revert.name === "TooMuchSlippage") return r.revert.args.actual as bigint;
  return null;
}
