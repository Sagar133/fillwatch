import { getAddress, isAddressEqual, type Address, type Hex, type PublicClient } from "viem";

/** One frame of a geth `callTracer` trace. */
export type Frame = {
  type: string;
  from: Address;
  to: Address;
  input: Hex;
  output?: Hex;
  error?: string;
  revertReason?: string;
  gas?: Hex;
  gasUsed?: Hex;
  value?: Hex;
  calls?: Frame[];
};

export async function traceTransaction(client: PublicClient, hash: Hex, attempts = 3): Promise<Frame | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const root = await client.request({
        method: "debug_traceTransaction" as any,
        params: [hash, { tracer: "callTracer" }] as any,
      });
      if (root) return normalize(root as Frame);
    } catch (e: any) {
      // A node that doesn't serve traces says so; don't retry that. Rate limits are worth a retry.
      if (/does not exist|not available|not supported|not allowed|method not found/i.test(String(e?.details ?? e?.message))) break;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  return null; // callers fall back to replaying with eth_call
}

function normalize(f: Frame): Frame {
  return {
    ...f,
    from: getAddress(f.from),
    to: f.to ? getAddress(f.to) : f.to,
    calls: f.calls?.map(normalize),
  };
}

export type RootCause = {
  /** Frames from the transaction's top call down to the frame where the failure originated. */
  path: Frame[];
  origin: Frame;
  /**
   * True when every frame on the path re-raised its child's revert data unchanged. False when some
   * contract caught a failing call and raised its own error (for example Settler turning a pool
   * revert into its own error): then `origin` is that contract, and `cause` is the failed child.
   */
  bubbled: boolean;
  cause?: Frame;
};

/**
 * Walk down the call tree to the frame where the revert started.
 *
 * A reverted frame's revert is caused by its last failing child, because nothing after a revert
 * runs in that frame, unless the child's failure was caught (try/catch, or a low-level call whose
 * success flag is checked later). Earlier failing children were caught and are not the cause.
 * We follow the last failing child while it returns the same bytes as its parent: that is a plain
 * bubble-up. Where the bytes change, the parent raised its own error.
 */
export function findRootCause(root: Frame): RootCause | null {
  if (!root.error) return null;
  const path: Frame[] = [root];
  let cur = root;
  for (;;) {
    const failed = (cur.calls ?? []).filter((c) => c.error);
    const last = failed[failed.length - 1];
    if (!last) return { path, origin: cur, bubbled: true };
    const same = (last.output ?? "0x") === (cur.output ?? "0x");
    if (!same) return { path, origin: cur, bubbled: false, cause: last };
    path.push(last);
    cur = last;
  }
}

/** All frames in execution order (depth-first), with their depth. */
export function* walk(f: Frame, depth = 0): Generator<{ frame: Frame; depth: number }> {
  yield { frame: f, depth };
  for (const c of f.calls ?? []) yield* walk(c, depth + 1);
}

const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const word = (input: Hex, i: number) => `0x${input.slice(10 + 64 * i + 24, 10 + 64 * (i + 1))}` as Address;

/**
 * Did the taker's tokens leave their wallet? Looks for the frame that pulls them, whichever
 * flow was used: ERC-20 transferFrom(taker, …), AllowanceHolder.transferFrom(token, taker, …),
 * or Permit2.permit(Witness)TransferFrom with owner = taker.
 *
 * This is what makes pre-block state checks safe to use: a wallet that had no allowance before
 * the block may have approved earlier in the same block, and only the trace can tell.
 */
export function takerPull(root: Frame, taker: Address): "ok" | "failed" | "absent" {
  let seen: "ok" | "failed" | "absent" = "absent";
  for (const { frame: f } of walk(root)) {
    const sel = f.input.slice(0, 10);
    let pulls = false;
    if (sel === "0x23b872dd") pulls = isAddressEqual(word(f.input, 0), taker); // ERC20.transferFrom(from, to, amount)
    else if (sel === "0x15dacbea") pulls = isAddressEqual(word(f.input, 1), taker); // AllowanceHolder.transferFrom(token, owner, to, amount)
    else if (isAddressEqual(f.to, PERMIT2) && (sel === "0x30f28b7a" || sel === "0x137c29fe"))
      pulls = isAddressEqual(word(f.input, 6), taker); // owner follows the 4-word permit + 2-word transfer details
    if (!pulls) continue;
    if (f.error) return "failed";
    seen = "ok";
  }
  return seen;
}
