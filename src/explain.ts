import { getAddress, type Hex, type PublicClient } from "viem";
import { CHAINS, clientFor } from "./chains.js";
import { decodeAllowanceHolderMisuse, decodeTrade, type DecodedTrade, type Misuse } from "./decode.js";
import { decodeRevert, describeRevert, learnSignature, type DecodedRevert } from "./errors.js";
import { lookupSelectors } from "./signatures.js";
import { diagnose, type Diagnosis } from "./diagnose.js";
import { gatherEvidence } from "./evidence.js";
import { achievableOutput, replay, type ReplayPoint, type ReplayResult } from "./replay.js";
import { findRootCause, takerPull, traceTransaction, type Frame } from "./trace.js";

export type Explanation = {
  chainId: number;
  hash: Hex;
  explorer: string;
  status: "reverted" | "success";
  /** Null when the transaction used a 0x contract but was not a Settler trade (see `misuse`). */
  trade: (Omit<DecodedTrade, "actions"> & { actions: { index: number; name: string }[] }) | null;
  misuse?: Misuse;
  diagnosis: Diagnosis | null;
  sources: { trace: boolean; topOfBlockReplay: ReplayResult["outcome"] };
  /** The call path from the transaction down to the failing frame, for display. */
  failurePath: { to: string; selector: string; error?: string }[];
  timings: Record<string, number>;
};

export class NotZeroExTradeError extends Error {}
export class TxNotFoundError extends Error {}

export async function explain(chainId: number, hash: Hex): Promise<Explanation> {
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const lap = (k: string, since: number) => (timings[k] = Date.now() - since);

  const client = clientFor(chainId);
  let s = Date.now();
  const [tx, receipt] = await Promise.all([
    client.getTransaction({ hash }).catch(() => null),
    client.getTransactionReceipt({ hash }).catch(() => null),
  ]);
  lap("fetch", s);
  if (!tx || !receipt) throw new TxNotFoundError(`transaction ${hash} not found on chain ${chainId} (or not yet mined)`);

  const trade = decodeTrade({ from: tx.from, to: tx.to, input: tx.input, value: tx.value });
  if (!trade) {
    const misuse = decodeAllowanceHolderMisuse(tx);
    if (misuse) return explainMisuse(chainId, hash, tx, receipt.status, misuse, client, timings, t0);
    throw new NotZeroExTradeError(`${hash} is not a 0x Settler trade (it calls ${tx.to} with selector ${tx.input.slice(0, 10)})`);
  }

  const summaryTrade = { ...trade, actions: trade.actions.map((a) => ({ index: a.index, name: a.name })) };
  const base = { chainId, hash, explorer: `${CHAINS[chainId].explorer}/tx/${hash}`, trade: summaryTrade };

  const call = { from: tx.from, to: tx.to!, input: tx.input, value: tx.value, gas: tx.gas };
  s = Date.now();
  const block = await client.getBlock({ blockNumber: tx.blockNumber! });
  const at: ReplayPoint = { parentBlock: tx.blockNumber! - 1n, number: block.number, timestamp: block.timestamp };

  const [trace, evidence, topOfBlock, achievable] = await Promise.all([
    receipt.status === "reverted" ? traceTransaction(client, hash) : Promise.resolve(null),
    gatherEvidence(client, trade, { blockNumber: tx.blockNumber!, transactionIndex: tx.transactionIndex! }),
    receipt.status === "reverted" ? replay(client, call, at) : Promise.resolve({ outcome: "success" } as ReplayResult),
    receipt.status === "reverted" ? achievableOutput(client, trade, call, at).catch(() => null) : Promise.resolve(null),
  ]);
  lap("evidence", s);

  if (receipt.status === "success") {
    timings.total = Date.now() - t0;
    return { ...base, status: "success", diagnosis: null, sources: { trace: false, topOfBlockReplay: "success" }, failurePath: [], timings };
  }

  const rootCause = trace ? findRootCause(trace) : null;
  await learnUnknownSelectors([trace?.output, ...(rootCause?.path ?? []).map((f) => f.output), rootCause?.cause?.output, topOfBlock.outcome === "revert" ? topOfBlock.data : undefined]);
  let topRevert: DecodedRevert;
  if (trace) topRevert = decodeRevert(trace.output);
  else if (topOfBlock.outcome === "revert") topRevert = topOfBlock.revert; // best available without a trace
  else topRevert = { kind: "empty" };

  // Only spend an extra call on the gas experiment when gas is a plausible cause.
  let extraGasReplay: ReplayResult | undefined;
  const oogInTrace = rootCause?.path.some((f) => /out of gas/i.test(f.error ?? ""));
  if (oogInTrace || receipt.gasUsed * 100n >= tx.gas * 97n) {
    extraGasReplay = await replay(client, call, at, tx.gas * 3n);
  }

  const diagnosis = diagnose({
    trade,
    tx: { hash, gas: tx.gas, value: tx.value, from: tx.from },
    gasUsed: receipt.gasUsed,
    rootCause,
    topRevert,
    evidence,
    topOfBlock,
    achievableAtTopOfBlock: achievable,
    extraGasReplay,
    takerPull: trace ? takerPull(trace, trade.taker) : undefined,
  });

  const pathFrames: Frame[] = rootCause ? [...rootCause.path, ...(rootCause.cause ? [rootCause.cause] : [])] : [];
  timings.total = Date.now() - t0;
  return {
    ...base,
    status: "reverted",
    diagnosis,
    sources: { trace: !!trace, topOfBlockReplay: topOfBlock.outcome },
    failurePath: pathFrames.map((f) => ({ to: f.to, selector: f.input.slice(0, 10), error: f.error })),
    timings,
  };
}

/** Render an explanation for a terminal. */
export function renderText(e: Explanation): string {
  const lines: string[] = [];
  lines.push(`${e.hash}  (chain ${e.chainId})`);
  lines.push(`${e.explorer}`);
  if (e.trade) {
    lines.push(`entry: ${e.trade.entry}   taker: ${e.trade.taker}${e.trade.nonStandardEncoding ? "   (hand-built calldata)" : ""}`);
    lines.push(`route: ${e.trade.actions.map((a) => a.name).join(" → ")}`);
  }
  if (!e.diagnosis) {
    lines.push("", "This transaction succeeded. Nothing to explain.");
    return lines.join("\n");
  }
  const d = e.diagnosis;
  lines.push("", `■ ${d.title}   [${d.code}, ${d.confidence} confidence, cause: ${d.party}]`);
  lines.push("", d.summary, "", `Fix: ${d.fix}`, "", "Evidence:");
  for (const f of d.evidence) lines.push(`  • ${f}`);
  if (e.failurePath.length) {
    lines.push("", "Failure path:");
    e.failurePath.forEach((f, i) => lines.push(`  ${"  ".repeat(i)}${f.to} ${f.selector}${f.error ? `  ✗ ${f.error}` : ""}`));
  }
  lines.push("", `sources: trace=${e.sources.trace} topOfBlockReplay=${e.sources.topOfBlockReplay}   ${e.timings.total}ms`);
  return lines.join("\n");
}

/**
 * AllowanceHolder.exec pointed at something other than a Settler. Legitimate 0x API calldata
 * never does this; it is how people probe AllowanceHolder for confused-deputy bugs (make the
 * contract that holds approvals call Permit2 or a token on a victim's behalf).
 */
async function explainMisuse(
  chainId: number,
  hash: Hex,
  tx: { from: `0x${string}` },
  status: "success" | "reverted",
  m: Misuse,
  client: PublicClient,
  timings: Record<string, number>,
  t0: number,
): Promise<Explanation> {
  const trace = status === "reverted" ? await traceTransaction(client, hash) : null;
  const rc = trace ? findRootCause(trace) : null;
  await learnUnknownSelectors([...(rc?.path ?? []).map((f) => f.output), rc?.cause?.output]);
  const origin = rc?.cause ?? rc?.origin;
  const why = origin ? describeRevert(decodeRevert(origin.output)) : "no trace available";
  const evidence = [
    `AllowanceHolder.exec(operator=${m.operator}, token=${m.token}, amount=${m.amount}, target=${m.target}) sent by ${getAddress(tx.from)}.`,
    `The target is ${m.targetName}, not a 0x Settler; the forwarded call is ${m.innerCall}.`,
  ];
  if (m.victim) evidence.push(`The forwarded call tries to move tokens owned by ${m.victim}, who is not the sender.`);
  if (origin) evidence.push(`It failed in ${origin.to} with ${why}.`);
  timings.total = Date.now() - t0;
  const blocked = status === "reverted";
  return {
    chainId,
    hash,
    explorer: `${CHAINS[chainId].explorer}/tx/${hash}`,
    status,
    trade: null,
    misuse: m,
    diagnosis: {
      code: "ALLOWANCE_HOLDER_MISUSE",
      party: "attacker",
      title: blocked ? "Blocked attempt to use AllowanceHolder as a confused deputy" : "AllowanceHolder called with a non-Settler target",
      summary: `This was not a swap. The sender asked AllowanceHolder to call ${m.targetName}${m.victim ? ` and move ${m.victim}'s tokens` : ""}, hoping the call would carry AllowanceHolder's authority. ${blocked ? `It failed (${why}): the victim had no Permit2 allowance for AllowanceHolder, and AllowanceHolder refuses to call ERC-20 tokens directly.` : "It did not revert; check whether any value moved."}`,
      fix: blocked ? "Nothing to fix: this is the defense working. Worth tracking as a security signal (who is probing, how often)." : "Investigate immediately: review the token transfers in this transaction.",
      confidence: "high",
      evidence,
    },
    sources: { trace: !!trace, topOfBlockReplay: "rpc-error" },
    failurePath: rc ? [...rc.path, ...(rc.cause ? [rc.cause] : [])].map((f) => ({ to: f.to, selector: f.input.slice(0, 10), error: f.error })) : [],
    timings,
  };
}

async function learnUnknownSelectors(outputs: (Hex | undefined | null)[]) {
  const unknown = outputs
    .map((o) => decodeRevert(o))
    .filter((r): r is Extract<DecodedRevert, { kind: "unknown" }> => r.kind === "unknown")
    .map((r) => r.selector);
  if (!unknown.length) return;
  const found = await lookupSelectors(unknown);
  for (const [sel, sig] of found) learnSignature(sel, sig);
}
