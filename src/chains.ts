import { createPublicClient, fallback, http, type Chain, type PublicClient } from "viem";
import { arbitrum, base, bsc, mainnet, optimism, polygon } from "viem/chains";

/** Addresses that are the same on every chain 0x Settler is deployed to. */
export const ZEROEX = {
  /** ERC-721-style registry: `ownerOf(feature)` is the current Settler, `deployInfo(addr)` authenticates one. */
  deployer: "0x00000000000004533Fe15556B1E086BB1A72cEae",
  /** AllowanceHolder on chains with transient storage (Cancun+). */
  allowanceHolder: "0x0000000000001fF3684f28c67538d4D072C22734",
  /** AllowanceHolder on chains without transient storage. */
  allowanceHolderOld: "0x0000000000005E88410CcDFaDe4a5EfaE4b49562",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
} as const;

export type ChainConfig = { chain: Chain; rpcs: string[]; explorer: string };

/**
 * The explainer needs an archive node (state at the parent block) and, for exact call trees,
 * `debug_traceTransaction`. dRPC's free public endpoints serve both; publicnode is a fallback
 * for recent blocks. Set FILLWATCH_RPC_<CHAINID> to put your own node first.
 */
export const CHAINS: Record<number, ChainConfig> = {
  1: { chain: mainnet, rpcs: ["https://eth.drpc.org", "https://ethereum-rpc.publicnode.com"], explorer: "https://etherscan.io" },
  8453: { chain: base, rpcs: ["https://base.drpc.org", "https://base-rpc.publicnode.com"], explorer: "https://basescan.org" },
  42161: { chain: arbitrum, rpcs: ["https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com"], explorer: "https://arbiscan.io" },
  10: { chain: optimism, rpcs: ["https://optimism.drpc.org", "https://optimism-rpc.publicnode.com"], explorer: "https://optimistic.etherscan.io" },
  137: { chain: polygon, rpcs: ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"], explorer: "https://polygonscan.com" },
  56: { chain: bsc, rpcs: ["https://bsc.drpc.org", "https://bsc-rpc.publicnode.com"], explorer: "https://bscscan.com" },
};

const clients = new Map<number, PublicClient>();

export function clientFor(chainId: number): PublicClient {
  const cfg = CHAINS[chainId];
  if (!cfg) throw new UnsupportedChainError(chainId);
  let c = clients.get(chainId);
  if (!c) {
    const custom = process.env[`FILLWATCH_RPC_${chainId}`];
    const urls = custom ? [custom, ...cfg.rpcs] : cfg.rpcs;
    c = createPublicClient({
      chain: cfg.chain,
      transport: fallback(
        urls.map((u) => http(u, { retryCount: 2, retryDelay: 500, timeout: 30_000 })),
        { rank: false },
      ),
    }) as PublicClient;
    clients.set(chainId, c);
  }
  return c;
}

export class UnsupportedChainError extends Error {
  constructor(public chainId: number) {
    super(`chain ${chainId} is not supported (supported: ${Object.keys(CHAINS).join(", ")})`);
  }
}
