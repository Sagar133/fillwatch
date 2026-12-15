import { decodeFunctionData, formatUnits, isAddressEqual, parseAbi, type Address, type Hex } from "viem";
import { ZEROEX } from "./chains.js";
import { NATIVE, type DecodedTrade } from "./decode.js";
import { decodeRevert, describeRevert, type DecodedRevert } from "./errors.js";
import type { Evidence } from "./evidence.js";
import type { ReplayResult } from "./replay.js";
import type { Frame, RootCause } from "./trace.js";

export type Code =
  | "SLIPPAGE"
  | "TAKER_ALLOWANCE"
  | "TAKER_BALANCE"
  | "TAKER_PERMIT_REUSED"
  | "TAKER_PERMIT_EXPIRED"
  | "TAKER_SIGNATURE_EIP7702"
  | "TAKER_SIGNATURE_INVALID"
  | "RFQ_MAKER_FAILED"
  | "OUT_OF_GAS"
  | "NATIVE_VALUE"
  | "DEADLINE"
  | "VENUE_REVERTED"
  | "TOKEN_REVERTED"
  | "SETTLER_NOT_GENUINE"
  | "SETTLER_RETIRED"
  | "ALLOWANCE_HOLDER_MISUSE"
  | "UNKNOWN";

/** Whose problem it is decides who has to act: the integrator, the user, or nobody (retry). */
export type Party = "user" | "integrator" | "market" | "maker" | "token" | "attacker" | "unknown";

export type Diagnosis = {
  code: Code;
  party: Party;
  title: string;
  /** One or two plain-English sentences a support agent could paste to a user. */
  summary: string;
  /** What to change so the next attempt succeeds. */
  fix: string;
  confidence: "high" | "medium" | "low";
  /** Facts that support the diagnosis, each one checkable onchain. */
  evidence: string[];
  /** Index into `trade.actions` of the step that failed, when it can be told. */
  failedAction?: number;
};

export type Context = {
  trade: DecodedTrade;
  tx: { hash: Hex; gas: bigint; value: bigint; from: Address };
  gasUsed: bigint;
  rootCause: RootCause | null;
  /** Revert data at the top of the transaction (from the trace, or from a replay). */
  topRevert: DecodedRevert;
  evidence: Evidence;
  topOfBlock: ReplayResult;
  achievableAtTopOfBlock: bigint | null;
  extraGasReplay?: ReplayResult;
  /** From the trace: did the taker's sell tokens get pulled? Undefined without a trace. */
  takerPull?: "ok" | "failed" | "absent";
};

const permit2Abi = parseAbi([
  "struct TokenPermissions { address token; uint256 amount; }",
  "struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }",
  "struct SignatureTransferDetails { address to; uint256 requestedAmount; }",
  "function permitTransferFrom(PermitTransferFrom permit, SignatureTransferDetails transferDetails, address owner, bytes signature)",
  "function permitWitnessTransferFrom(PermitTransferFrom permit, SignatureTransferDetails transferDetails, address owner, bytes32 witness, string witnessTypeString, bytes signature)",
  "function transferFrom(address from, address to, uint160 amount, address token)",
]);

const ERC20_SELECTORS: Record<string, string> = {
  "0x23b872dd": "transferFrom",
  "0xa9059cbb": "transfer",
  "0x095ea7b3": "approve",
};

function fmt(amount: bigint, token: Address, ev: Evidence): string {
  const t = ev.tokens[token.toLowerCase()];
  if (amount >= 2n ** 255n) return `unlimited ${t?.symbol ?? ""}`.trim();
  if (amount === 0n) return `0 ${t?.symbol ?? ""}`.trim();
  if (!t) return `${amount} (raw units of ${token})`;
  const n = Number(formatUnits(amount, t.decimals));
  const s = n >= 1 ? n.toLocaleString("en-US", { maximumFractionDigits: 4 }) : n.toPrecision(4);
  return `${s} ${t.symbol}`;
}

const pct = (a: bigint, b: bigint) => (b === 0n ? "∞" : `${(Number(((a - b) * 1_000_000n) / b) / 10_000).toFixed(2)}%`);

const FUNDING_ACTIONS = /^(METATXN_)?TRANSFER_FROM$|^NATIVE_CHECK$|^POSITIVE_SLIPPAGE$|^CHECK_SLIPPAGE$/;

/**
 * Which step of the route was running when this frame failed? Matches the frame's address
 * against each action's raw bytes, so addresses nested inside SELECT candidates or venue
 * calldata count too. Funding steps (TRANSFER_FROM sends tokens straight to the first pool, so
 * they mention it) are only blamed for token transfers, never for a pool failure.
 */
function actionFor(trade: DecodedTrade, frames: Frame[], isTokenOp: boolean): number | undefined {
  for (const f of [...frames].reverse()) {
    const needle = f.to.slice(2).toLowerCase();
    const hits = trade.actions.filter((a) => a.raw.toLowerCase().includes(needle));
    const swap = hits.filter((a) => !FUNDING_ACTIONS.test(a.name));
    if (swap.length) return swap[swap.length - 1].index;
    if (isTokenOp && hits.length) return hits[0].index;
  }
  return undefined;
}

type Permit2Call = { fn: string; owner: Address; token: Address; amount: bigint; nonce?: bigint; deadline?: bigint };

function decodePermit2(f: Frame): Permit2Call | null {
  if (!isAddressEqual(f.to, ZEROEX.permit2)) return null;
  try {
    const d = decodeFunctionData({ abi: permit2Abi, data: f.input });
    if (d.functionName === "transferFrom") {
      const [from, , amount, token] = d.args as [Address, Address, bigint, Address];
      return { fn: d.functionName, owner: from, token, amount };
    }
    const [permit, , owner] = d.args as unknown as any[];
    return { fn: d.functionName, owner, token: permit.permitted.token, amount: permit.permitted.amount, nonce: permit.nonce, deadline: permit.deadline };
  } catch {
    return null;
  }
}

export function diagnose(c: Context): Diagnosis {
  const { trade, evidence: ev } = c;
  const facts: string[] = [];
  const origin = c.rootCause?.cause ?? c.rootCause?.origin;
  const originRevert = origin ? decodeRevert(origin.output) : c.topRevert;
  const R = c.topRevert;
  const isErr = (r: DecodedRevert, ...names: string[]) => r.kind === "custom" && names.includes(r.name);

  facts.push(c.rootCause ? `Top-level revert: ${describeRevert(R)}` : `No trace available. Replaying on the state before the block reverts with: ${describeRevert(R)}`);
  if (origin && c.rootCause && c.rootCause.path.length > 1)
    facts.push(`Failure started in a call to ${origin.to} (${origin.input.slice(0, 10)}): ${origin.error ?? "reverted"}${origin.output && origin.output !== "0x" ? `, ${describeRevert(originRevert)}` : ""}`);

  if (ev.takerEarlierInBlock.length)
    facts.push(`The taker sent ${ev.takerEarlierInBlock.length} other transaction(s) earlier in the same block (${ev.takerEarlierInBlock.join(", ")}), so state "before the block" understates what the trade saw (for example an approval made moments before).`);
  if (c.topOfBlock.outcome === "success")
    facts.push(`Replaying the same transaction at the start of block ${ev.block.number} succeeds, so something that ran earlier in the block (${ev.block.txsBefore} transactions came before it) changed the outcome.`);

  // --- Is this even 0x? ---------------------------------------------------------------------
  if (!ev.settler.genuine) {
    return {
      code: "SETTLER_NOT_GENUINE",
      party: "integrator",
      title: "Target is not a 0x Settler",
      summary: `The transaction calls ${trade.settler}, which the 0x Deployer registry does not know. It is not a genuine 0x Settler deployment.`,
      fix: "Only send transactions to the `transaction.to` returned by the 0x API, and check it against Deployer.ownerOf(feature) before signing.",
      confidence: "high",
      evidence: [...facts, `Deployer(${ZEROEX.deployer}).deployInfo(${trade.settler}) reverts`],
    };
  }
  facts.push(`Settler ${trade.settler} is a genuine 0x ${ev.settler.flavor} Settler (deployment #${ev.settler.nonce}), ${ev.settler.status} at that block.`);

  // --- Out of gas: decide first, since an OOG frame has no meaningful revert data ---------------
  const oogFrame = c.rootCause?.path.find((f) => /out of gas/i.test(f.error ?? "")) ?? (origin && /out of gas/i.test(origin.error ?? "") ? origin : undefined);
  const nearLimit = c.gasUsed * 100n >= c.tx.gas * 97n;
  if (oogFrame || (nearLimit && R.kind === "empty")) {
    if (c.extraGasReplay) facts.push(`With a higher gas limit the same call ${c.extraGasReplay.outcome === "success" ? "succeeds" : "still fails"} at the start of the block.`);
    facts.push(`Gas used ${c.gasUsed} of the ${c.tx.gas} limit (${(Number((c.gasUsed * 1000n) / c.tx.gas) / 10).toFixed(1)}%).`);
    return {
      code: "OUT_OF_GAS",
      party: "integrator",
      title: "Ran out of gas",
      summary: `The transaction used ${((Number(c.gasUsed) / Number(c.tx.gas)) * 100).toFixed(1)}% of its gas limit and ${oogFrame ? `a call to ${oogFrame.to} ran out of gas` : "reverted with no data at the limit"}.`,
      fix: "Use the `transaction.gas` from the 0x API quote unchanged (it already includes a buffer). If you estimate gas yourself, add at least 20% headroom; multi-hop and RFQ routes vary between quote and inclusion.",
      confidence: oogFrame ? "high" : "medium",
      evidence: facts,
    };
  }

  // --- Slippage -------------------------------------------------------------------------------
  if (isErr(R, "TooMuchSlippage")) {
    const a = (R as any).args;
    const short = (a.expected as bigint) - (a.actual as bigint);
    facts.push(`Minimum accepted: ${fmt(a.expected, a.token, ev)}; route delivered ${fmt(a.actual, a.token, ev)} (${pct(a.actual, a.expected)} vs. minimum).`);
    let summary = `The trade would have delivered ${fmt(a.actual, a.token, ev)}, short of the ${fmt(a.expected, a.token, ev)} minimum by ${fmt(short, a.token, ev)}.`;
    if (c.achievableAtTopOfBlock !== null) {
      const ok = c.achievableAtTopOfBlock >= (a.expected as bigint);
      facts.push(`Replaying the route at the start of the block delivers ${fmt(c.achievableAtTopOfBlock, a.token, ev)}${ok ? ", enough to pass" : ", already below the minimum"}.`);
      summary += ok
        ? " At the start of the block the same route would have passed, so a transaction earlier in the block moved the price (ordinary competition or a sandwich)."
        : " The price had already moved past the limit before the block began: the quote was stale by the time it landed.";
    }
    return {
      code: "SLIPPAGE",
      party: "market",
      title: "Price moved past the slippage limit",
      summary,
      fix: "Request a fresh quote and resubmit. If this pair fails often, raise `slippageBps` for it, submit through a private mempool (MEV protection) to avoid sandwiches, or reduce the time between quote and submission.",
      confidence: "high",
      evidence: facts,
    };
  }

  // --- Taker funding: allowance and balance ---------------------------------------------------
  // Pre-block state is only a hint. If the trace shows the taker's tokens were pulled, funding
  // was fine whatever the parent block said (the taker may have approved earlier in the block).
  if (c.takerPull === "ok") facts.push("The trace shows the taker's sell tokens were pulled successfully, so approval and balance were fine.");
  const fundingSuspect = c.takerPull === undefined ? ev.takerEarlierInBlock.length === 0 : c.takerPull === "failed";
  if (trade.sell && ev.sell && fundingSuspect) {
    const need = trade.sell.amount;
    const al = ev.sell.allowance;
    facts.push(`Taker sell-token balance before the block: ${fmt(ev.sell.balance, trade.sell.token, ev)}; needed ${fmt(need, trade.sell.token, ev)}.`);
    if (al) facts.push(`Taker allowance to ${al.spenderName} (${al.spender}) before the block: ${fmt(al.amount, trade.sell.token, ev)}.`);

    if (al && al.amount < need) {
      return {
        code: "TAKER_ALLOWANCE",
        party: "user",
        title: `Missing token approval for ${al.spenderName}`,
        summary: `The wallet had approved only ${fmt(al.amount, trade.sell.token, ev)} to ${al.spenderName}, but the trade sells ${fmt(need, trade.sell.token, ev)}. The token transfer was refused.`,
        fix: `Before sending the swap, check \`issues.allowance\` in the 0x API response and send an approval of ${trade.sell.via === "AllowanceHolder" ? "the sell token to AllowanceHolder" : "the sell token to Permit2"} (${al.spender}) first, then wait for it to confirm.`,
        confidence: c.takerPull === "failed" ? "high" : "medium",
        evidence: facts,
        failedAction: 0,
      };
    }
    if (ev.sell.balance < need) {
      return {
        code: "TAKER_BALANCE",
        party: "user",
        title: "Not enough sell token in the wallet",
        summary: `The wallet held ${fmt(ev.sell.balance, trade.sell.token, ev)} but the trade sells ${fmt(need, trade.sell.token, ev)}.`,
        fix: "Check `issues.balance` in the 0x API response before submitting, and requote if the balance changed (another transaction may have spent it first).",
        confidence: c.topOfBlock.outcome === "success" ? "medium" : "high",
        evidence: facts,
        failedAction: 0,
      };
    }
  }
  if (trade.sell?.via === "native" || c.tx.value > 0n) {
    if (isErr(R, "MsgValueMismatch", "Underpayment")) {
      return {
        code: "NATIVE_VALUE",
        party: "integrator",
        title: "Wrong amount of native token sent",
        summary: `Settler rejected the ${fmt(c.tx.value, NATIVE, ev)} sent with the transaction: ${describeRevert(R)}.`,
        fix: "Send exactly `transaction.value` from the quote. Don't add gas money to `value`, and requote rather than editing the amount.",
        confidence: "high",
        evidence: facts,
      };
    }
  }

  // --- Permit2: whose signature failed? -------------------------------------------------------
  const p2Frame = c.rootCause?.path.find((f) => isAddressEqual(f.to, ZEROEX.permit2));
  const p2 = p2Frame ? decodePermit2(p2Frame) : null;
  const permitErr = isErr(R, "InvalidNonce", "SignatureExpired", "InvalidSigner", "InvalidSignature", "InvalidContractSignature", "InvalidSignatureLength", "InvalidAmount");
  if (p2 || permitErr) {
    const owner = p2?.owner;
    const isTaker = owner ? isAddressEqual(owner, trade.taker) : trade.sell?.via === "Permit2";
    const name = R.kind === "custom" ? R.name : originRevert.kind === "custom" ? originRevert.name : "revert";
    if (owner) facts.push(`Permit2.${p2!.fn} for owner ${owner} (${isTaker ? "the taker" : "an RFQ market maker"}) failed with ${name}.`);
    if (name === "SignatureExpired" && p2?.deadline !== undefined)
      facts.push(`Signature deadline ${p2.deadline}; block timestamp ${ev.block.timestamp}, ${ev.block.timestamp - p2.deadline}s past it.`);

    if (!isTaker) {
      const rfq = trade.actions.find((a) => a.name.includes("RFQ"));
      return {
        code: "RFQ_MAKER_FAILED",
        party: "maker",
        title: "The market maker's RFQ order could not be filled",
        summary: `Part of this route was an RFQ order signed by a market maker (${owner}). Permit2 rejected the maker's side with ${name}${name === "InvalidNonce" ? ": the maker's order had already been filled or cancelled" : name === "SignatureExpired" ? ": the maker's quote expired before the transaction landed" : ""}. Nothing was wrong with the user's wallet.`,
        fix: "Requote. RFQ quotes are short-lived; if these failures cluster on one maker, report them with these tx hashes. Submitting sooner after quoting reduces them.",
        confidence: "high",
        evidence: facts,
        failedAction: rfq?.index,
      };
    }
    if (name === "InvalidNonce" || ev.permitNonceSpent) {
      if (ev.permitNonceSpent !== undefined) facts.push(`Taker's Permit2 nonce ${ev.permitNonceSpent ? "was already spent" : "was unspent"} before this block.`);
      return {
        code: "TAKER_PERMIT_REUSED",
        party: "integrator",
        title: "The Permit2 signature was already used",
        summary: "The user's Permit2 signature had already been spent, usually because the same signed quote was submitted twice (a retry, a double click, or a resubmission after a dropped transaction).",
        fix: "Treat a signed quote as single-use: after any submission attempt, fetch a new quote (new nonce) before retrying. De-duplicate submissions client-side.",
        confidence: "high",
        evidence: facts,
        failedAction: 0,
      };
    }
    if (name === "SignatureExpired") {
      const dl = ev.permitDeadline ?? p2?.deadline;
      if (dl !== undefined) facts.push(`Permit deadline ${dl}, block timestamp ${ev.block.timestamp} (${ev.block.timestamp - dl}s late).`);
      return {
        code: "TAKER_PERMIT_EXPIRED",
        party: "user",
        title: "The signed permit expired before inclusion",
        summary: `The user's Permit2 signature expired${dl !== undefined ? ` ${ev.block.timestamp - dl} seconds` : ""} before the transaction was included.`,
        fix: "Requote and sign again. If the user takes long to confirm in their wallet, quote right before signing, and use a gas price that gets included promptly.",
        confidence: "high",
        evidence: facts,
        failedAction: 0,
      };
    }
    if (ev.taker.eip7702Delegate) {
      facts.push(`Taker has EIP-7702 code delegating to ${ev.taker.eip7702Delegate}, so Permit2 verified the signature with ERC-1271 against that code rather than ecrecover.`);
      return {
        code: "TAKER_SIGNATURE_EIP7702",
        party: "integrator",
        title: "EIP-7702 smart account rejected the permit signature",
        summary: "The wallet is an EIP-7702 delegated account. Permit2 asked the account's delegate contract (ERC-1271) to approve the signature, and it said no. Plain EOA signatures are not accepted by every delegate.",
        fix: "For 7702 accounts, prefer the AllowanceHolder flow (an approval plus one call, no off-chain signature), or have the wallet produce an ERC-1271-valid signature for its delegate.",
        confidence: "high",
        evidence: facts,
        failedAction: 0,
      };
    }
    return {
      code: "TAKER_SIGNATURE_INVALID",
      party: "integrator",
      title: "Permit2 rejected the user's signature",
      summary: `Permit2 rejected the taker's signature with ${name}. The signed data does not match what was submitted, or the wrong account signed it.`,
      fix: "Sign exactly `permit2.eip712` from the quote with the taker's key, append the signature length and signature to `transaction.data` as the 0x docs describe, and do not modify the quote afterwards.",
      confidence: "medium",
      evidence: facts,
      failedAction: 0,
    };
  }

  // --- Deadlines checked by Settler itself (NATIVE_CHECK, AllowanceHolder flows) ----------------
  if (isErr(R, "SignatureExpired")) {
    const dl = (R as any).args.deadline as bigint;
    facts.push(`Deadline ${dl}, block timestamp ${ev.block.timestamp} (${ev.block.timestamp - dl}s late).`);
    return {
      code: "DEADLINE",
      party: "user",
      title: "The quote's deadline passed before inclusion",
      summary: `The transaction landed ${ev.block.timestamp - dl} seconds after the quote's deadline.`,
      fix: "Requote and resubmit promptly.",
      confidence: "high",
      evidence: facts,
    };
  }

  // --- Something lower down reverted: a token or a liquidity source ----------------------------
  if (origin && c.rootCause && c.rootCause.path.length > 1) {
    const sel = origin.input.slice(0, 10);
    const tokenOp = ERC20_SELECTORS[sel];
    const frames = [...c.rootCause.path, ...(c.rootCause.cause ? [c.rootCause.cause] : [])].filter((f) => !isAddressEqual(f.to, trade.settler));
    const failedAction = actionFor(trade, frames, !!tokenOp);
    // The venue is the first contract Settler itself called on the failing path.
    const settlerIdx = c.rootCause.path.findIndex((f) => isAddressEqual(f.to, trade.settler));
    const venue = settlerIdx >= 0 ? c.rootCause.path[settlerIdx + 1] : undefined;
    const step = failedAction !== undefined ? `step ${failedAction + 1} (${trade.actions[failedAction].name})` : "one of the route's steps";
    if (tokenOp) {
      const tok = ev.tokens[origin.to.toLowerCase()]?.symbol ?? origin.to;
      return {
        code: "TOKEN_REVERTED",
        party: "token",
        title: `The ${tok} token refused a ${tokenOp}`,
        summary: `During ${step}, ${tok}.${tokenOp} reverted with ${describeRevert(originRevert)}. Tokens with transfer restrictions (blacklists, trading switches, max-transaction limits) or fee-on-transfer mechanics often break routed swaps.`,
        fix: "Check whether the token restricts transfers for this wallet or amount. For fee-on-transfer tokens, quote with a higher slippage tolerance and confirm the token is supported.",
        confidence: "medium",
        evidence: facts,
        failedAction,
      };
    }
    const venueSlippage =
      (originRevert.kind === "custom" && /insufficient.?(output|amount.?out|bought)|too.?little|slippage|min.?(out|return|amount)/i.test(originRevert.name)) ||
      (originRevert.kind === "string" && /insufficient.?output|too little received|slippage|INSUFFICIENT_OUTPUT_AMOUNT|min.?return/i.test(originRevert.message));
    if (venueSlippage) {
      return {
        code: "SLIPPAGE",
        party: "market",
        title: "A pool on the route returned less than its per-step minimum",
        summary: `During ${step}, the liquidity source at ${origin.to} refused to fill because its output would have been below the minimum set for that step (${describeRevert(originRevert)}). This is slippage, enforced by the pool rather than by Settler's final check.${c.topOfBlock.outcome === "success" ? " At the start of the block it would have passed, so an earlier transaction in the block moved this pool." : " It already failed at the start of the block, so the quote was stale when it landed."}`,
        fix: "Request a fresh quote and resubmit. If this pair fails often, raise `slippageBps`, submit through a private mempool, or shorten the time between quoting and sending.",
        confidence: "high",
        evidence: facts,
        failedAction,
      };
    }
    return {
      code: "VENUE_REVERTED",
      party: "market",
      title: "A liquidity source on the route reverted",
      summary: `During ${step}, ${venue && !isAddressEqual(venue.to, origin.to) ? `the liquidity source at ${venue.to} reverted; the failure started in ${origin.to}, which it called, with` : `the call to ${origin.to} reverted with`} ${describeRevert(originRevert)}${c.topOfBlock.outcome === "success" ? ". At the start of the block it would have worked, so the pool's state changed earlier in the block" : ""}.`,
      fix: "Requote: the route will be rebuilt from current pool state. If one source fails repeatedly, report it with these hashes or exclude it with `excludedSources`.",
      confidence: "medium",
      evidence: facts,
      failedAction,
    };
  }

  if (ev.settler.status === "retired") {
    return {
      code: "SETTLER_RETIRED",
      party: "integrator",
      title: "Quote targeted a retired Settler",
      summary: "This Settler had been removed from the 0x registry when the transaction landed. 0x retires Settlers on upgrades and as an emergency pause.",
      fix: "Don't cache `transaction.to`. Use the address from a fresh quote every time.",
      confidence: "medium",
      evidence: facts,
    };
  }

  const noTrace = c.rootCause === null;
  return {
    code: "UNKNOWN",
    party: "unknown",
    title: "Could not classify this failure",
    summary: noTrace
      ? `No call trace was available, so the only revert seen is from replaying the transaction on the state before its block: ${describeRevert(R)}.${ev.takerEarlierInBlock.length ? " The taker also sent transactions earlier in the same block, so that replay may not reflect what the trade really saw." : ""}`
      : `The transaction reverted with ${describeRevert(R)}. None of the known failure patterns matched; the evidence below is the starting point for a manual look.`,
    fix: noTrace
      ? "Retry later, or set FILLWATCH_RPC_<chainId> to an archive node that serves debug_traceTransaction."
      : "Open the trace in a debugger (for example `cast run <hash>`) starting at the frame named below.",
    confidence: "low",
    evidence: facts,
  };
}
