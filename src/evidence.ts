import { erc20Abi, getAddress, isAddressEqual, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { ZEROEX } from "./chains.js";
import { NATIVE, takerPermit, type DecodedTrade } from "./decode.js";

const deployerAbi = parseAbi([
  "function deployInfo(address instance) view returns (uint128 feature, uint32 nonce)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function prev(uint128 feature) view returns (address)",
]);
const permit2Abi = parseAbi(["function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)"]);

export const FEATURES: Record<string, string> = {
  "2": "taker-submitted",
  "3": "meta-transaction",
  "4": "intents",
  "5": "bridge",
};

export type TokenInfo = { address: Address; symbol: string; decimals: number };

export type SettlerIdentity =
  | { genuine: false }
  | { genuine: true; feature: number; flavor: string; nonce: number; status: "current" | "previous (dwell period)" | "retired" };

/** Facts about the world just before the failed transaction's block. */
export type Evidence = {
  block: { number: bigint; timestamp: bigint; txIndex: number; txsBefore: number };
  /** Hashes of the taker's own transactions that ran earlier in the same block. */
  takerEarlierInBlock: Hex[];
  parentBlock: bigint;
  settler: SettlerIdentity;
  taker: { address: Address; code: Hex | undefined; eip7702Delegate?: Address };
  tokens: Record<string, TokenInfo>;
  sell?: {
    balance: bigint;
    /** Allowance the taker had granted to the spender this flow pulls through. */
    allowance?: { spender: Address; spenderName: "AllowanceHolder" | "Permit2"; amount: bigint };
  };
  nativeBalance: bigint;
  /** For permit-based trades: was the taker's Permit2 nonce already spent before this block? */
  permitNonceSpent?: boolean;
  permitDeadline?: bigint;
};

export async function tokenInfo(client: PublicClient, address: Address): Promise<TokenInfo> {
  if (isAddressEqual(address, NATIVE)) return { address, symbol: client.chain?.nativeCurrency.symbol ?? "ETH", decimals: 18 };
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" }).catch(() => short(address)),
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
  ]);
  return { address, symbol: String(symbol), decimals: Number(decimals) };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export async function identifySettler(client: PublicClient, settler: Address, blockNumber: bigint): Promise<SettlerIdentity> {
  const at = { address: ZEROEX.deployer, abi: deployerAbi, blockNumber } as const;
  let feature: bigint, nonce: number;
  try {
    [feature, nonce] = await client.readContract({ ...at, functionName: "deployInfo", args: [settler] });
  } catch {
    return { genuine: false };
  }
  const [current, previous] = await Promise.all([
    client.readContract({ ...at, functionName: "ownerOf", args: [feature] }).catch(() => null),
    client.readContract({ ...at, functionName: "prev", args: [feature] }).catch(() => null),
  ]);
  const status =
    current && isAddressEqual(current, settler) ? "current" : previous && isAddressEqual(previous, settler) ? "previous (dwell period)" : "retired";
  return { genuine: true, feature: Number(feature), flavor: FEATURES[feature.toString()] ?? `feature ${feature}`, nonce, status };
}

export async function gatherEvidence(
  client: PublicClient,
  trade: DecodedTrade,
  tx: { blockNumber: bigint; transactionIndex: number },
): Promise<Evidence> {
  const parentBlock = tx.blockNumber - 1n;
  const at = { blockNumber: parentBlock } as const;

  const tokenAddrs = new Set<Address>([trade.slippage.buyToken]);
  if (trade.sell) tokenAddrs.add(trade.sell.token);

  const [block, code, nativeBalance, settler, tokenList] = await Promise.all([
    client.getBlock({ blockNumber: tx.blockNumber, includeTransactions: true }),
    client.getCode({ address: trade.taker, ...at }),
    client.getBalance({ address: trade.taker, ...at }),
    identifySettler(client, trade.settler, tx.blockNumber),
    Promise.all([...tokenAddrs].map((a) => tokenInfo(client, a))),
  ]);

  const ev: Evidence = {
    block: { number: tx.blockNumber, timestamp: block.timestamp, txIndex: tx.transactionIndex, txsBefore: tx.transactionIndex },
    parentBlock,
    takerEarlierInBlock: block.transactions
      .filter((t) => t.transactionIndex < tx.transactionIndex && isAddressEqual(t.from, trade.taker))
      .map((t) => t.hash),
    settler,
    taker: { address: trade.taker, code },
    tokens: Object.fromEntries(tokenList.map((t) => [t.address.toLowerCase(), t])),
    nativeBalance,
  };

  // EIP-7702: delegated EOAs carry code 0xef0100 || delegate. Permit2 then validates their
  // signatures with ERC-1271 against the delegate's code instead of ecrecover.
  if (code && code.toLowerCase().startsWith("0xef0100") && code.length === 2 + 46) {
    ev.taker.eip7702Delegate = getAddress(`0x${code.slice(8)}`);
  }

  if (trade.sell && !isAddressEqual(trade.sell.token, NATIVE)) {
    const token = trade.sell.token;
    const spender = trade.sell.via === "AllowanceHolder" ? trade.allowanceHolder!.address : (ZEROEX.permit2 as Address);
    const [balance, allowance] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [trade.taker], ...at }).catch(() => 0n),
      client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [trade.taker, spender], ...at }).catch(() => 0n),
    ]);
    ev.sell = {
      balance,
      allowance: { spender, spenderName: trade.sell.via === "AllowanceHolder" ? "AllowanceHolder" : "Permit2", amount: allowance },
    };
  }

  const permit = takerPermit(trade);
  if (trade.sell?.via === "Permit2" && permit) {
    ev.permitDeadline = permit.deadline;
    const word = await client
      .readContract({ address: ZEROEX.permit2, abi: permit2Abi, functionName: "nonceBitmap", args: [trade.taker, permit.nonce >> 8n], ...at })
      .catch(() => null);
    if (word !== null) ev.permitNonceSpent = ((word >> (permit.nonce & 0xffn)) & 1n) === 1n;
  }

  return ev;
}
