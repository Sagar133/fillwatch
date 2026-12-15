import { decodeFunctionData, getAddress, isAddressEqual, maxUint256, parseAbi, toFunctionSelector, type Address, type Hex } from "viem";
import actionsAbi from "./abi/settlerActions.json" with { type: "json" };
import entryAbi from "./abi/settlerEntry.json" with { type: "json" };
import ahAbi from "./abi/allowanceHolder.json" with { type: "json" };
import { ZEROEX } from "./chains.js";

export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;

export type Action = { index: number; name: string; args: Record<string, unknown>; raw: Hex };

export type DecodedTrade = {
  /** How the trade entered 0x: through AllowanceHolder, or straight into a Settler. */
  entry: "AllowanceHolder.exec" | "Settler.execute" | "Settler.executeWithPermit" | "Settler.executeMetaTxn";
  /** The wallet whose tokens are sold. For meta-transactions this is not `tx.from`. */
  taker: Address;
  settler: Address;
  /** Allowance granted to AllowanceHolder for this transaction only (AllowanceHolder flow). */
  allowanceHolder?: { address: Address; operator: Address; token: Address; amount: bigint };
  slippage: { recipient: Address; buyToken: Address; minAmountOut: bigint };
  actions: Action[];
  /** Best guess at what is sold, from AllowanceHolder or the first permit-spending action. */
  sell?: { token: Address; amount: bigint; via: "AllowanceHolder" | "Permit2" | "native" };
  zid: Hex;
  /** Calldata that Solidity's strict ABI decoder rejects but Settler's lax decoder accepts. */
  nonStandardEncoding: boolean;
};

const ACTION_ABI = actionsAbi as any[];

function named(abiItem: any, args: readonly unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  abiItem.inputs.forEach((inp: any, i: number) => (out[inp.name || `arg${i}`] = args[i]));
  return out;
}

export function decodeAction(raw: Hex, index: number): Action {
  try {
    const { functionName, args } = decodeFunctionData({ abi: ACTION_ABI, data: raw });
    const item = ACTION_ABI.find((x) => x.type === "function" && x.name === functionName);
    return { index, name: functionName, args: named(item, args ?? []), raw };
  } catch {
    return { index, name: `unknown(${raw.slice(0, 10)})`, args: {}, raw };
  }
}

/**
 * Decode a transaction's calldata as a 0x trade. Returns null if it isn't one.
 * This is purely syntactic: whether `settler` is a genuine 0x deployment is checked
 * separately, onchain, against the Deployer registry (see evidence.ts).
 */
export function decodeTrade(tx: { from: Address; to: Address | null; input: Hex; value: bigint }): DecodedTrade | null {
  if (!tx.to) return null;
  let entry: DecodedTrade["entry"];
  let settler: Address = getAddress(tx.to);
  let settlerData: Hex = tx.input;
  let taker: Address = getAddress(tx.from);
  let allowanceHolder: DecodedTrade["allowanceHolder"];

  const isAH = [ZEROEX.allowanceHolder, ZEROEX.allowanceHolderOld].some((a) => isAddressEqual(a, tx.to!));
  if (isAH) {
    let d;
    try {
      d = decodeFunctionData({ abi: ahAbi as any, data: tx.input });
    } catch {
      return null;
    }
    if (d.functionName !== "exec") return null;
    const [operator, token, amount, target, data] = d.args as [Address, Address, bigint, Address, Hex];
    allowanceHolder = { address: getAddress(tx.to), operator, token, amount };
    settler = getAddress(target);
    settlerData = data;
    entry = "AllowanceHolder.exec";
  }

  let inner: { functionName: string; args: readonly unknown[] };
  let nonStandardEncoding = false;
  try {
    inner = decodeFunctionData({ abi: entryAbi as any, data: settlerData }) as any;
  } catch {
    const lax = decodeLikeSettler(settlerData);
    if (!lax) return null;
    inner = lax;
    nonStandardEncoding = true;
  }
  const a = inner.args as any[];
  if (!isAH) {
    entry = `Settler.${inner.functionName}` as DecodedTrade["entry"];
  } else if (inner.functionName !== "execute") {
    return null; // AllowanceHolder only forwards to taker-submitted `execute`
  }
  if (inner.functionName === "executeMetaTxn") taker = getAddress(a[3]);

  const slippage = a[0] as DecodedTrade["slippage"];
  const actions = (a[1] as Hex[]).map(decodeAction);
  const trade: DecodedTrade = {
    entry: entry!,
    taker,
    settler,
    allowanceHolder,
    slippage: { recipient: getAddress(slippage.recipient), buyToken: getAddress(slippage.buyToken), minAmountOut: slippage.minAmountOut },
    actions,
    zid: a[2] as Hex,
    nonStandardEncoding,
  };
  trade.sell = inferSell(trade, tx.value);
  return trade;
}

const EXECUTE = toFunctionSelector((entryAbi as any[]).find((x) => x.name === "execute"));

/**
 * Decode `execute(slippage, actions, zid)` the way Settler's CalldataDecoder does, which is laxer
 * than Solidity's: no bounds checks, offsets may be negative, and reads past the end of calldata
 * return zeros. Bots that hand-craft calldata rely on this (for example by declaring a 0xffff
 * length for an action that runs off the end). Strict decoders reject such calldata even though
 * Settler executes it, so we mirror Settler.
 */
export function decodeLikeSettler(data: Hex): { functionName: string; args: unknown[] } | null {
  if (data.slice(0, 10).toLowerCase() !== EXECUTE) return null;
  const buf = Buffer.from(data.slice(2), "hex");
  const load = (o: bigint): bigint => {
    let x = 0n;
    for (let i = 0n; i < 32n; i++) {
      const p = o + i;
      x = (x << 8n) | BigInt(p >= 0n && p < BigInt(buf.length) ? buf[Number(p)] : 0);
    }
    return x;
  };
  const signed = (x: bigint) => BigInt.asIntN(256, x);
  const head = 4n;
  const recipient = getAddress(`0x${load(head).toString(16).padStart(64, "0").slice(24)}`);
  const buyToken = getAddress(`0x${load(head + 32n).toString(16).padStart(64, "0").slice(24)}`);
  const minAmountOut = load(head + 64n);
  const arrayPtr = head + load(head + 96n); // points at the array length
  const zid = `0x${load(head + 128n).toString(16).padStart(64, "0")}` as Hex;
  const n = load(arrayPtr);
  if (n > 64n) return null;
  const dataOffset = arrayPtr + 32n;
  const actions: Hex[] = [];
  for (let i = 0n; i < n; i++) {
    const lenPtr = dataOffset + signed(load(dataOffset + 32n * i));
    const len = load(lenPtr);
    // Bytes past the end of calldata read as zero; keep what exists plus the zero padding an
    // ABI decoder needs, without allocating an absurd declared length.
    const start = lenPtr + 32n;
    const avail = BigInt(buf.length) - start;
    const take = len < avail ? len : avail < 0n ? 0n : avail;
    const bytes = Buffer.alloc(Number(take) + 256);
    buf.copy(bytes, 0, Number(start), Number(start + take));
    actions.push(`0x${bytes.subarray(0, Number(len < take + 256n ? len : take + 256n)).toString("hex")}` as Hex);
  }
  return { functionName: "execute", args: [{ recipient, buyToken, minAmountOut }, actions, zid] };
}

/** The taker's Permit2 permit, when the first action spends one (`permit`, or `takerPermit` for RFQ_VIP). */
export function takerPermit(t: DecodedTrade): { permitted: { token: Address; amount: bigint }; nonce: bigint; deadline: bigint } | undefined {
  const a = t.actions[0]?.args;
  return (a?.permit ?? a?.takerPermit) as any;
}

function inferSell(t: DecodedTrade, value: bigint): DecodedTrade["sell"] {
  if (t.allowanceHolder && t.allowanceHolder.amount > 0n && !isAddressEqual(t.allowanceHolder.token, NATIVE))
    return { token: getAddress(t.allowanceHolder.token), amount: t.allowanceHolder.amount, via: "AllowanceHolder" };
  const first = t.actions[0];
  const permit = takerPermit(t) as any;
  if (permit?.permitted) return { token: getAddress(permit.permitted.token), amount: permit.permitted.amount, via: "Permit2" };
  if (value > 0n) return { token: NATIVE, amount: value, via: "native" };
  return undefined;
}

/** Re-encode the same trade with a different minimum buy amount (used for counterfactual replays). */
export { maxUint256 };

export type Misuse = {
  operator: Address;
  token: Address;
  amount: bigint;
  target: Address;
  targetName: string;
  innerCall: string;
  /** Owner of the tokens the forwarded call tries to move, when that is not the sender. */
  victim?: Address;
};

const misuseAbi = parseAbi([
  "function transferFrom(address from, address to, uint160 amount, address token)",
  "function transferFrom(address from, address to, uint256 amount)",
]);

/** AllowanceHolder.exec whose target is not a Settler: never produced by the 0x API. */
export function decodeAllowanceHolderMisuse(tx: { from: Address; to: Address | null; input: Hex }): Misuse | null {
  if (!tx.to || ![ZEROEX.allowanceHolder, ZEROEX.allowanceHolderOld].some((a) => isAddressEqual(a, tx.to!))) return null;
  let d;
  try {
    d = decodeFunctionData({ abi: ahAbi as any, data: tx.input });
  } catch {
    return null;
  }
  if (d.functionName !== "exec") return null;
  const [operator, token, amount, target, data] = d.args as [Address, Address, bigint, Address, Hex];
  const targetName = isAddressEqual(target, ZEROEX.permit2) ? "Permit2" : target;
  let innerCall = `selector ${data.slice(0, 10)}`;
  let victim: Address | undefined;
  try {
    const inner = decodeFunctionData({ abi: misuseAbi, data });
    const args = inner.args as readonly unknown[];
    const from = args[0] as Address;
    innerCall = `transferFrom(from=${from}, to=${args[1]}, amount=${args[2]}${args.length > 3 ? `, token=${args[3]}` : ""})`;
    if (!isAddressEqual(from, tx.from)) victim = getAddress(from);
  } catch {
    /* unknown inner call */
  }
  return { operator: getAddress(operator), token: getAddress(token), amount, target: getAddress(target), targetName, innerCall, victim };
}
